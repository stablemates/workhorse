import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import {
  dashboardCancelTaskGroupStatement,
  dashboardTaskGroupDetailStatement,
  dashboardTaskGroupsStatement,
} from "../src/server/task-group-statements.js";

type Schema = Record<string, unknown>;

interface ProcedureSchema {
  mutation: boolean;
  input: Schema | null;
  output: Schema | null;
}

interface DashboardContract {
  procedures: Record<string, ProcedureSchema>;
  html: { runtimeConfig: Schema };
  $defs: Record<string, Schema>;
}

const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const contractPath = join(repositoryRoot, "dashboard", "v1", "procedures.json");
const outputPaths = {
  "go/dashboard/v1_generated.go": join(repositoryRoot, "go", "dashboard", "v1_generated.go"),
  "python/src/workhorse/dashboard_v1.py": join(
    repositoryRoot,
    "python",
    "src",
    "workhorse",
    "dashboard_v1.py",
  ),
  "rust/src/dashboard/v1_generated.rs": join(
    repositoryRoot,
    "rust",
    "src",
    "dashboard",
    "v1_generated.rs",
  ),
  "ruby/lib/stablemates/workhorse/dashboard/v1_generated.rb": join(
    repositoryRoot,
    "ruby",
    "lib",
    "stablemates",
    "workhorse",
    "dashboard",
    "v1_generated.rb",
  ),
  "jvm/workhorse/src/main/java/run/workhorse/dashboard/V1.java": join(
    repositoryRoot,
    "jvm",
    "workhorse",
    "src",
    "main",
    "java",
    "run",
    "workhorse",
    "dashboard",
    "V1.java",
  ),
  "dotnet/src/Workhorse.AspNetCore/Internal/V1.g.cs": join(
    repositoryRoot,
    "dotnet",
    "src",
    "Workhorse.AspNetCore",
    "Internal",
    "V1.g.cs",
  ),
};

const acronyms = new Map([
  ["id", "ID"],
  ["ids", "IDs"],
  ["url", "URL"],
  ["rpc", "RPC"],
  ["json", "JSON"],
  ["html", "HTML"],
  ["sql", "SQL"],
]);

function words(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function exportedName(value: string): string {
  return words(value)
    .map((word) => acronyms.get(word.toLowerCase()) ?? `${word[0]!.toUpperCase()}${word.slice(1)}`)
    .join("");
}

function pythonName(value: string): string {
  const name = exportedName(value);
  return /^\d/.test(name) ? `Value${name}` : name;
}

function snakeName(value: string): string {
  return words(value)
    .map((word) => word.toLowerCase())
    .join("_");
}

/**
 * The shared JSON value type, as `procedures.json` keys it under `$defs`.
 *
 * A procedure input carries its own recursive JSON definition, which `z.toJSONSchema` names
 * `__schema0` local to that input document. Both bindings resolve it to the one shared type
 * instead of emitting a second copy per procedure.
 */
const jsonDefinitionName = "DashboardJson";

function refName(schema: Schema): string | null {
  const ref = schema.$ref;
  return typeof ref === "string" ? (ref.split("/").at(-1) ?? null) : null;
}

function nullableBranch(schema: Schema): Schema | null {
  if (!Array.isArray(schema.anyOf)) return null;
  const branches = schema.anyOf as Schema[];
  if (branches.length !== 2 || !branches.some((branch) => branch.type === "null")) return null;
  return branches.find((branch) => branch.type !== "null") ?? null;
}

function goType(schema: Schema, indent = ""): string {
  const ref = refName(schema);
  // Go spells an arbitrary JSON value `any`, so the shared JSON definition needs no named Go type.
  if (ref === jsonDefinitionName || ref === "__schema0") return "any";
  if (ref) return exportedName(ref);
  const nullable = nullableBranch(schema);
  if (nullable) return `*${goType(nullable, indent)}`;
  if (Array.isArray(schema.anyOf)) {
    const types = new Set((schema.anyOf as Schema[]).map((branch) => goType(branch, indent)));
    return types.size === 1 ? [...types][0]! : "any";
  }
  if (schema.const !== undefined) return goType({ type: typeof schema.const }, indent);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return goType({ type: typeof schema.enum[0] }, indent);
  }
  switch (schema.type) {
    case "string":
      return "string";
    case "integer":
      return "int64";
    case "number":
      return "float64";
    case "boolean":
      return "bool";
    case "null":
      return "struct{}";
    case "array":
      return `[]${goType((schema.items as Schema | undefined) ?? {}, indent)}`;
    case "object": {
      const properties = (schema.properties as Record<string, Schema> | undefined) ?? {};
      if (Object.keys(properties).length === 0) {
        return schema.additionalProperties
          ? `map[string]${goType(schema.additionalProperties as Schema)}`
          : "map[string]any";
      }
      const required = new Set((schema.required as string[] | undefined) ?? []);
      const lines = Object.entries(properties).map(([name, child]) => {
        let childType = goType(child, `${indent}\t`);
        if (!required.has(name) && !childType.startsWith("*")) childType = `*${childType}`;
        return `${indent}\t${exportedName(name)} ${childType} \`json:"${name}${required.has(name) ? "" : ",omitempty"}"\``;
      });
      return `struct {\n${lines.join("\n")}\n${indent}}`;
    }
    default:
      return "any";
  }
}

