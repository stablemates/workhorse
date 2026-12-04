import path from "node:path";
import { pathToFileURL } from "node:url";

import ts from "typescript";

import { repositoryRoot } from "./packages.js";
import {
  compare,
  declarationProgram,
  DeclarationCollector,
  renderBlocks,
  requireSourceFile,
} from "./typescript-declarations.js";

/**
 * The `workhorse` CLI surface, read from the declaration the CLI itself consumes.
 *
 * ADR 0054 governs the command set, the flag set, what each exit code means, and the fields of
 * every `--json` payload. The CLI's human-readable prose is not governed, so none of it is read
 * here: a script reads `--json`, and a person reads the help.
 *
 * `typescript/core/src/cli/surface.ts` declares all four, and the CLI dispatches, parses, and
 * serializes through that declaration. So this module reads the declaration twice, once for each
 * half of what it carries. The commands, options, and exit codes are values, so they are read by
 * importing the built module. The payload types are types, so they are read from the built
 * declarations with the TypeScript compiler, and each one's shape is printed through the same
 * renderer `api/typescript.txt` uses.
 *
 * `scripts/generate-cli-surface.ts` writes the rendering to `api/cli.txt`.
 */

const surfaceModule = "typescript/core/dist/src/cli/surface.js";
const adminModule = "typescript/core/dist/src/cli/admin.js";
const formatModule = "typescript/core/dist/src/cli/admin-format.js";
const surfaceDeclarations = "typescript/core/dist/src/cli/surface.d.ts";
const payloadInterface = "CliJsonPayloads";

/** One option, in the shape `node:util`'s `parseArgs` takes. */
interface OptionDefinition {
  readonly type: "string" | "boolean";
  readonly short?: string;
  readonly multiple?: boolean;
}

interface CliCommand {
  readonly name: string;
  readonly positionals: readonly string[];
}

interface AdminCommand {
  readonly name: string;
  readonly mutates: boolean;
  readonly positionals: readonly string[];
}

interface ExitCode {
  readonly code: number;
  readonly meaning: string;
}

interface SurfaceModule {
  readonly CLI_OPTIONS: Readonly<Record<string, Readonly<Record<string, OptionDefinition>>>>;
  readonly CLI_COMMANDS: readonly CliCommand[];
  readonly ADMIN_COMMANDS: readonly AdminCommand[];
  readonly CLI_EXIT_CODES: readonly ExitCode[];
}

/** What `admin.ts` exports for the probe: the command runner, called with silent output. */
interface AdminModule {
  runAdminCommand(
    args: readonly string[],
    io: {
      out(text: string): void;
      error(text: string): void;
      confirm(question: string): Promise<string | null>;
    },
  ): Promise<void>;
}

/** What `admin-format.ts` exports for the encoding table: the writer of every admin payload. */
interface FormatModule {
  toAdminJson(command: string, payload: unknown): string;
}

/** One `--json` command and the type its payload is declared as. */
interface JsonPayload {
  /** The command an operator types, for example `admin tasks`. */
  readonly command: string;
  /** The declared type, as `surface.ts` writes it, for example `readonly TaskWait[] | TaskWait`. */
  readonly type: string;
}

/**
 * What the options section says before listing the sets.
 *
 * A set is named for the command that parses with it, and two of them belong to no command:
 * `workhorse` and `schema` are the bare forms that only print help.
 */
const optionsNote = [
  "# One set per command, named for it. Every admin subcommand parses through the admin set,",
  "# because admin parses before it knows which subcommand ran. The workhorse and schema sets",
  "# belong to the bare forms, which print help and run nothing.",
].join("\n");

/** What the section of admin flags says before its lines. */
const adminFlagsNote = [
  "# One line for each admin subcommand and each flag that it accepts. The admin set above lists",
  "# the flags that admin parses. A subcommand refuses each flag that has no line here for it.",
].join("\n");

/** What the encoding section says before its lines. */
const encodingNote = [
  "# The payload types below are TypeScript types. The --json writer of each admin subcommand",
  "# writes each value kind that JSON lacks as this line states, in every field, so a script reads",
  "# that JSON type. schema status and health write with JSON.stringify, which writes a Date the",
  "# same way and has no bigint to write.",
].join("\n");

/** A command with its positionals, as an operator types it. */
function usage(name: string, positionals: readonly string[]): string {
  return [name, ...positionals.map((positional) => `<${positional}>`)].join(" ");
}

/** One option as the snapshot states it: the long flag, its short form, and what it takes. */
function renderOption(name: string, definition: OptionDefinition): string {
  const flag = definition.short === undefined ? `--${name}` : `--${name}, -${definition.short}`;
  const value = definition.type === "boolean" ? "" : ` <${definition.type}>`;
  const repeatable = definition.multiple === true ? "  (repeatable)" : "";
  return `${flag}${value}${repeatable}`;
}

function renderOptionSets(options: SurfaceModule["CLI_OPTIONS"]): string {
  return Object.entries(options)
    .toSorted(([left], [right]) => compare(left, right))
    .map(([set, definitions]) => {
      const lines = Object.entries(definitions)
        .toSorted(([left], [right]) => compare(left, right))
        .map(([name, definition]) => renderOption(name, definition));
      return `### ${set}\n\n${lines.join("\n")}\n`;
    })
    .join("\n");
}

