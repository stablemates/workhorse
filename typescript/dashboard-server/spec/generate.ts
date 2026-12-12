import { readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isProcedure } from "@orpc/server";
import { z } from "zod";
// Before the router: this module wraps `superRefine`, so it must run before the router builds its
// schemas.
import { customValidation, customValidationFunctions } from "./custom-validation.js";
import { outsideValues, readOutsideValueIndex, type OutsideValueIndex } from "./outside-values.js";
import { dashboardRouter } from "../src/server/router.js";
import {
  DASHBOARD_BROWSER_MODULES_PLACEHOLDER,
  DASHBOARD_RUNTIME_CONFIG_PLACEHOLDER,
  dashboardRuntimeConfigSchema,
} from "../src/server/html.js";
import { generateResponseSchemas } from "./response-schemas.js";
import {
  composeDashboardOpenApi,
  type DashboardConformance,
  type DashboardManifest,
  type DashboardProcedures,
} from "./openapi.js";
import {
  classifyDashboardSurface,
  describeDashboardSurface,
  mergeDashboardSurface,
  type DashboardSurface,
  type SurfaceFinding,
} from "./compatibility.js";

/**
 * Generate the committed `dashboard/v1` wire-contract artifacts from the dashboard router.
 *
 * The router is the generator and the committed artifacts are the authority, the same relation
 * `sql/schema/current.sql` has to the migrations. `pnpm dashboard-spec:check` and the
 * `dashboard-spec.test.ts` parity test regenerate and diff, so a router change that alters the
 * wire contract must land with regenerated artifacts — a conscious, reviewed contract change.
 *
 * A diff alone cannot say whether the change added or removed, because regenerating rewrites the
 * artifact either way. `governed-surface.json` answers that: it accumulates every procedure,
 * request field, and response field `dashboard/v1` has served, and neither `--check` nor the
 * generator may drop from it. Removing a procedure therefore fails by name rather than passing as a
 * faithfully regenerated diff.
 */

const specDirectory = dirname(fileURLToPath(import.meta.url));
const artifactDirectory = join(specDirectory, "..", "..", "..", "dashboard", "v1");

const errorEnvelope = {
  type: "object",
  properties: {
    json: {
      type: "object",
      properties: {
        defined: { const: false },
        code: { type: "string" },
        status: { type: "number" },
        message: { type: "string" },
        data: {},
      },
      required: ["defined", "code", "status", "message"],
    },
  },
  required: ["json"],
};

interface ProcedureEntry {
  path: string;
  mutation: boolean;
  input: Record<string, unknown> | null;
  output: unknown;
}

/**
 * Spell a nullable schema as an `anyOf` union, whichever shape zod emitted.
 *
 * JSON Schema admits two spellings for "a string or null": a `type` array, and an `anyOf` of two
 * branches. zod has emitted both across releases, and the response schemas emit only `anyOf`. A
 * bare zod upgrade would otherwise rewrite the committed artifacts and widen the generated Go and
 * Python fields to `any`, because `generate-bindings.ts` reads nullability from `anyOf` alone.
 * Normalizing here keeps the published contract answerable to the router rather than to zod's
 * current spelling.
 */
function normalizeNullableUnions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeNullableUnions);
  if (value === null || typeof value !== "object") return value;
  const schema = Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, child]) => [
      key,
      normalizeNullableUnions(child),
    ]),
  );
  const { type, ...rest } = schema;
  if (!Array.isArray(type) || type.length !== 2 || !type.includes("null")) return schema;
  const named = type.find((member) => member !== "null");
  return { ...rest, anyOf: [{ type: named }, { type: "null" }] };
}

function routerProcedures(): Map<string, { mutation: boolean; input: unknown }> {
  const procedures = new Map<string, { mutation: boolean; input: unknown }>();
  for (const [name, candidate] of Object.entries(dashboardRouter.dashboard)) {
    if (!isProcedure(candidate) || typeof candidate["~orpc"].meta.mutation !== "boolean") {
      throw new Error(`Classify dashboard.${name} as a read or a mutation`);
    }
    procedures.set(name, {
      mutation: candidate["~orpc"].meta.mutation,
      input: candidate["~orpc"].inputSchema,
    });
  }
  return procedures;
}