function pythonLiteral(value: unknown): string {
  if (value === null) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  return JSON.stringify(value);
}

function pythonType(schema: Schema, names?: WeakMap<Schema, string>): string {
  const ref = refName(schema);
  if (ref) return pythonName(ref === "__schema0" ? jsonDefinitionName : ref);
  const nullable = nullableBranch(schema);
  if (nullable) return `${pythonType(nullable, names)} | None`;
  if (Array.isArray(schema.anyOf)) {
    const types = new Set((schema.anyOf as Schema[]).map((branch) => pythonType(branch, names)));
    const includesNull = types.delete("None");
    return [...types, ...(includesNull ? ["None"] : [])].join(" | ");
  }
  if (schema.const !== undefined) return `Literal[${pythonLiteral(schema.const)}]`;
  if (Array.isArray(schema.enum)) {
    return `Literal[${schema.enum.map(pythonLiteral).join(", ")}]`;
  }
  switch (schema.type) {
    case "string":
      return "str";
    case "integer":
      return "int";
    case "number":
      return "float";
    case "boolean":
      return "bool";
    case "null":
      return "None";
    case "array":
      return `list[${pythonType((schema.items as Schema | undefined) ?? {}, names)}]`;
    case "object": {
      const named = names?.get(schema);
      if (named) return named;
      return schema.additionalProperties
        ? `dict[str, ${pythonType(schema.additionalProperties as Schema, names)}]`
        : "dict[str, object]";
    }
    default:
      return "object";
  }
}

/**
 * The schema of the Go type of a procedure input. A nullable object input accepts a call without
 * input, and the zero value of its struct sends the same call. Thus Go declares the struct, not a
 * named pointer type, and an input that later becomes nullable keeps its Go type.
 */
function goInputSchema(input: Schema | null): Schema {
  if (input === null) return { type: "null" };
  const nullable = nullableBranch(input);
  return nullable?.type === "object" ? nullable : input;
}

function goDeclaration(name: string, schema: Schema): string {
  return `type ${exportedName(name)} ${goType(schema)}\n`;
}

/** Python keywords. A TypedDict class cannot declare a field with one of these names. */
const pythonKeywords = new Set([
  "False",
  "None",
  "True",
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield",
]);

function pythonDeclaration(name: string, schema: Schema, names: WeakMap<Schema, string>): string {
  const typeName = pythonName(name);
  if (typeName === "JSON") {
    return "type JSON = str | int | float | bool | list[JSON] | dict[str, JSON] | None\n";
  }
  if (schema.type !== "object" || !schema.properties) {
    return `type ${typeName} = ${pythonType(schema)}\n`;
  }
  const required = new Set((schema.required as string[] | undefined) ?? []);
  const properties = schema.properties as Record<string, Schema>;
  const fieldType = (field: string, child: Schema) =>
    `${required.has(field) ? "Required" : "NotRequired"}[${pythonType(child, names)}]`;
  // A field named with a keyword, such as the `from` of an interval, needs the functional syntax.
  if (Object.keys(properties).some((field) => pythonKeywords.has(field))) {
    const entries = Object.entries(properties).map(
      ([field, child]) => `        "${field}": ${fieldType(field, child)},`,
    );
    return `${typeName} = TypedDict(\n    "${typeName}",\n    {\n${entries.join("\n")}\n    },\n    total=False,\n)\n`;
  }
  const fields = Object.entries(properties).map(
    ([field, child]) => `    ${field}: ${fieldType(field, child)}`,
  );
  return `class ${typeName}(TypedDict, total=False):\n${fields.length > 0 ? fields.join("\n") : "    pass"}\n`;
}

/** Whether the Python bindings give `schema`, or a schema inside it, a declaration of its own. */
function definesNamedType(schema: Schema): boolean {
  if (refName(schema)) return false;
  if (schema.type === "object" && schema.properties) return true;
  if (schema.type === "array" && schema.items) return definesNamedType(schema.items as Schema);
  return Array.isArray(schema.anyOf) && (schema.anyOf as Schema[]).some(definesNamedType);
}

function branchProperties(branch: Schema): Record<string, Schema> | null {
  return branch.type === "object" && branch.properties
    ? (branch.properties as Record<string, Schema>)
    : null;
}

/** The one string a property schema allows: a string `const`, or an `enum` of one string. */
function singleString(schema: Schema | undefined): string | undefined {
  if (typeof schema?.const === "string") return schema.const;
  const values = schema?.enum;
  return Array.isArray(values) && values.length === 1 && typeof values[0] === "string"
    ? values[0]
    : undefined;
}

function discriminatorValue(branch: Schema, discriminator: string): string {
  const value = singleString(branchProperties(branch)?.[discriminator]);
  if (value === undefined) {
    throw new TypeError(`union branch has no string const ${discriminator}`);
  }
  return value;
}