/**
 * The payload type of every `--json` command, in the order `CliJsonPayloads` declares them.
 *
 * Each type is recorded with the collector as it is read, so the closure prints its shape and the
 * shape of everything it reaches. The declared order is kept rather than sorted, because it groups
 * a command with its siblings and a reordering there is not a change to the surface.
 */
function readPayloads(
  collector: DeclarationCollector,
  source: ts.SourceFile,
  record: (command: string, type: ts.TypeNode) => void,
): JsonPayload[] {
  const declaration = source.statements.find(
    (statement): statement is ts.InterfaceDeclaration =>
      ts.isInterfaceDeclaration(statement) && statement.name.text === payloadInterface,
  );
  if (!declaration) {
    throw new Error(`${surfaceDeclarations} no longer declares ${payloadInterface}`);
  }
  return declaration.members.flatMap((member) => {
    if (!ts.isPropertySignature(member) || member.type === undefined) return [];
    collector.recordReferences(member.type);
    const command = ts.isStringLiteralLike(member.name) ? member.name.text : member.name.getText();
    record(command, member.type);
    return [{ command, type: member.type.getText() }];
  });
}

function renderPayloads(payloads: readonly JsonPayload[]): string {
  const width = Math.max(...payloads.map((payload) => payload.command.length));
  return payloads.map((payload) => `${payload.command.padEnd(width)}  ${payload.type}`).join("\n");
}

/**
 * A database URL that no server answers. The socket directory does not exist, so a connection
 * fails at once with `ENOENT` and no network traffic.
 */
const unreachableDatabase = "postgresql://probe@/probe?host=/nonexistent-workhorse-cli-probe";

/** A value that each positional accepts, because some positionals must be a UUID. */
const positionalValue = "00000000-0000-4000-8000-000000000000";

/**
 * The flags that a subcommand requires before it opens a connection. They are inputs of the probe,
 * not part of the snapshot: the probe stops if a subcommand still refuses its baseline, so a stale
 * entry fails the generator rather than the snapshot.
 */
const confirmFlags = ["--env", "probe", "--yes"];
const mutationFlags = [...confirmFlags, "--reason", "probe", "--request-id", "probe"];
const requiredFlags: Readonly<Record<string, readonly string[]>> = {
  // Cancel records no request id, and signal / complete-human record no reason.
  cancel: [...confirmFlags, "--reason", "probe"],
  signal: [...confirmFlags, "--request-id", "probe", "--name", "probe", "--payload-json", "{}"],
  "complete-human": [
    ...confirmFlags,
    "--request-id",
    "probe",
    "--name",
    "probe",
    "--payload-json",
    "{}",
  ],
  // The tier change records no request id, and the history change records no audit.
  "set-tier": [...confirmFlags, "--reason", "probe", "--tier", "full"],
  "set-history": [...confirmFlags, "--record-attempts", "on"],
};

/** Whether one admin invocation passes argument validation, which is all the probe asks. */
async function passesValidation(
  admin: AdminModule,
  args: readonly string[],
): Promise<{ readonly passes: true } | { readonly passes: false; readonly message: string }> {
  const silent = { out() {}, error() {}, confirm: async () => null };
  const exitCode = process.exitCode;
  try {
    await admin.runAdminCommand(args, silent);
    return { passes: true };
  } catch (error) {
    if (error instanceof Error && error.name === "CliUsageError") {
      return { passes: false, message: error.message };
    }
    return { passes: true };
  } finally {
    process.exitCode = exitCode;
  }
}

/**
 * The flags that each admin subcommand accepts, one line for each pair.
 *
 * Every admin subcommand parses with the one admin option set, and then refuses each flag that does
 * not apply to it. That refusal is in `admin.ts`, not in `surface.ts`. So the probe runs each pair
 * through the built CLI with a database that no server answers. A pair passes when the CLI refuses
 * it for any reason other than `does not support --<flag>`, because then the subcommand accepted the
 * flag and failed later. One line for each pair makes a new flag one arrived line, and a flag that a
 * subcommand stops accepting one gone line.
 */
export async function renderAdminFlags(
  admin: AdminModule,
  commands: SurfaceModule["ADMIN_COMMANDS"],
  options: Readonly<Record<string, OptionDefinition>>,
): Promise<string> {
  const lines: string[] = [];
  for (const command of commands) {
    const baseline = [
      command.name,
      ...command.positionals.map(() => positionalValue),
      "--database-url",
      unreachableDatabase,
      ...(requiredFlags[command.name] ?? (command.mutates ? mutationFlags : [])),
    ];
    const ready = await passesValidation(admin, baseline);
    if (!ready.passes) {
      throw new Error(
        `admin ${command.name} refuses the probe baseline (${ready.message}). Add the flags it ` +
          "requires to requiredFlags in scripts/cli-surface.ts.",
      );
    }
    const accepted: string[] = [];
    for (const [name, definition] of Object.entries(options)) {
      const flag = definition.type === "boolean" ? [`--${name}`] : [`--${name}`, "1"];
      const result = await passesValidation(admin, [...baseline, ...flag]);
      if (result.passes || result.message !== `admin ${command.name} does not support --${name}`) {
        accepted.push(`admin ${command.name} --${name}`);
      }
    }
    lines.push(...accepted.toSorted(compare));
  }
  return lines.join("\n");
}