/** Compose every artifact as its exact file content, keyed by file name. */
export function composeDashboardSpec(): Record<string, string> {
  const procedures = routerProcedures();
  const { responses, definitions } = generateResponseSchemas();

  const missing = [...procedures.keys()].filter((name) => !(name in responses));
  const orphaned = Object.keys(responses).filter((name) => !procedures.has(name));
  if (missing.length > 0 || orphaned.length > 0) {
    throw new Error(
      `The router and the inferred responses disagree: missing ${missing.join(", ") || "none"}; ` +
        `orphaned ${orphaned.join(", ") || "none"}`,
    );
  }

  const entries: Record<string, ProcedureEntry> = {};
  for (const [name, procedure] of procedures) {
    entries[name] = {
      path: `/rpc/dashboard/${name}`,
      mutation: procedure.mutation,
      input: procedure.input
        ? (normalizeNullableUnions(
            z.toJSONSchema(procedure.input as z.ZodType, { target: "draft-2020-12", io: "input" }),
          ) as Record<string, unknown>)
        : null,
      output: responses[name],
    };
  }

  const manifest = {
    formatVersion: 1,
    contractVersion: 1,
    readSurfaceVersion: 1,
    transport: {
      protocol: "orpc-rpc",
      method: "POST",
      pathTemplate: "{basePath}/rpc/dashboard/{procedure}",
      requestContentType: "application/json",
      requestEnvelope: { json: "<input>" },
      successEnvelope: { json: "<output>" },
      emptySuccessBody: {},
      errorEnvelope,
    },
    authentication: {
      delegated: true,
      unauthenticatedStatus: 401,
      forbiddenStatus: 403,
      singleAdminRoutes: { login: "{basePath}/login", logout: "{basePath}/logout" },
    },
    csrf: {
      mechanism: "same-origin",
      rule: "Mutation procedures require an Origin header matching the request origin; a mismatched or unparsable Origin is rejected with status 403 before the procedure runs.",
    },
    procedures: Object.fromEntries(
      [...procedures].map(([name, procedure]) => [name, { mutation: procedure.mutation }]),
    ),
  };

  const proceduresDocument = {
    formatVersion: 1,
    contractVersion: 1,
    $schema: "https://json-schema.org/draft/2020-12/schema",
    procedures: entries,
    html: {
      runtimeConfigPlaceholder: DASHBOARD_RUNTIME_CONFIG_PLACEHOLDER,
      browserModulesPlaceholder: DASHBOARD_BROWSER_MODULES_PLACEHOLDER,
      runtimeConfig: normalizeNullableUnions(
        z.toJSONSchema(dashboardRuntimeConfigSchema, {
          target: "draft-2020-12",
          io: "output",
        }),
      ),
    },
    $defs: definitions,
  };

  const manifestContent = `${JSON.stringify(manifest, null, 2)}\n`;
  const proceduresContent = `${JSON.stringify(proceduresDocument, null, 2)}\n`;
  // The OpenAPI document derives from the two artifacts above and the committed conformance
  // fixtures, so it follows a fixture change only once `dashboard-conformance:generate` has run.
  const conformance = JSON.parse(
    readFileSync(join(artifactDirectory, "conformance.json"), "utf8"),
  ) as DashboardConformance;

  return {
    "manifest.json": manifestContent,
    "procedures.json": proceduresContent,
    "openapi.json": composeDashboardOpenApi({
      manifest: JSON.parse(manifestContent) as DashboardManifest,
      procedures: JSON.parse(proceduresContent) as DashboardProcedures,
      conformance,
    }),
  };
}

const surfaceFile = "governed-surface.json";

const emptySurface: DashboardSurface = { formatVersion: 1, procedures: {} };

async function readPromisedSurface(): Promise<DashboardSurface> {
  const committed = await readFile(join(artifactDirectory, surfaceFile), "utf8").catch(() => null);
  return committed === null ? emptySurface : (JSON.parse(committed) as DashboardSurface);
}

/** The wire surface the composed artifacts serve right now. */
function currentSurface(artifacts: Record<string, string>): DashboardSurface {
  const document = JSON.parse(artifacts["procedures.json"] ?? "{}") as Parameters<
    typeof describeDashboardSurface
  >[0];
  return describeDashboardSurface(
    document,
    routerCustomValidation(),
    routerCustomValidationValues(),
  );
}

