import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Queryable } from "../typescript/core/src/types.js";
import {
  assertFixtureValue,
  readPointer,
  resolveReferences,
  type JsonValue,
} from "./verify-sql-protocol.js";

export { readPointer, resolveReferences, type JsonValue };

/**
 * Execute the committed `dashboard/v1/conformance.json` fixtures against a dashboard backend.
 *
 * The fixtures are HTTP-level golden exchanges: SQL seed steps bring a freshly installed schema to
 * a known state, then each exchange posts one oRPC envelope and asserts the exact response status
 * and body. The TypeScript dashboard server is the reference implementation bound by these
 * fixtures (`typescript/dashboard-server/test/conformance.test.ts`); a foreign backend passes them
 * by wiring its own transport into `DashboardConformanceTransport`.
 */

export interface DashboardConformanceHarness {
  basePath: string;
  origin: string;
  crossOrigin: string;
  authenticatedActor: string;
  environment: string;
  configuredWorkers: string[];
  maintenanceLoops: { tickIntervalMs: number };
  /** The read bound, in milliseconds, that every backend under test runs each dashboard read under. */
  statementTimeoutMs: number;
}

export interface DashboardConformanceSeedStep {
  id: string;
  sql: string;
  parameters?: JsonValue[];
  expect?: { rows: JsonValue[] };
  capture?: Record<string, string>;
}

/**
 * The backend deployment that answers an exchange. "redact-error-stacks" is the writable
 * deployment with the stack redaction option of the host on.
 */
export type DashboardConformanceMode =
  | "writable"
  | "read-only"
  | "operator"
  | "legacy"
  | "legacy-read-only"
  | "redact-error-stacks";
export type DashboardConformanceOrigin = "same" | "cross" | "none";
export type DashboardConformanceHost = "same" | "foreign";

export interface DashboardConformanceExchange {
  id: string;
  procedure: string;
  /** Which backend deployment answers this exchange. Defaults to "writable". */
  mode?: DashboardConformanceMode;
  /** Origin header behavior. Defaults to "same". */
  origin?: DashboardConformanceOrigin;
  /** Request host: the harness origin's host, or the host of `crossOrigin`. Defaults to "same". */
  host?: DashboardConformanceHost;
  /** HTTP method. Defaults to "POST". */
  method?: string;
  /** Literal JSON request body (the oRPC envelope), after `$ref` resolution. */
  request: JsonValue;
  /**
   * The exact request body. When it is present, the runner sends it in place of `request`, with no
   * `$ref` resolution. It holds a number that a parsed JSON value of a runner cannot keep, such as
   * `1e400` or `1.9999999999999999`. Then `request` is `null`.
   */
  requestText?: string;
  expect: { status: number; body: JsonValue };
  capture?: Record<string, string>;
  /**
   * Generator input, ignored by verification: response-body pointers (`*` matches one segment)
   * whose values are environment-dependent and must stay `$type` matchers on regeneration.
   */
  coerce?: Record<string, string>;
}

export interface DashboardConformanceScenario {
  id: string;
  seed?: DashboardConformanceSeedStep[];
  exchanges?: DashboardConformanceExchange[];
}

export interface DashboardConformanceFixtures {
  formatVersion: number;
  contractVersion: number;
  harness: DashboardConformanceHarness;
  scenarios: DashboardConformanceScenario[];
}

interface DashboardManifest {
  formatVersion: number;
  contractVersion: number;
  procedures: Record<string, { mutation: boolean }>;
}

export interface DashboardConformanceTransport {
  /** Answer one owned HTTP request in the given deployment mode. */
  handle(mode: DashboardConformanceMode, request: Request): Promise<Response | null>;
}

export async function loadDashboardConformanceFixtures(
  repository: string,
): Promise<{ fixtures: DashboardConformanceFixtures; manifest: DashboardManifest }> {
  const directory = path.join(repository, "dashboard", "v1");
  const [fixtures, manifest] = await Promise.all([
    readJson<DashboardConformanceFixtures>(path.join(directory, "conformance.json")),
    readJson<DashboardManifest>(path.join(directory, "manifest.json")),
  ]);
  return { fixtures, manifest };
}