/**
 * One sample of each value kind that a payload field can hold. The table states what the `--json`
 * writer turns each kind that JSON lacks into. The kinds that JSON has must stay as they are.
 */
interface EncodingSample {
  readonly kind: string;
  readonly value: unknown;
  /** Whether JSON has the kind, so the writer must leave the value as it is. */
  readonly native: boolean;
  /** Whether the sample is an array whose one item the table describes. */
  readonly item?: true;
}

const encodingSamples: readonly EncodingSample[] = [
  { kind: "bigint", value: 7n, native: false },
  { kind: "Date", value: new Date(0), native: false },
  { kind: "undefined", value: undefined, native: false },
  { kind: "undefined item", value: [undefined], native: false, item: true },
  { kind: "bigint item", value: [7n], native: false, item: true },
  { kind: "Date item", value: [new Date(0)], native: false, item: true },
  { kind: "string", value: "text", native: true },
  { kind: "number", value: 7, native: true },
  { kind: "boolean", value: true, native: true },
  { kind: "null", value: null, native: true },
  { kind: "array", value: [7, "text"], native: true },
  { kind: "object", value: { nested: 7 }, native: true },
];

/** The JSON type of a written value, and its format when a script depends on the format. */
function describeWritten(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "string") {
    if (/^-?\d+$/.test(value)) return "string of decimal digits";
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) {
      return "string in ISO 8601 UTC form";
    }
  }
  return typeof value;
}

/** The JSON type of a value and of each part of it, such as `array<number,string>`. */
function typeShape(value: unknown): string {
  if (Array.isArray(value)) return `array<${value.map(typeShape).join(",")}>`;
  if (value !== null && typeof value === "object") {
    const fields = Object.entries(value).map(([key, part]) => `${key}:${typeShape(part)}`);
    return `object<${fields.join(",")}>`;
  }
  return value === null ? "null" : typeof value;
}

/** A value kind that JSON lacks and that has no sample, by the name of its runtime class. */
const unsampledKinds: Readonly<Record<string, string>> = {
  Map: "Map",
  ReadonlyMap: "Map",
  Set: "Set",
  ReadonlySet: "Set",
  WeakMap: "WeakMap",
  WeakSet: "WeakSet",
  Uint8Array: "Uint8Array",
  Buffer: "Buffer",
  RegExp: "RegExp",
};

/** Whether a file declares a type of the JavaScript runtime or of a dependency. */
function isExternal(file: ts.SourceFile): boolean {
  return file.hasNoDefaultLib || file.fileName.split(/[\\/]/).includes("node_modules");
}

/** The name of a runtime or dependency class that an object type is, such as `Date`. */
function externalName(type: ts.Type): string | undefined {
  // A class or an interface only: `Record<string, T>` is a type literal that the runtime declares,
  // and its parts are the parts of the payload.
  const symbol = type.getSymbol();
  const declarations = symbol?.declarations ?? [];
  const named = ts.SymbolFlags.Class | ts.SymbolFlags.Interface;
  if (symbol === undefined || declarations.length === 0 || (symbol.flags & named) === 0) {
    return undefined;
  }
  return declarations.every((declaration) => isExternal(declaration.getSourceFile()))
    ? symbol.getName()
    : undefined;
}

/** Whether a type holds only `null` and `undefined`. */
function onlyNullish(type: ts.Type): boolean {
  if (type.isUnion()) return type.types.every(onlyNullish);
  return (type.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void)) !== 0;
}

function isArrayLike(checker: ts.TypeChecker, type: ts.Type): type is ts.TypeReference {
  return checker.isArrayType(type) || checker.isTupleType(type);
}

/** The types of the parts of a value: each property, each index value, and each array item. */
function partTypes(checker: ts.TypeChecker, type: ts.Type): ts.Type[] {
  if (isArrayLike(checker, type)) return [...checker.getTypeArguments(type)];
  return [
    ...checker.getPropertiesOfType(type).map((property) => checker.getTypeOfSymbol(property)),
    ...checker.getIndexInfosOfType(type).map((info) => info.type),
  ];
}

/**
 * Each value kind that JSON lacks and that a payload type can hold, read with the type checker.
 *
 * The checker reads a type, not its text. So a string literal type such as `"symbol"` and a
 * property named `bigint` are not the kinds that they spell. The kinds are `bigint`, `symbol`,
 * `Date`, and the runtime classes in `unsampledKinds`. The checker does not read into a runtime or
 * dependency class, because the payload type does not declare its parts.
 */