/**
 * The property that names each object branch of a union (SM-2040). Each branch must be an object
 * that requires the property and allows one different string for it, as a `const` or as an `enum`
 * of one value. A name from the branch
 * position would change its meaning when `dashboard/v1` adds a branch, so the generator stops on
 * a union without such a property.
 */
function unionDiscriminator(branches: readonly Schema[], hint: string): string {
  const objects = branches.map(branchProperties);
  const first = objects[0];
  const candidates =
    first && objects.every((properties) => properties !== null)
      ? Object.keys(first).filter((property) => {
          const values = branches.map((branch) =>
            singleString(branchProperties(branch)?.[property]),
          );
          return (
            branches.every((branch) =>
              ((branch.required as string[] | undefined) ?? []).includes(property),
            ) &&
            values.every((value) => typeof value === "string") &&
            new Set(values).size === values.length
          );
        })
      : [];
  const discriminator = candidates[0];
  if (discriminator === undefined) {
    throw new Error(
      `${hint}: a union branch that declares a type needs a discriminator, a required property ` +
        "that allows one different string in each object branch",
    );
  }
  return discriminator;
}

export function pythonDeclarations(roots: Array<[string, Schema]>): Array<[string, string]> {
  const names = new WeakMap<Schema, string>();
  const usedNames = new Set<string>();
  const ordered: Array<[string, Schema]> = [];
  const visited = new WeakSet<Schema>();

  for (const [name, schema] of roots) {
    names.set(schema, pythonName(name));
    usedNames.add(pythonName(name));
  }

  const uniqueName = (hint: string): string => {
    let candidate = pythonName(hint);
    let suffix = 2;
    while (usedNames.has(candidate)) candidate = `${pythonName(hint)}${suffix++}`;
    usedNames.add(candidate);
    return candidate;
  };

  const visitChild = (schema: Schema, hint: string): void => {
    const nullable = nullableBranch(schema);
    if (nullable) {
      visitChild(nullable, hint);
      return;
    }
    if (schema.type === "object" && schema.properties) {
      if (!names.has(schema)) names.set(schema, uniqueName(hint));
      visit(schema, names.get(schema)!);
      return;
    }
    if (schema.type === "array" && schema.items) {
      visitChild(schema.items as Schema, `${hint}Item`);
    }
    if (Array.isArray(schema.anyOf)) {
      const branches = (schema.anyOf as Schema[]).filter((branch) => branch.type !== "null");
      const named = branches.filter(definesNamedType);
      if (named.length === 0) return;
      const discriminator = unionDiscriminator(named, hint);
      for (const branch of named) {
        const value = discriminatorValue(branch, discriminator);
        const name = pythonName(`${hint}${exportedName(value)}`);
        if (!names.has(branch)) {
          if (usedNames.has(name)) {
            throw new Error(`${hint}: two union branches take the Python name ${name}`);
          }
          usedNames.add(name);
          names.set(branch, name);
        }
        visit(branch, names.get(branch)!);
      }
    }
  };

  const visit = (schema: Schema, name: string): void => {
    if (visited.has(schema)) return;
    visited.add(schema);
    const properties = (schema.properties as Record<string, Schema> | undefined) ?? {};
    for (const [field, child] of Object.entries(properties)) {
      visitChild(child, `${name}${exportedName(field)}`);
    }
    ordered.push([name, schema]);
  };

  for (const [name, schema] of roots) visit(schema, pythonName(name));
  return ordered.map(([name, schema]) => [name, pythonDeclaration(name, schema, names)]);
}

function pythonExportRank(name: string): number {
  return /^[A-Z0-9_]+$/.test(name) ? 0 : /^[A-Z]/.test(name) ? 1 : 2;
}

// `__all__` follows Ruff's RUF022 order: SCREAMING_SNAKE_CASE, then CamelCase, then snake_case.
function pythonAll(names: string[]): string {
  // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 lacks Array.prototype.toSorted.
  const sorted = [...names].sort(
    (left, right) =>
      pythonExportRank(left) - pythonExportRank(right) ||
      (left < right ? -1 : left > right ? 1 : 0),
  );
  return `__all__ = [\n${sorted.map((name) => `    ${JSON.stringify(name)},`).join("\n")}\n]`;
}

function mutations(contract: DashboardContract): string[] {
  return Object.entries(contract.procedures).flatMap(([name, procedure]) => {
    if (typeof procedure.mutation !== "boolean")
      throw new TypeError(`Unclassified procedure: ${name}`);
    return procedure.mutation ? [JSON.stringify(name)] : [];
  });
}

function inputSchemas(contract: DashboardContract): Record<string, Schema | null> {
  return Object.fromEntries(
    Object.entries(contract.procedures).map(([name, procedure]) => [name, procedure.input]),
  );
}

/**
 * The shared task group statements, by their base name. Every backend runs the same text, so the
 * six backends answer the task group procedures with the same JSON.
 */
const sharedStatements: ReadonlyArray<readonly [string, string]> = [
  ["taskGroups", dashboardTaskGroupsStatement],
  ["taskGroupDetail", dashboardTaskGroupDetailStatement],
  ["cancelTaskGroup", dashboardCancelTaskGroupStatement],
];