export function conformanceExchangeRequest(
  harness: DashboardConformanceHarness,
  exchange: DashboardConformanceExchange,
  body: JsonValue,
): Request {
  const headers = new Headers({ "content-type": "application/json" });
  const origin = exchange.origin ?? "same";
  if (origin === "same") headers.set("origin", harness.origin);
  if (origin === "cross") headers.set("origin", harness.crossOrigin);
  const method = exchange.method ?? "POST";
  const base = exchange.host === "foreign" ? harness.crossOrigin : harness.origin;
  return new Request(
    `${base}${harness.basePath}/rpc/dashboard/${exchange.procedure}`,
    method === "GET" || method === "HEAD"
      ? { method, headers }
      : { method, headers, body: exchange.requestText ?? JSON.stringify(body) },
  );
}

export async function executeConformanceSeedStep(
  database: Queryable,
  scenarioId: string,
  step: DashboardConformanceSeedStep,
  references: Map<string, JsonValue>,
): Promise<void> {
  const location = `${scenarioId}/${step.id}`;
  const parameters = (step.parameters ?? []).map((value) => {
    const resolved = resolveReferences(value, references);
    return Array.isArray(resolved) ? JSON.stringify(resolved) : resolved;
  });
  try {
    const result = await database.query(step.sql, parameters);
    const rows = toJson(result.rows);
    if (step.expect) assertFixtureValue(step.expect.rows, rows, `${location}.rows`, references);
    for (const [name, pointer] of Object.entries(step.capture ?? {})) {
      references.set(name, readPointer(rows, pointer, location));
    }
  } catch (error) {
    throw annotate(error, location);
  }
}

export async function verifyDashboardConformanceFixtures(
  database: Queryable,
  repository: string,
  transport: DashboardConformanceTransport,
): Promise<{ scenarios: number; seedSteps: number; exchanges: number }> {
  const { fixtures, manifest } = await loadDashboardConformanceFixtures(repository);
  if (fixtures.contractVersion !== manifest.contractVersion) {
    throw new Error("conformance.json and manifest.json disagree on contractVersion");
  }
  let seedSteps = 0;
  let exchanges = 0;

  // One reference namespace spans the whole file: identifiers captured while seeding are cited
  // by exchanges in later scenarios, and mutation responses can be captured for follow-up reads.
  const references = new Map<string, JsonValue>();
  for (const scenario of fixtures.scenarios) {
    for (const step of scenario.seed ?? []) {
      seedSteps += 1;
      await executeConformanceSeedStep(database, scenario.id, step, references);
    }

    for (const exchange of scenario.exchanges ?? []) {
      exchanges += 1;
      const location = `${scenario.id}/${exchange.id}`;
      if (!(exchange.procedure in manifest.procedures)) {
        throw new Error(`${location} exercises unknown procedure ${exchange.procedure}`);
      }
      const body = resolveReferences(exchange.request, references);
      const request = conformanceExchangeRequest(fixtures.harness, exchange, body);
      const response = await transport.handle(exchange.mode ?? "writable", request);
      if (!response) throw new Error(`${location} was not answered by the dashboard backend`);
      try {
        if (response.status !== exchange.expect.status) {
          throw new Error(`expected status ${exchange.expect.status}, received ${response.status}`);
        }
        const actual = (await response.json()) as JsonValue;
        assertFixtureValue(exchange.expect.body, actual, `${location}.body`, references);
        for (const [name, pointer] of Object.entries(exchange.capture ?? {})) {
          references.set(name, readPointer(actual, pointer, location));
        }
      } catch (error) {
        throw annotate(error, location);
      }
    }
  }

  assertConformanceCoverage(fixtures, manifest);
  return { scenarios: fixtures.scenarios.length, seedSteps, exchanges };
}

const operatorCapabilities: Record<string, readonly string[]> = {
  tasks: ["canCompleteHumanWait"],
  tasksCursor: ["canCompleteHumanWait"],
  queues: ["canPause", "canPurge", "canSetTier", "canSetHistory"],
  workers: ["canManageWorkers"],
  settings: ["editable"],
  taskDetail: ["canSignal", "canCompleteHumanWait"],
  humanWaits: ["canSignal", "canComplete"],
  taskGroupDetail: ["canCancel"],
};

/**
 * Require the fixtures to exercise the whole procedure surface: a successful exchange for every
 * procedure, plus the cross-origin rejection and read-only FORBIDDEN behavior for every mutation,
 * at least one exchange for each error envelope status the contract names, and a refused host.
 * A read must also be refused for a foreign Origin and served without an Origin header (SM-1675).
 */