export function valueKinds(checker: ts.TypeChecker, root: ts.Type): Set<string> {
  const kinds = new Set<string>();
  const seen = new Set<ts.Type>();
  const visit = (type: ts.Type): void => {
    if (seen.has(type)) return;
    seen.add(type);
    if ((type.flags & ts.TypeFlags.BigIntLike) !== 0) kinds.add("bigint");
    if ((type.flags & ts.TypeFlags.ESSymbolLike) !== 0) kinds.add("symbol");
    if (type.isUnionOrIntersection()) {
      for (const member of type.types) visit(member);
      return;
    }
    if ((type.flags & ts.TypeFlags.Object) === 0) return;
    const external = isArrayLike(checker, type) ? undefined : externalName(type);
    if (external !== undefined) {
      const kind = external === "Date" ? "Date" : unsampledKinds[external];
      if (kind !== undefined) kinds.add(kind);
      return;
    }
    for (const part of partTypes(checker, type)) visit(part);
  };
  visit(root);
  return kinds;
}

/** The kinds that JSON lacks and that `encodingSamples` has a sample of. */
const sampledKinds = new Set(["bigint", "Date"]);

/**
 * Refuse a payload type that holds a value kind that JSON lacks and that has no sample, because the
 * encoding section could not then state the JSON type that a script receives.
 */
export function refuseUnsampledKinds(command: string, kinds: ReadonlySet<string>): void {
  for (const kind of kinds) {
    if (sampledKinds.has(kind)) continue;
    throw new Error(
      `The ${command} --json payload type holds a ${kind}, which JSON lacks. If the payload ` +
        "must hold that kind, add a sample of it to encodingSamples in scripts/cli-surface.ts.",
    );
  }
}

/**
 * Refuse a `bigint` in the payload of a command that writes with `JSON.stringify` and no replacer,
 * because that call throws on a `bigint`.
 */
export function refusePlainBigints(command: string, kinds: ReadonlySet<string>): void {
  if (kinds.has("bigint")) {
    throw new Error(
      `The ${command} --json payload type holds a bigint, and its writer has no replacer for a ` +
        "bigint.",
    );
  }
}

/**
 * One sample value of a type: a full value, with a value in each property that the type declares.
 *
 * Of a union, the sample takes an object or an array before another member, and any member before
 * `null` and `undefined`, so the sample has as many fields as the type allows. A type that reaches
 * itself again gets `null` there.
 */
/**
 * The branch that one sample takes at each union of objects. `choices` sets a branch, and `met`
 * hears each union that the sample reaches, with its object branches and the branch it took.
 */
interface SamplePlan {
  readonly choices: ReadonlyMap<ts.Type, ts.Type>;
  met(union: ts.Type, branches: readonly ts.Type[], chosen: ts.Type): void;
}

const defaultPlan: SamplePlan = { choices: new Map(), met() {} };

function sampleOf(
  checker: ts.TypeChecker,
  type: ts.Type,
  stack: readonly ts.Type[],
  plan: SamplePlan = defaultPlan,
): unknown {
  if (stack.includes(type)) return null;
  const inner = [...stack, type];
  if (type.isStringLiteral() || type.isNumberLiteral()) return type.value;
  if ((type.flags & ts.TypeFlags.BooleanLiteral) !== 0) {
    return type === checker.getTrueType();
  }
  if ((type.flags & ts.TypeFlags.BigIntLiteral) !== 0) {
    const { negative, base10Value } = (type as ts.BigIntLiteralType).value;
    return BigInt(`${negative ? "-" : ""}${base10Value}`);
  }
  if ((type.flags & ts.TypeFlags.StringLike) !== 0) return "text";
  if ((type.flags & ts.TypeFlags.NumberLike) !== 0) return 7;
  if ((type.flags & ts.TypeFlags.BigIntLike) !== 0) return 7n;
  if ((type.flags & ts.TypeFlags.Null) !== 0) return null;
  if (onlyNullish(type)) return undefined;
  if (type.isUnion()) {
    const members = type.types.filter((member) => !onlyNullish(member));
    const objects = members.filter((member) => (member.flags & ts.TypeFlags.Object) !== 0);
    const chosen = plan.choices.get(type) ?? objects[0] ?? members[0];
    if (chosen === undefined) return null;
    if (objects.length > 1) plan.met(type, objects, chosen);
    return sampleOf(checker, chosen, inner, plan);
  }
  if (type.isIntersection()) {
    const primitive = type.types.find((member) => (member.flags & ts.TypeFlags.Object) === 0);
    if (primitive !== undefined) return sampleOf(checker, primitive, inner, plan);
  } else if ((type.flags & ts.TypeFlags.Object) === 0) {
    // `unknown`, `any`, and a type parameter: a string is one value that each of them allows.
    return "text";
  }
  if (checker.isTupleType(type)) {
    return checker
      .getTypeArguments(type as ts.TypeReference)
      .map((item) => sampleOf(checker, item, inner, plan));
  }
  if (checker.isArrayType(type)) {
    const [item] = checker.getTypeArguments(type as ts.TypeReference);
    return item === undefined ? [] : [sampleOf(checker, item, inner, plan)];
  }
  const external = type.isIntersection() ? undefined : externalName(type);
  if (external === "Date") return new Date(0);
  if (external !== undefined) return {};
  const value: Record<string, unknown> = {};
  for (const property of checker.getPropertiesOfType(type)) {
    const propertyType = checker.getTypeOfSymbol(property);
    if (propertyType.getCallSignatures().length > 0) continue;
    value[property.getName()] = sampleOf(checker, propertyType, inner, plan);
  }
  // A key of an index signature: `key` for a string key, and `7` for a number key, which JSON
  // writes as the string "7".
  for (const info of checker.getIndexInfosOfType(type)) {
    const key =
      (info.keyType.flags & ts.TypeFlags.StringLike) !== 0
        ? "key"
        : (info.keyType.flags & ts.TypeFlags.NumberLike) !== 0
          ? "7"
          : undefined;
    if (key !== undefined && !Object.hasOwn(value, key)) {
      value[key] = sampleOf(checker, info.type, inner, plan);
    }
  }
  return value;
}