/** Refuse a statement text that a language literal below cannot carry unchanged. */
function checkedStatement(name: string, text: string): string {
  for (const forbidden of ["`", "%", "?", '"""', "\\"]) {
    if (text.includes(forbidden)) {
      throw new Error(`The ${name} statement must not contain ${forbidden}`);
    }
  }
  if ((text.match(/\$\d+/g) ?? []).join() !== "$1") {
    throw new Error(`The ${name} statement must use the one parameter $1 exactly once`);
  }
  return text;
}

function goStatements(): string {
  return sharedStatements
    .map(
      ([name, text]) =>
        `// ${name}Statement is the shared SQL of the ${name} procedure.\nconst ${name}Statement = \`${checkedStatement(name, text)}\`\n`,
    )
    .join("\n");
}

function goWireDeclarations([name, schema]: [string, Schema]): string[] {
  if (name === "DashboardTasksPage" || name === "DashboardTasksCursorPage") {
    const page = structuredClone(schema);
    const tasks = (page.properties as Record<string, Schema>).tasks!;
    tasks.items = { $ref: "#/$defs/DashboardTaskRowWithFeatureHints" };
    return [goDeclaration(name, schema), goDeclaration(`${name}WithFeatureHints`, page)];
  }
  if (name !== "DashboardTaskDetail" && name !== "DashboardTaskRow") {
    return [goDeclaration(name, schema)];
  }
  const legacy = structuredClone(schema);
  const properties = legacy.properties as Record<string, Schema>;
  const hints = goType(properties.featureHints!);
  delete properties.featureHints;
  const base = name === "DashboardTaskRow" ? name : "DashboardTaskDetailWithClaimBudget";
  const withHints = `type ${name}WithFeatureHints struct {
    ${base}
    FeatureHints *${hints} \`json:"featureHints,omitempty"\`
}\n`;
  if (name === "DashboardTaskRow") return [goDeclaration(name, legacy), withHints];
  const withClaimBudget = goDeclaration(base, legacy);
  delete properties.claimBudget;
  const withPermit = goDeclaration("DashboardTaskDetailWithPermit", legacy);
  const current = properties.current!;
  const runtime = nullableBranch((current.properties as Record<string, Schema>).runtime!)!;
  delete (runtime.properties as Record<string, Schema>).checkpointPermit;
  return [goDeclaration(name, legacy), withPermit, withClaimBudget, withHints];
}