/** The request checks of each procedure that JSON Schema cannot state, read from the router. */
export function routerCustomValidation(): Record<string, Record<string, string[]>> {
  const custom: Record<string, Record<string, string[]>> = {};
  for (const [name, procedure] of routerProcedures()) {
    custom[name] = customValidation(procedure.input);
  }
  return custom;
}

let outsideValueIndex: OutsideValueIndex | undefined;

/**
 * The values that the request checks of each procedure read from outside their functions, read
 * from the server source.
 */
export function routerCustomValidationValues(): Record<string, Record<string, string>> {
  // The server source does not change while the generator runs, so one index serves each call.
  outsideValueIndex ??= readOutsideValueIndex();
  const index = outsideValueIndex;
  const values: Record<string, Record<string, string>> = {};
  for (const [name, procedure] of routerProcedures()) {
    values[name] = outsideValues(customValidationFunctions(procedure.input), index);
  }
  return values;
}

function renderSurface(surface: DashboardSurface): string {
  return `${JSON.stringify(surface, null, 2)}\n`;
}

export function formatFindings(findings: readonly SurfaceFinding[]): string {
  return findings
    .map(
      (finding) =>
        `  ${finding.classification === "breaking" ? "breaking" : "cannot prove compatible"}: ${finding.subject} ${finding.change}`,
    )
    .join("\n");
}
export interface DashboardSpecReport {
  stale: string[];
  findings: SurfaceFinding[];
}

export async function checkDashboardSpec(): Promise<DashboardSpecReport> {
  const artifacts = composeDashboardSpec();
  const stale: string[] = [];
  for (const [name, content] of Object.entries(artifacts)) {
    const committed = await readFile(join(artifactDirectory, name), "utf8").catch(() => null);
    if (committed !== content) stale.push(name);
  }
  const committedSurface = await readFile(join(artifactDirectory, surfaceFile), "utf8").catch(
    () => null,
  );
  const promised =
    committedSurface === null ? emptySurface : (JSON.parse(committedSurface) as DashboardSurface);
  const current = currentSurface(artifacts);
  const findings = classifyDashboardSurface(promised, current);
  // A break is reported on its own. Naming the promise file stale as well would tell the author to
  // regenerate, which is exactly the move the generator refuses.
  if (
    findings.length === 0 &&
    committedSurface !== renderSurface(mergeDashboardSurface(promised, current))
  )
    stale.push(surfaceFile);
  return { stale, findings };
}

const invokedDirectly =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);

const breakingGuidance =
  "dashboard/v1 is bound to matching SDK backends and a browser bundle, so a break here creates " +
  "dashboard/v2 rather than moving a package major (ADR 0054). Restore the surface, or take the " +
  "break deliberately with --accept-breaking. If a change that the check cannot prove compatible " +
  "only accepts more requests, confirm that by review and take it with --accept-breaking.";

if (invokedDirectly) {
  const acceptBreaking = process.argv.includes("--accept-breaking");
  if (process.argv.includes("--check")) {
    const { stale, findings } = await checkDashboardSpec();
    if (findings.length > 0) {
      console.error(
        `dashboard/v1 has changes that break a caller, or that the check cannot prove compatible:\n${formatFindings(findings)}\n\n${breakingGuidance}`,
      );
      process.exit(1);
    }
    if (stale.length > 0) {
      console.error(
        `dashboard/v1 is stale: ${stale.join(", ")}. The change is additive. Run pnpm dashboard-spec:generate and commit the result.`,
      );
      process.exit(1);
    }
    console.log(
      "dashboard/v1 matches the router, and every promised procedure and field is served.",
    );
  } else {
    const artifacts = composeDashboardSpec();
    const promised = await readPromisedSurface();
    const current = currentSurface(artifacts);
    const findings = classifyDashboardSurface(promised, current);
    if (findings.length > 0 && !acceptBreaking) {
      console.error(
        `dashboard/v1 has changes that break a caller, or that the check cannot prove compatible:\n${formatFindings(findings)}\n\n${breakingGuidance}`,
      );
      process.exit(1);
    }
    const surface = acceptBreaking ? current : mergeDashboardSurface(promised, current);
    for (const [name, content] of Object.entries(artifacts)) {
      await writeFile(join(artifactDirectory, name), content);
    }
    await writeFile(join(artifactDirectory, surfaceFile), renderSurface(surface));
    console.log(
      `Wrote ${[...Object.keys(artifacts), surfaceFile].join(", ")} to ${artifactDirectory}`,
    );
  }
}