/**
 * The full sample payloads of a payload type, so that each field of each object branch is in one
 * sample. A union at the top, such as `readonly TaskWait[] | TaskWait`, gives one sample for each
 * member. A union of objects inside, such as the items of `TaskTimelinePage`, gives one more
 * sample for each other branch. That sample changes only the branch at that union, from a sample
 * that reached it. So the number of samples grows with the number of branches, not with their
 * combinations.
 */
export function samplePayloads(checker: ts.TypeChecker, type: ts.Type): unknown[] {
  const members = type.isUnion() ? type.types.filter((member) => !onlyNullish(member)) : [type];
  const samples: unknown[] = [];
  for (const member of members) {
    const taken = new Map<ts.Type, Set<ts.Type>>();
    const pending: ReadonlyMap<ts.Type, ts.Type>[] = [new Map()];
    for (let choices = pending.shift(); choices !== undefined; choices = pending.shift()) {
      const reached: [ts.Type, readonly ts.Type[], ts.Type][] = [];
      samples.push(
        sampleOf(checker, member, [], {
          choices,
          met: (union, branches, chosen) => reached.push([union, branches, chosen]),
        }),
      );
      for (const [union, branches, chosen] of reached) {
        const seen = taken.get(union) ?? new Set();
        taken.set(union, seen);
        seen.add(chosen);
        for (const branch of branches) {
          if (seen.has(branch)) continue;
          seen.add(branch);
          pending.push(new Map([...choices, [union, branch]]));
        }
      }
    }
  }
  return samples;
}

/** One step into a sample: a property name, or the position of an item in an array. */
type Step = string | number;

/**
 * Each path to a property inside a sample value, through objects and each item of arrays. A
 * sample of an array has one item, and a sample of a tuple has one item for each position.
 */
function propertyPaths(
  value: unknown,
  prefix: readonly Step[] = [],
  into: Step[][] = [],
): Step[][] {
  if (Array.isArray(value)) {
    for (const [position, item] of value.entries()) {
      // Each item is a field of its own, which the item rows of the table describe.
      into.push([...prefix, position]);
      propertyPaths(item, [...prefix, position], into);
    }
    return into;
  }
  if (value === null || typeof value !== "object" || value instanceof Date) return into;
  for (const [key, part] of Object.entries(value)) {
    const steps = [...prefix, key];
    into.push(steps);
    propertyPaths(part, steps, into);
  }
  return into;
}

/** A path as a message names it, such as `items[0].fenceToken`. */
function renderPath(steps: readonly Step[]): string {
  return steps
    .map((step) => (typeof step === "number" ? `[${step}]` : `.${step}`))
    .join("")
    .replace(/^\./, "");
}

/** A copy of a sample with one value at a path. */
function withValue(base: unknown, steps: readonly Step[], value: unknown): unknown {
  const copy: unknown = structuredClone(base);
  let container = copy as Record<string | number, unknown>;
  for (const step of steps.slice(0, -1)) {
    container = container[step] as Record<string | number, unknown>;
  }
  const last = steps.at(-1);
  if (last !== undefined) container[last] = value;
  return copy;
}

/**
 * What one write of a full sample payload gives at a path: a description, `left out`, or what the
 * writer wrote in place of an object or an array on the way.
 */
function writtenAt(
  write: (command: string, payload: unknown) => string,
  command: string,
  base: unknown,
  steps: readonly Step[],
  sample: EncodingSample,
): string {
  let container: unknown = JSON.parse(write(command, withValue(base, steps, sample.value)));
  for (const [index, step] of steps.slice(0, -1).entries()) {
    const next: unknown =
      container !== null && typeof container === "object"
        ? (container as Record<string | number, unknown>)[step]
        : undefined;
    const position = steps[index + 1];
    const array = typeof position === "number";
    const kept = array
      ? Array.isArray(next) && next.length > position
      : typeShape(next).startsWith("object");
    if (!kept) {
      const at = renderPath(steps.slice(0, index + 1));
      return `${next === undefined ? "nothing" : describeWritten(next)} in place of the ${array ? "array" : "object"} at ${at}`;
    }
    container = next;
  }
  const name = steps.at(-1);
  if (typeof name === "number") {
    // A position of a tuple: JSON keeps the position, so the value is the item that it holds.
    const items = Array.isArray(container) ? container : [];
    if (items.length <= name) return "left out";
    const item: unknown = items[name];
    if (sample.native && typeShape(item) === typeShape(sample.value)) return "unchanged";
    return describeWritten(item);
  }
  const written = container as Record<string, unknown>;
  if (name === undefined || !Object.hasOwn(written, name)) return "left out";
  const field = written[name];
  // ADR 0054 governs the JSON type of a field, not its value. So a value that JSON has must keep
  // the type of itself and of each part, and the writer can change the value.
  if (sample.native && typeShape(field) === typeShape(sample.value)) return "unchanged";
  if (sample.item === true && Array.isArray(field)) {
    return field.length === 0 ? "left out" : describeWritten(field[0]);
  }
  return describeWritten(field);
}