function generateGo(contract: DashboardContract): string {
  const declarations = [
    ...Object.entries(contract.$defs)
      .filter(([name]) => name !== jsonDefinitionName)
      .flatMap(goWireDeclarations),
    goDeclaration("DashboardRuntimeConfig", contract.html.runtimeConfig),
    ...Object.entries(contract.procedures).flatMap(([name, procedure]) => [
      goDeclaration(`${name}Input`, goInputSchema(procedure.input)),
      goDeclaration(`${name}Output`, procedure.output ?? { type: "null" }),
    ]),
  ].join("\n");
  const schemas = JSON.stringify(inputSchemas(contract));
  const wrappers = Object.keys(contract.procedures)
    .map(
      (name) =>
        `func Validate${exportedName(name)}Input(value any) error { return ValidateInput(${JSON.stringify(name)}, value) }`,
    )
    .join("\n");
  return `// Code generated by generate-bindings.ts from dashboard/v1/procedures.json. DO NOT EDIT.
package dashboard

import (
	"encoding/json"
	"fmt"
	"regexp"
)

${declarations}
${goStatements()}
var mutations = map[string]bool{
${mutations(contract)
  .map((name) => `${name}: true,`)
  .join("\n")}
}

var inputSchemas = func() map[string]any {
	var schemas map[string]any
	if err := json.Unmarshal([]byte(${JSON.stringify(schemas)}), &schemas); err != nil { panic(err) }
	return schemas
}()

// ValidateInput validates a decoded JSON value against a procedure's generated request schema.
func ValidateInput(procedure string, value any) error {
	schema, ok := inputSchemas[procedure]
	if !ok { return fmt.Errorf("unknown dashboard procedure %q", procedure) }
	if schema == nil {
		if value != nil { return fmt.Errorf("%s does not accept input", procedure) }
		return nil
	}
	return validateSchema(schema.(map[string]any), schema.(map[string]any), value, "$" )
}

${wrappers}

func validateSchema(schema, root map[string]any, value any, path string) error {
	if ref, ok := schema["$ref"].(string); ok {
		name := ref[len("#/$defs/"):]
		defs, _ := root["$defs"].(map[string]any)
		resolved, ok := defs[name].(map[string]any)
		if !ok { return fmt.Errorf("%s: unresolved schema reference %s", path, ref) }
		return validateSchema(resolved, root, value, path)
	}
	if branches, ok := schema["anyOf"].([]any); ok {
		for _, branch := range branches {
			if validateSchema(branch.(map[string]any), root, value, path) == nil { return nil }
		}
		return fmt.Errorf("%s: value does not match any allowed schema", path)
	}
	if expected, ok := schema["const"]; ok && !equalJSON(expected, value) {
		return fmt.Errorf("%s: value must equal %v", path, expected)
	}
	if values, ok := schema["enum"].([]any); ok {
		matched := false
		for _, expected := range values { if equalJSON(expected, value) { matched = true; break } }
		if !matched { return fmt.Errorf("%s: value is not in the allowed set", path) }
	}
	typeName, _ := schema["type"].(string)
	switch typeName {
	case "null": if value != nil { return fmt.Errorf("%s: expected null", path) }
	case "boolean": if _, ok := value.(bool); !ok { return fmt.Errorf("%s: expected boolean", path) }
	case "string":
		text, ok := value.(string); if !ok { return fmt.Errorf("%s: expected string", path) }
		if min, ok := number(schema["minLength"]); ok && float64(len([]rune(text))) < min { return fmt.Errorf("%s: string is too short", path) }
		if max, ok := number(schema["maxLength"]); ok && float64(len([]rune(text))) > max { return fmt.Errorf("%s: string is too long", path) }
		if pattern, ok := schema["pattern"].(string); ok { matched, err := regexp.MatchString(pattern, text); if err != nil || !matched { return fmt.Errorf("%s: string does not match %s", path, pattern) } }
	case "integer", "number":
		n, ok := number(value); if !ok || (typeName == "integer" && n != float64(int64(n))) { return fmt.Errorf("%s: expected %s", path, typeName) }
		if min, ok := number(schema["minimum"]); ok && n < min { return fmt.Errorf("%s: number is below minimum", path) }
		if max, ok := number(schema["maximum"]); ok && n > max { return fmt.Errorf("%s: number is above maximum", path) }
	case "array":
		items, ok := value.([]any); if !ok { return fmt.Errorf("%s: expected array", path) }
		if min, ok := number(schema["minItems"]); ok && float64(len(items)) < min { return fmt.Errorf("%s: array has too few items", path) }
		if max, ok := number(schema["maxItems"]); ok && float64(len(items)) > max { return fmt.Errorf("%s: array has too many items", path) }
		if child, ok := schema["items"].(map[string]any); ok { for index, item := range items { if err := validateSchema(child, root, item, fmt.Sprintf("%s[%d]", path, index)); err != nil { return err } } }
	case "object":
		object, ok := value.(map[string]any); if !ok { return fmt.Errorf("%s: expected object", path) }
		properties, _ := schema["properties"].(map[string]any)
		if required, ok := schema["required"].([]any); ok { for _, raw := range required { name := raw.(string); if _, exists := object[name]; !exists { return fmt.Errorf("%s.%s: required property is missing", path, name) } } }
		for name, childValue := range object {
			if child, exists := properties[name].(map[string]any); exists { if err := validateSchema(child, root, childValue, path+"."+name); err != nil { return err }; continue }
			if schema["additionalProperties"] == false { return fmt.Errorf("%s.%s: additional property is not allowed", path, name) }
			if child, ok := schema["additionalProperties"].(map[string]any); ok { if err := validateSchema(child, root, childValue, path+"."+name); err != nil { return err } }
		}
	}
	return nil
}

func number(value any) (float64, bool) {
	switch value := value.(type) { case float64: return value, true; case float32: return float64(value), true; case int: return float64(value), true; case int64: return float64(value), true; case json.Number: number, err := value.Float64(); return number, err == nil; default: return 0, false }
}

func equalJSON(left, right any) bool {
	leftNumber, leftIsNumber := number(left)
	rightNumber, rightIsNumber := number(right)
	if leftIsNumber || rightIsNumber { return leftIsNumber && rightIsNumber && leftNumber == rightNumber }
	return fmt.Sprint(left) == fmt.Sprint(right)
}
`;
}

function generatePython(contract: DashboardContract): string {
  const roots: Array<[string, Schema]> = [
    ...Object.entries(contract.$defs),
    ["DashboardRuntimeConfig", contract.html.runtimeConfig],
    ...Object.entries(contract.procedures).flatMap(([name, procedure]) => [
      [`${name}Input`, procedure.input ?? { type: "null" }] as [string, Schema],
      [`${name}Output`, procedure.output ?? { type: "null" }] as [string, Schema],
    ]),
  ];
  const declared = pythonDeclarations(roots);
  const declarations = declared.map(([, declaration]) => declaration).join("\n\n");
  const schemas = JSON.stringify(inputSchemas(contract));
  const validators = Object.keys(contract.procedures).map(
    (name) => [name, `validate_${snakeName(name)}_input`] as const,
  );
  const wrappers = validators
    .map(
      ([procedure, validator]) =>
        `def ${validator}(value: object) -> None:\n    validate_input(${JSON.stringify(procedure)}, value)`,
    )
    .join("\n\n");
  const exported = pythonAll([
    ...declared.map(([name]) => name),
    "DashboardInputValidationError",
    "validate_input",
    ...validators.map(([, validator]) => validator),
  ]);
  return `# Code generated by generate-bindings.ts from dashboard/v1/procedures.json. DO NOT EDIT.
# ruff: noqa: E501
from __future__ import annotations

import json
import re
from typing import Literal, NotRequired, Required, TypedDict

# fmt: off
# Generated declarations stay byte-for-byte stable across formatter versions.

${declarations}

_MUTATIONS = frozenset([${mutations(contract).join(", ")}])
_INPUT_SCHEMAS: dict[str, object] = json.loads(${JSON.stringify(schemas)})

${sharedStatements
  .map(
    ([name, text]) =>
      `# The shared SQL of the ${name} procedure, with a psycopg placeholder.\n_${snakeName(name).toUpperCase()}_SQL = """${checkedStatement(name, text).replace("$1", "%s")}"""\n`,
  )
  .join("\n")}