function assertConformanceCoverage(
  fixtures: DashboardConformanceFixtures,
  manifest: DashboardManifest,
): void {
  const succeeded = new Set<string>();
  const crossRejected = new Set<string>();
  const readOnlyForbidden = new Set<string>();
  const operatorCoverage = new Set<string>();
  let legacyPreviewServed = false;
  let legacyPreviewRefused = false;
  const errorStatuses = new Set<number>();
  let foreignHostRefused = false;
  let crossOriginReadRefused = false;
  let originlessReadServed = false;

  for (const scenario of fixtures.scenarios) {
    for (const exchange of scenario.exchanges ?? []) {
      const mode = exchange.mode ?? "writable";
      const origin = exchange.origin ?? "same";
      const status = exchange.expect.status;
      if (status >= 400) errorStatuses.add(status);
      if (status === 421 && exchange.host === "foreign") foreignHostRefused = true;
      const read = manifest.procedures[exchange.procedure]?.mutation === false;
      const expected = exchange.expect.body as { json?: Record<string, JsonValue> };
      const forbidden =
        status === 403 &&
        expected.json?.code === "FORBIDDEN" &&
        expected.json.defined === false &&
        expected.json.status === 403 &&
        expected.json.message === "This dashboard is read-only";
      const sameOriginPost = origin === "same" && (exchange.method ?? "POST") === "POST";
      if (sameOriginPost && exchange.procedure === "previewRedriveDeadLetters") {
        if (mode === "legacy" && status === 200) legacyPreviewServed = true;
        if (mode === "legacy-read-only" && forbidden) legacyPreviewRefused = true;
      }
      if (mode === "operator" && sameOriginPost) {
        const flags = operatorCapabilities[exchange.procedure] ?? [];
        const input = exchange.request as { json?: { audit?: { actor?: string } } } | null;
        if (
          read
            ? status === 200 && flags.every((flag) => expected.json?.[flag] === false)
            : forbidden &&
              exchange.requestText === undefined &&
              input?.json?.audit?.actor === "browser-operator"
        ) {
          operatorCoverage.add(exchange.procedure);
        }
      }
      if (read && mode === "writable" && origin === "cross" && status === 403) {
        crossOriginReadRefused = true;
      }
      if (read && mode === "writable" && origin === "none" && status < 300) {
        originlessReadServed = true;
      }
      if (status < 300 && mode === "writable" && origin === "same") {
        succeeded.add(exchange.procedure);
      }
      if (status === 403 && mode === "writable" && origin !== "same") {
        crossRejected.add(exchange.procedure);
      }
      if (forbidden && mode === "read-only" && sameOriginPost) {
        readOnlyForbidden.add(exchange.procedure);
      }
    }
  }

  const missing: string[] = [];
  if (!legacyPreviewServed) missing.push("no successful preview without an admin list");
  if (!legacyPreviewRefused) missing.push("no read-only preview refusal without an admin list");
  for (const [name, { mutation }] of Object.entries(manifest.procedures)) {
    if (!succeeded.has(name)) missing.push(`${name} has no successful exchange`);
    if (!operatorCoverage.has(name)) missing.push(`${name} has no read-only operator exchange`);
    if (mutation && !crossRejected.has(name)) {
      missing.push(`${name} has no cross-origin rejection exchange`);
    }
    if (mutation && !readOnlyForbidden.has(name)) {
      missing.push(`${name} has no read-only FORBIDDEN exchange`);
    }
  }
  for (const status of [400, 404, 405]) {
    if (!errorStatuses.has(status)) missing.push(`no exchange covers status ${status}`);
  }
  if (!foreignHostRefused) missing.push("no exchange refuses a foreign host with status 421");
  if (!crossOriginReadRefused)
    missing.push("no exchange refuses a cross-origin read with status 403");
  if (!originlessReadServed) missing.push("no exchange serves a read without an Origin header");
  if (missing.length > 0) {
    throw new Error(`Dashboard conformance fixtures lack coverage:\n${missing.join("\n")}`);
  }
}

function toJson<T>(value: T): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function annotate(error: unknown, location: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${location}: ${message}`, { cause: error });
}

async function readJson<T>(filename: string): Promise<T> {
  return JSON.parse(await readFile(filename, "utf8")) as T;
}