/** The full sample payloads of one admin `--json` command. */
export interface SampledPayload {
  readonly command: string;
  readonly samples: readonly unknown[];
}

/**
 * What the `--json` writer turns each value kind into.
 *
 * The payload types are TypeScript types, so `fenceToken: bigint` is the type before the writer
 * runs. The table runs the built writer on one sample of each kind that JSON lacks and states the
 * JSON type that comes out, so a script can read the type that it receives. The generator then
 * builds a full sample payload of each command from its type, with a value in each field. It puts
 * each kind in each field of that payload in turn and runs the writer of the command, so a writer
 * that reads the other fields of a payload gets them. If one command or one field gets another
 * type than the table states, the generator stops, because one line for each kind could not then
 * describe the writer.
 */
export function renderJsonEncoding(
  write: (command: string, payload: unknown) => string,
  payloads: readonly SampledPayload[],
): string {
  const [first] = payloads;
  if (first === undefined) throw new Error("No --json command uses the admin writer");
  const table = new Map(
    encodingSamples.map((sample) => [
      sample.kind,
      writtenAt(write, first.command, {}, ["field"], sample),
    ]),
  );
  for (const { kind, native } of encodingSamples) {
    if (native && table.get(kind) !== "unchanged") {
      throw new Error(`The --json writer changes a ${kind}, which JSON writes as it is`);
    }
  }
  for (const { command, samples } of payloads) {
    for (const base of samples) {
      for (const steps of propertyPaths(base)) {
        const position = typeof steps.at(-1) === "number";
        for (const sample of encodingSamples) {
          // A value at a position of a tuple is an item, so the item row of its kind states it.
          if (position && sample.item === true) continue;
          const kind = position && !sample.native ? `${sample.kind} item` : sample.kind;
          const written = writtenAt(write, command, base, steps, sample);
          if (written !== table.get(kind)) {
            throw new Error(
              `${command} --json writes the ${kind} sample in ${renderPath(steps)} as ${written}, not as ${String(table.get(kind))}. ` +
                "Record that field in the encoding section of scripts/cli-surface.ts.",
            );
          }
        }
      }
    }
  }
  const shown = encodingSamples.filter((sample) => !sample.native);
  const width = Math.max(...shown.map((sample) => sample.kind.length));
  return shown.map(({ kind }) => `${kind.padEnd(width)}  ${String(table.get(kind))}`).join("\n");
}

/** The source files that hold the `--json` writers that do not use `toAdminJson`. */
const plainWriterSources = [
  "typescript/core/src/cli/health.ts",
  "typescript/core/src/cli/workhorse.ts",
];

/** The source of the declaration that the plain writers state their payloads as. */
const surfaceSource = "typescript/core/src/cli/surface.ts";

/**
 * The rest of a message that a construct the reader cannot read stops the generator with. It says
 * what the reader cannot read, that the stop is a limit of the reader, and where to read next.
 */
function readerLimit(construct: string): string {
  return (
    `${construct}. This is a limit of the snapshot reader, not a judged break of the CLI API. ` +
    'See "Known limits" in api/README.md: give the payload directly to JSON.stringify with no ' +
    "replacer."
  );
}

/** Whether a call is `JSON.stringify`, by the signature that the type checker resolves. */
function callsStringify(checker: ts.TypeChecker, call: ts.CallExpression): boolean {
  const declaration = checker.getResolvedSignature(call)?.getDeclaration();
  if (declaration === undefined || !ts.isMethodSignature(declaration)) return false;
  const owner = declaration.parent;
  return (
    ts.isIdentifier(declaration.name) &&
    declaration.name.text === "stringify" &&
    ts.isInterfaceDeclaration(owner) &&
    owner.name.text === "JSON" &&
    isExternal(declaration.getSourceFile())
  );
}