class DashboardInputValidationError(ValueError):
    """A dashboard request does not match its generated JSON Schema."""


def validate_input(procedure: str, value: object) -> None:
    try:
        schema = _INPUT_SCHEMAS[procedure]
    except KeyError as error:
        raise DashboardInputValidationError(f"unknown dashboard procedure {procedure!r}") from error
    if schema is None:
        if value is not None:
            raise DashboardInputValidationError(f"{procedure} does not accept input")
        return
    _validate_schema(schema, schema, value, "$")


${wrappers}


_PATTERNS: dict[str, re.Pattern[str]] = {}


def _ecma_pattern(source: str) -> re.Pattern[str]:
    """Compile one ECMA-262 pattern of the contract so that it matches as the TypeScript host does.

    Outside a bracket expression, a dollar sign becomes an end-of-string anchor, because the Python
    dollar sign also matches before a final line feed. The ASCII flag limits the digit class to the
    ten ASCII digits, as in JavaScript.
    """
    compiled = _PATTERNS.get(source)
    if compiled is None:
        translated: list[str] = []
        escaped = False
        bracket = False
        for character in source:
            if escaped:
                escaped = False
            elif character == "\\\\":
                escaped = True
            elif bracket:
                bracket = character != "]"
            elif character == "[":
                bracket = True
            elif character == "$":
                translated.append(r"\\Z")
                continue
            translated.append(character)
        compiled = re.compile("".join(translated), re.ASCII)
        _PATTERNS[source] = compiled
    return compiled


def _validate_schema(schema: object, root: object, value: object, path: str) -> None:
    assert isinstance(schema, dict) and isinstance(root, dict)
    reference = schema.get("$ref")
    if isinstance(reference, str):
        definitions = root.get("$defs")
        if not isinstance(definitions, dict) or reference.removeprefix("#/$defs/") not in definitions:
            raise DashboardInputValidationError(f"{path}: unresolved schema reference {reference}")
        _validate_schema(definitions[reference.removeprefix("#/$defs/")], root, value, path)
        return
    branches = schema.get("anyOf")
    if isinstance(branches, list):
        for branch in branches:
            try:
                _validate_schema(branch, root, value, path)
                return
            except DashboardInputValidationError:
                pass
        raise DashboardInputValidationError(f"{path}: value does not match any allowed schema")
    if "const" in schema and value != schema["const"]:
        raise DashboardInputValidationError(f"{path}: value must equal {schema['const']!r}")
    allowed = schema.get("enum")
    if isinstance(allowed, list) and value not in allowed:
        raise DashboardInputValidationError(f"{path}: value is not in the allowed set")
    kind = schema.get("type")
    if kind == "null" and value is not None:
        raise DashboardInputValidationError(f"{path}: expected null")
    if kind == "boolean" and not isinstance(value, bool):
        raise DashboardInputValidationError(f"{path}: expected boolean")
    if kind == "string":
        if not isinstance(value, str):
            raise DashboardInputValidationError(f"{path}: expected string")
        if isinstance(schema.get("minLength"), int) and len(value) < schema["minLength"]:
            raise DashboardInputValidationError(f"{path}: string is too short")
        if isinstance(schema.get("maxLength"), int) and len(value) > schema["maxLength"]:
            raise DashboardInputValidationError(f"{path}: string is too long")
        if isinstance(schema.get("pattern"), str) and _ecma_pattern(schema["pattern"]).search(value) is None:
            raise DashboardInputValidationError(f"{path}: string does not match {schema['pattern']}")
    if kind in ("integer", "number"):
        if isinstance(value, bool) or not isinstance(value, int | float):
            raise DashboardInputValidationError(f"{path}: expected {kind}")
        # JSON Schema defines an integer by its value, so a float such as 2.0 is an integer.
        if kind == "integer" and isinstance(value, float) and not value.is_integer():
            raise DashboardInputValidationError(f"{path}: expected integer")
        if isinstance(schema.get("minimum"), int | float) and value < schema["minimum"]:
            raise DashboardInputValidationError(f"{path}: number is below minimum")
        if isinstance(schema.get("maximum"), int | float) and value > schema["maximum"]:
            raise DashboardInputValidationError(f"{path}: number is above maximum")
    if kind == "array":
        if not isinstance(value, list):
            raise DashboardInputValidationError(f"{path}: expected array")
        if isinstance(schema.get("minItems"), int) and len(value) < schema["minItems"]:
            raise DashboardInputValidationError(f"{path}: array has too few items")
        if isinstance(schema.get("maxItems"), int) and len(value) > schema["maxItems"]:
            raise DashboardInputValidationError(f"{path}: array has too many items")
        if isinstance(schema.get("items"), dict):
            for index, item in enumerate(value):
                _validate_schema(schema["items"], root, item, f"{path}[{index}]")
    if kind == "object":
        if not isinstance(value, dict) or not all(isinstance(key, str) for key in value):
            raise DashboardInputValidationError(f"{path}: expected object")
        properties = schema.get("properties", {})
        assert isinstance(properties, dict)
        required = schema.get("required", [])
        assert isinstance(required, list)
        for name in required:
            if name not in value:
                raise DashboardInputValidationError(f"{path}.{name}: required property is missing")
        for name, child_value in value.items():
            child = properties.get(name)
            if isinstance(child, dict):
                _validate_schema(child, root, child_value, f"{path}.{name}")
            elif schema.get("additionalProperties") is False:
                raise DashboardInputValidationError(f"{path}.{name}: additional property is not allowed")
            elif isinstance(schema.get("additionalProperties"), dict):
                _validate_schema(schema["additionalProperties"], root, child_value, f"{path}.{name}")