/** The type of each plain `--json` payload, read from `CliJsonPayloads` in the source program. */
function sourcePayloadTypes(
  program: ts.Program,
  surfaceFile: string,
  commands: readonly string[],
): Map<string, ts.Type> {
  const checker = program.getTypeChecker();
  const declaration = program
    .getSourceFile(surfaceFile)
    ?.statements.find(
      (statement): statement is ts.InterfaceDeclaration =>
        ts.isInterfaceDeclaration(statement) && statement.name.text === payloadInterface,
    );
  if (declaration === undefined) {
    throw new Error(`${surfaceFile} no longer declares ${payloadInterface}`);
  }
  const types = new Map<string, ts.Type>();
  for (const member of declaration.members) {
    if (!ts.isPropertySignature(member) || member.type === undefined) continue;
    const command = ts.isStringLiteralLike(member.name) ? member.name.text : member.name.getText();
    if (commands.includes(command)) types.set(command, checker.getTypeFromTypeNode(member.type));
  }
  return types;
}

/** Whether a field access, or an access through it, is the target of a write. */
function writesTo(access: ts.Expression): boolean {
  let outer: ts.Node = access;
  while (
    ((ts.isPropertyAccessExpression(outer.parent) || ts.isElementAccessExpression(outer.parent)) &&
      outer.parent.expression === outer) ||
    ts.isParenthesizedExpression(outer.parent) ||
    ts.isNonNullExpression(outer.parent)
  ) {
    outer = outer.parent;
  }
  // A field inside a destructuring pattern, such as `({ at: health.capturedAt } = other)`.
  while (
    (ts.isPropertyAssignment(outer.parent) && outer.parent.initializer === outer) ||
    ts.isShorthandPropertyAssignment(outer.parent) ||
    ts.isArrayLiteralExpression(outer.parent) ||
    ts.isObjectLiteralExpression(outer.parent) ||
    ts.isSpreadElement(outer.parent) ||
    ts.isSpreadAssignment(outer.parent) ||
    ts.isParenthesizedExpression(outer.parent)
  ) {
    outer = outer.parent;
  }
  const parent = outer.parent;
  if (
    (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) &&
    parent.initializer === outer
  ) {
    return true;
  }
  if (ts.isDeleteExpression(parent)) return true;
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) {
    return (
      parent.operator === ts.SyntaxKind.PlusPlusToken ||
      parent.operator === ts.SyntaxKind.MinusMinusToken
    );
  }
  return (
    ts.isBinaryExpression(parent) &&
    parent.left === outer &&
    parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
    parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
  );
}

/** Whether a node only passes its operand on, so that the node itself is followed. */
function passesOn(parent: ts.Node, node: ts.Node): boolean {
  if (
    ts.isParenthesizedExpression(parent) ||
    ts.isAwaitExpression(parent) ||
    ts.isNonNullExpression(parent) ||
    ts.isSatisfiesExpression(parent)
  ) {
    return true;
  }
  if (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) {
    return parent.expression === node;
  }
  if (
    (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  if (ts.isVariableDeclaration(parent)) return parent.initializer === node;
  return (
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isIdentifier(parent.left)
  );
}

/**
 * Hold each `--json` writer that does not use `toAdminJson` to `JSON.stringify` with no replacer.
 *
 * `schema status` and `health` write their payloads directly, and running them needs a database.
 * So the generator reads their source with the type checker. It follows each expression whose type
 * is the payload of one of these commands: into a variable, through a field read, and into
 * `JSON.stringify`. The replacer of that call must have the type `null` or `undefined`, in any
 * spelling. The payload must reach `JSON.stringify` at least once. If the payload reaches another
 * place, such as a call, a cast, or a new object, the generator stops. A replacer or another writer
 * there could change the JSON type of a field, and the encoding table would not show it.
 */
export function checkPlainWriters(
  program: ts.Program,
  surfaceFile: string,
  writerFiles: readonly string[],
  commands: readonly string[],
): void {
  const checker = program.getTypeChecker();
  const payloadTypes = sourcePayloadTypes(program, surfaceFile, commands);
  const written = new Set<string>();
  const skipped = ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never;
  for (const filename of writerFiles) {
    const file = program.getSourceFile(filename);
    if (file === undefined) throw new Error(`The source program has no ${filename}`);
    const where = (node: ts.Node): string => {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
      return `${path.basename(filename)}:${line + 1}`;
    };
    const stop = (command: string, node: ts.Node, construct: string): never => {
      throw new Error(
        readerLimit(
          `The ${command} --json payload ${construct} at ${where(node)}, and the reader follows a ` +
            "payload only into a variable of its type, a field read, and JSON.stringify",
        ),
      );
    };
    const keepsType = (target: ts.Node, command: string): boolean => {
      const payload = payloadTypes.get(command);
      const type = checker.getTypeAtLocation(target);
      return (
        payload !== undefined &&
        (type.flags & ts.TypeFlags.Any) === 0 &&
        checker.isTypeAssignableTo(type, payload)
      );
    };
    const judge = (node: ts.Expression, command: string): void => {
      const parent = node.parent;
      // A variable of a wider type, such as `object`, hides the payload from the reader.
      if (ts.isVariableDeclaration(parent) && parent.initializer === node) {
        if (!keepsType(parent.name, command)) stop(command, node, "goes into a wider variable");
      }
      if (ts.isBinaryExpression(parent) && parent.right === node) {
        if (!keepsType(parent.left, command)) stop(command, node, "goes into a wider variable");
      }
      // A write to a field, such as a new `toJSON`, changes what JSON.stringify writes.
      if (
        (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
        parent.expression === node &&
        writesTo(parent)
      ) {
        stop(command, parent, "gets a write to a field");
      }
      if (passesOn(parent, node)) return;
      if (
        ts.isCallExpression(parent) &&
        parent.arguments[0] === node &&
        callsStringify(checker, parent)
      ) {
        const replacer = parent.arguments[1];
        const type = replacer === undefined ? undefined : checker.getTypeAtLocation(replacer);
        if (type !== undefined && ((type.flags & ts.TypeFlags.Any) !== 0 || !onlyNullish(type))) {
          throw new Error(
            `The ${command} --json writer at ${where(parent)} passes a replacer to JSON.stringify. ` +
              "Run its payload through toAdminJson, or record its encoding in scripts/cli-surface.ts.",
          );
        }
        written.add(command);
        return;
      }
      stop(command, node, `reaches a ${ts.SyntaxKind[parent.kind]}`);
    };
    const visit = (node: ts.Node): void => {
      if (
        ts.isTypeNode(node) ||
        ts.isImportDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isInterfaceDeclaration(node)
      ) {
        return;
      }
      if (ts.isExpression(node) && !ts.isPartOfTypeNode(node)) {
        const type = checker.getTypeAtLocation(node);
        if ((type.flags & skipped) === 0) {
          for (const [command, payload] of payloadTypes) {
            if (checker.isTypeAssignableTo(type, payload)) judge(node, command);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  for (const command of commands) {
    if (!written.has(command)) {
      throw new Error(
        `No JSON.stringify call in ${writerFiles.map((file) => path.basename(file)).join(" or ")} ` +
          `writes the ${command} payload. Update plainWriterSources in scripts/cli-surface.ts.`,
      );
    }
  }
}

/** Read the whole surface and render it. */
export async function renderCliSurface(): Promise<string> {
  const module = (await import(
    pathToFileURL(path.join(repositoryRoot, surfaceModule)).href
  )) as SurfaceModule;
  const admin = (await import(
    pathToFileURL(path.join(repositoryRoot, adminModule)).href
  )) as AdminModule;
  const format = (await import(
    pathToFileURL(path.join(repositoryRoot, formatModule)).href
  )) as FormatModule;
  const declarations = path.join(repositoryRoot, surfaceDeclarations);
  const program = declarationProgram([declarations]);
  const checker = program.getTypeChecker();
  const collector = new DeclarationCollector(checker);
  const sampled: SampledPayload[] = [];
  const plainCommands: string[] = [];
  const payloads = readPayloads(
    collector,
    requireSourceFile(program, declarations),
    (command, typeNode) => {
      const type = checker.getTypeFromTypeNode(typeNode);
      const kinds = valueKinds(checker, type);
      refuseUnsampledKinds(command, kinds);
      // Every admin subcommand writes through `toAdminJson`. `schema status` and `health` write
      // with `JSON.stringify` and no replacer, which throws on a bigint.
      if (command.startsWith("admin ")) {
        sampled.push({ command, samples: samplePayloads(checker, type) });
      } else {
        refusePlainBigints(command, kinds);
        plainCommands.push(command);
      }
    },
  );
  collector.closeOver();
  const writerFiles = plainWriterSources.map((file) => path.join(repositoryRoot, file));
  checkPlainWriters(
    declarationProgram(writerFiles),
    path.join(repositoryRoot, surfaceSource),
    writerFiles,
    plainCommands,
  );

  const commands = module.CLI_COMMANDS.map((command) => usage(command.name, command.positionals));
  const adminCommands = module.ADMIN_COMMANDS.map(
    (command) =>
      `${usage(command.name, command.positionals)}  ${command.mutates ? "mutates" : "read-only"}`,
  );
  const exitCodes = module.CLI_EXIT_CODES.map(
    (entry) => `${String(entry.code).padStart(2)}  ${entry.meaning}`,
  );

  const payloadTypes = renderBlocks(collector.declarations);
  const adminOptions = module.CLI_OPTIONS.admin;
  if (adminOptions === undefined) throw new Error(`${surfaceModule} declares no admin option set`);
  const adminFlags = await renderAdminFlags(admin, module.ADMIN_COMMANDS, adminOptions);
  const encoding = renderJsonEncoding(
    (command, payload) => format.toAdminJson(command, payload),
    sampled,
  );

  return [
    `## Commands\n\n${commands.join("\n")}\n`,
    `## admin subcommands\n\n${adminCommands.join("\n")}\n`,
    `## Options\n\n${optionsNote}\n\n${renderOptionSets(module.CLI_OPTIONS)}`,
    `## Flags of each admin subcommand\n\n${adminFlagsNote}\n\n${adminFlags}\n`,
    `## Exit codes\n\n${exitCodes.join("\n")}\n`,
    `## --json payloads\n\n${renderPayloads(payloads)}\n`,
    `## --json encoding\n\n${encodingNote}\n\n${encoding}\n`,
    `## Payload types\n\n${payloadTypes}\n`,
  ].join("\n");
}