${exported}
`;
}

/**
 * Rust validates with the `jsonschema` crate the core client already uses for contracts, so its
 * binding carries the procedure names and request schemas rather than a generated validator.
 */
function generateRust(contract: DashboardContract): string {
  const schemas = JSON.stringify(inputSchemas(contract));
  let hashes = "#";
  while (schemas.includes(`"${hashes}`)) hashes += "#";
  const procedures = Object.keys(contract.procedures)
    .map((name) => `${JSON.stringify(name)},`)
    .join("\n");
  return `// Code generated by generate-bindings.ts from dashboard/v1/procedures.json. DO NOT EDIT.
//! The dashboard/v1 procedure names and request schemas.

/// Every dashboard/v1 procedure, in contract order.
pub const PROCEDURES: &[&str] = &[
${procedures}
];

pub(super) const MUTATIONS: &[&str] = &[${mutations(contract).join(", ")}];

/// Each procedure's JSON Schema 2020-12 request schema, or \`null\` when it accepts no input.
pub(crate) const INPUT_SCHEMAS: &str = r${hashes}"${schemas}"${hashes};
${sharedStatements
  .map(
    ([name, text]) =>
      `\n/// The shared SQL of the \`${name}\` procedure.\npub(crate) const ${snakeName(name).toUpperCase()}: &str = r#"${checkedStatement(name, text)}"#;\n`,
  )
  .join("")}`;
}

function generateRuby(contract: DashboardContract): string {
  const schemas = JSON.stringify(inputSchemas(contract));
  const procedures = Object.keys(contract.procedures)
    .map((name) => `          ${JSON.stringify(name)},`)
    .join("\n");
  return `# frozen_string_literal: true

# Code generated by generate-bindings.ts from dashboard/v1/procedures.json. DO NOT EDIT.

module Stablemates
  module Workhorse
    class Dashboard
      # The dashboard/v1 procedure names and request schemas. Internal to the SDK.
      module V1 # :nodoc:
        # Every dashboard/v1 procedure, in contract order.
        PROCEDURES = [
${procedures}
        ].freeze

        MUTATIONS = [
${mutations(contract)
  .map((name) => `          ${name},`)
  .join("\n")}
        ].freeze

        # Each procedure's JSON Schema 2020-12 request schema, or null when it accepts no input.
        INPUT_SCHEMAS = <<~'JSON'.chomp
          ${schemas}
        JSON
${sharedStatements
  .map(
    ([name, text]) =>
      `\n        # The shared SQL of the ${name} procedure.\n        ${snakeName(name).toUpperCase()} = <<~'SQL'.chomp\n${checkedStatement(
        name,
        text,
      )
        .split("\n")
        .map((line) => (line === "" ? "" : `          ${line}`))
        .join("\n")}\n        SQL\n`,
  )
  .join("")}      end
    end
  end
end
`;
}

/**
 * Java carries the request schemas as one string literal, and each shared statement as a text
 * block with the JDBC placeholder in place of `$1`. `checkedStatement` already refuses `"""`, a
 * backslash, and `?`, so a text block carries the statement unchanged.
 */
function generateJava(contract: DashboardContract): string {
  const schemas = JSON.stringify(JSON.stringify(inputSchemas(contract)));
  const procedures = Object.keys(contract.procedures)
    .map((name) => `          ${JSON.stringify(name)}`)
    .join(",\n");
  return `// Code generated by generate-bindings.ts from dashboard/v1/procedures.json. DO NOT EDIT.
package run.workhorse.dashboard;

import java.util.List;

/** The dashboard/v1 procedure names, request schemas, and shared SQL. Internal to the SDK. */
final class V1 {
  /** Every dashboard/v1 procedure, in contract order. */
  static final List<String> PROCEDURES =
      List.of(
${procedures});

  static final List<String> MUTATIONS =
      List.of(
${mutations(contract)
  .map((name) => `          ${name}`)
  .join(",\n")});

  /** Each procedure's JSON Schema 2020-12 request schema, or null when it accepts no input. */
  static final String INPUT_SCHEMAS =
      ${schemas};
${sharedStatements
  .map(
    ([name, text]) =>
      `\n  /** The shared SQL of the ${name} procedure, with a JDBC placeholder. */\n  static final String ${snakeName(name).toUpperCase()} =\n      """\n${checkedStatement(
        name,
        text,
      )
        .replace("$1", "?")
        .split("\n")
        .map((line) => (line === "" ? "" : `      ${line}`))
        .join("\n")}\n      """;\n`,
  )
  .join("")}
  private V1() {}
}
`;
}

/** The delimiter of a C# raw string literal: one quote more than the longest run in `text`. */
function csharpRawDelimiter(text: string): string {
  const longest = Math.max(0, ...Array.from(text.matchAll(/"+/g), (match) => match[0].length));
  return '"'.repeat(Math.max(3, longest + 1));
}

/**
 * C# carries the request schemas as one raw string literal, and each shared statement as a raw
 * string literal with its native `$1` placeholder, because Npgsql sends positional placeholders
 * unchanged (ADR 0107). The file ends in `.g.cs`, so the inline SQL check of
 * scripts/generate-sql-catalogues.ts skips it, as it skips the SQL catalogues.
 */
function generateCSharp(contract: DashboardContract): string {
  const schemas = JSON.stringify(inputSchemas(contract));
  const schemaDelimiter = csharpRawDelimiter(schemas);
  const procedures = Object.keys(contract.procedures)
    .map((name) => `        ${JSON.stringify(name)},`)
    .join("\n");
  const statements = sharedStatements
    .map(([name, text]) => {
      const sql = checkedStatement(name, text);
      const delimiter = csharpRawDelimiter(sql);
      const body = sql
        .split("\n")
        .map((line) => (line === "" ? "" : `        ${line}`))
        .join("\n");
      return `
    /// <summary>The shared SQL of the <c>${name}</c> procedure, with the native <c>$1</c> placeholder.</summary>
    internal const string ${exportedName(name)} =
        ${delimiter}
${body}
        ${delimiter};
`;
    })
    .join("");
  return `// <auto-generated>
// Code generated by typescript/dashboard-server/spec/generate-bindings.ts from dashboard/v1/procedures.json. DO NOT EDIT.
// </auto-generated>
#nullable enable

namespace Workhorse.AspNetCore.Internal;

/// <summary>The dashboard/v1 procedure names, request schemas, and shared SQL.</summary>
internal static class V1
{
    /// <summary>Every dashboard/v1 procedure, in contract order.</summary>
    internal static readonly IReadOnlyList<string> Procedures =
    [
${procedures}
    ];

    internal static readonly IReadOnlyList<string> Mutations =
    [
${mutations(contract)
  .map((name) => `        ${name},`)
  .join("\n")}
    ];

    /// <summary>Each procedure's JSON Schema 2020-12 request schema, or <c>null</c> when it accepts no input.</summary>
    internal const string InputSchemas =
        ${schemaDelimiter}${schemas}${schemaDelimiter};
${statements}}
`;
}

export async function composeDashboardBindings(): Promise<Record<string, string>> {
  const contract = JSON.parse(await readFile(contractPath, "utf8")) as DashboardContract;
  return {
    "go/dashboard/v1_generated.go": execFileSync("gofmt", {
      input: generateGo(contract),
      encoding: "utf8",
    }),
    "python/src/workhorse/dashboard_v1.py": generatePython(contract),
    "rust/src/dashboard/v1_generated.rs": execFileSync(
      "rustfmt",
      ["--edition", "2021", "--emit", "stdout"],
      { cwd: repositoryRoot, input: generateRust(contract), encoding: "utf8" },
    ),
    "ruby/lib/stablemates/workhorse/dashboard/v1_generated.rb": generateRuby(contract),
    "jvm/workhorse/src/main/java/run/workhorse/dashboard/V1.java": generateJava(contract),
    "dotnet/src/Workhorse.AspNetCore/Internal/V1.g.cs": generateCSharp(contract),
  };
}

export async function checkDashboardBindings(): Promise<string[]> {
  const bindings = await composeDashboardBindings();
  const stale: string[] = [];
  for (const [name, content] of Object.entries(bindings)) {
    const committed = await readFile(outputPaths[name as keyof typeof outputPaths], "utf8").catch(
      () => null,
    );
    if (committed !== content) stale.push(name);
  }
  return stale;
}

const invokedDirectly =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (invokedDirectly) {
  if (process.argv.includes("--check")) {
    const stale = await checkDashboardBindings();
    if (stale.length > 0) {
      console.error(
        `Dashboard bindings are stale: ${stale.join(", ")}. Run pnpm dashboard-bindings:generate and commit the result.`,
      );
      process.exit(1);
    }
    console.log("Dashboard bindings match dashboard/v1/procedures.json.");
  } else {
    const bindings = await composeDashboardBindings();
    for (const [name, content] of Object.entries(bindings)) {
      await writeFile(outputPaths[name as keyof typeof outputPaths], content);
    }
    console.log(`Wrote ${Object.keys(bindings).join(", ")}`);
  }
}
