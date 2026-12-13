import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { SaxesParser } from "saxes";
import {
  type Acceptance as JvmAcceptance,
  type AdvisoryFinding as JvmFinding,
  type ResolvedModule,
  acceptanceFileName as jvmAcceptanceFileName,
  findProblems as findJvmProblems,
  findAdvisories,
  moduleKey,
  parseAcceptances as parseJvmAcceptances,
  scanCallerClassPaths,
} from "./audit-jvm-dependencies.js";
import {
  type Acceptance,
  type AdvisoryFinding,
  type AuditProblem,
  collectFindings,
  describeProblems,
  findProblems,
  acceptanceFileName as npmAcceptanceFileName,
  parseAcceptances as parseNpmAcceptances,
  readAuditReport,
  readJudgedReport,
} from "./audit-npm-dependencies.js";
import { releaseConsumers } from "./jvm-verification-metadata.js";
import { pythonFrameworkProjects } from "./python-frameworks.js";

/**
 * Dependency advisory scanning for the build and publication tooling.
 *
 * `pnpm npm:vuln` and `pnpm python:vuln` judge the published closure: what a consumer installs.
 * Build tooling never reaches a consumer, but it executes in CI and in the release jobs, beside the
 * credentials that publish. [ADR 0058](../docs/decisions/0058-fix-the-current-line-and-gate-floors-on-upstream-end-of-life.md)
 * puts that tooling inside the advisory gate, in its own lane, and this file is that lane.
 *
 * The lane has three scans. The npm scan runs `pnpm audit` over the whole workspace, development
 * dependencies included. The Python scan runs `pip-audit` over the uv export with every dependency
 * group, plus `python/build-constraints.txt`, which pins the build backend that uv.lock does not
 * cover. The JVM scan asks the OSV database about each component of the Gradle verification
 * metadata: the JVM build, which signs the release, and the three release consumers. That metadata
 * holds each artifact that those builds resolve: the plugin class path, each configuration, and the
 * detached configurations (`scripts/jvm-verification-metadata.ts`).
 *
 * The tooling list judges only the findings that do not belong to a production gate. The lane also
 * reads each production tree. The npm scan compares the advisory and dependency path. The Python
 * scan compares the advisory. A tooling acceptance cannot let a production finding pass.
 *
 * A release job gives the npm scan the report that `pnpm npm:vuln` judged, with
 * `--npm-production-report`. Thus the report that removes a finding from the tooling list is the
 * report that the production list judged, so one answer of the service cannot let an advisory pass
 * both gates (SM-2114). Without the option, the npm scan asks the service again, and that report
 * can have an advisory that `pnpm npm:vuln` did not see. Thus the npm scan also judges each finding
 * of the production report that it uses against `scripts/npm-advisory-acceptances.json`.
 *
 * For the JVM scan, the production gate is `pnpm jvm:vuln`, which reads the runtime class paths that
 * a caller resolves. The JVM scan runs that same resolution only when it has a finding or an entry
 * to judge, because the resolution builds and publishes the three artifacts with Gradle. That
 * resolution asks OSV again, and OSV can publish an advisory after `pnpm jvm:vuln` ran. Thus the
 * JVM scan judges each finding by its advisory and module. A pair that its own caller report has,
 * or that `scripts/jvm-advisory-acceptances.json` names, belongs to the production list, and the
 * JVM scan judges that pair against that list with the rules of `pnpm jvm:vuln`. The tooling list
 * judges every other pair. If OSV publishes an advisory between the two scans of one run, the run
 * fails closed, and a second run passes once the production list accepts it.
 */

/** A written decision to let one Python advisory pass in the development or build tooling. */
export interface PythonAcceptance {
  /** Identifier `pip-audit` reports, for example `PYSEC-2024-48` or `GHSA-…`. */
  readonly id: string;
  /** Distribution the advisory names, recorded so a reader does not have to open the advisory. */
  readonly package: string;
  /** Why the advisory does not block a merge or a release. */
  readonly reason: string;
  /** ISO date this entry stops being accepted, after which the lane fails until someone looks. */
  readonly reviewBy: string;
}

/** The tooling acceptance list: one section per ecosystem the lane reads. */
export interface ToolingAcceptances {
  readonly npm: readonly Acceptance[];
  readonly python: readonly PythonAcceptance[];
  /** One entry per OSV advisory and `group:name` module, as in `pnpm jvm:vuln`. */
  readonly jvm: readonly JvmAcceptance[];
}

/** One Python advisory reaching one installed distribution. */
export interface PythonFinding {
  readonly id: string;
  /** Other identifiers for the same advisory, such as a CVE or GHSA alias. */
  readonly aliases: readonly string[];
  readonly package: string;
  readonly version: string;
  readonly fixVersions: readonly string[];
}

interface PipAuditVulnerability {
  readonly id?: string;
  readonly aliases?: readonly string[];
  readonly fix_versions?: readonly string[];
}

interface PipAuditDependency {
  readonly name?: string;
  readonly version?: string;
  readonly vulns?: readonly PipAuditVulnerability[];
  readonly skip_reason?: string;
}

/** What `pip-audit --format json` writes. */
export interface PipAuditReport {
  readonly dependencies?: readonly PipAuditDependency[];
}

const repositoryRoot = path.resolve(import.meta.dirname, "..");

/** Where the tooling acceptance list lives, named in every failure so the reader knows what to edit. */
export const toolingAcceptanceFileName = "scripts/tooling-advisory-acceptances.json";

// The build backend every Python build uses. CI and the release builds name it in UV_BUILD_CONSTRAINT.
const buildConstraints = "python/build-constraints.txt";

const heading = "Build and publication tooling advisories need a decision:";

/**
 * The Gradle verification metadata that the JVM scan reads: the JVM build, then each release
 * consumer that `pnpm jvm:package-check` and `pnpm release:verify maven` run.
 */
export const jvmMetadataFiles: readonly string[] = [
  "jvm/gradle/verification-metadata.xml",
  ...releaseConsumers.map(
    (consumer) => `jvm/release-consumer/${consumer}/gradle/verification-metadata.xml`,
  ),
];

/** One verification metadata file and its text. */
export interface MetadataFile {
  /** Path from the repository root, which a finding names. */
  readonly file: string;
  readonly contents: string;
}

/** The namespace of the root element that Gradle writes in a verification metadata file. */
const gradleVerificationNamespace = "https://schema.gradle.org/dependency-verification";

/** A refusal of the content of a well-formed file, which the parse error handler passes through. */
class MetadataRefusal extends Error {}

/**
 * The `<component>` entries of one Gradle verification metadata file.
 *
 * An XML parser reads the file. It decodes entity and character references in attribute values,
 * ignores comments, and refuses a file that is not well-formed XML, for example a truncated file.
 * Only a `component` element directly in `<verification-metadata><components>` is a component.
 *
 * A file with no component is refused, because a file that the scan cannot read would otherwise
 * read as a build with no advisory. A release consumer trusts the `run.workhorse` group with no
 * component entry, so the scan never asks about it.
 */
export function parseVerificationMetadata(
  file: string,
  contents: string,
): readonly ResolvedModule[] {
  const modules: ResolvedModule[] = [];
  const open: string[] = [];
  const parser = new SaxesParser({ xmlns: true });
  parser.on("opentag", (tag) => {
    const name = tag.uri === gradleVerificationNamespace ? tag.local : `{${tag.uri}}${tag.local}`;
    if (open.length === 0 && name !== "verification-metadata") {
      throw new MetadataRefusal(
        `${file} is not Gradle verification metadata: its root element is <${tag.name}>`,
      );
    }
    if (name === "component" && open.join("/") === "verification-metadata/components") {
      const group = tag.attributes.group?.value;
      const componentName = tag.attributes.name?.value;
      const version = tag.attributes.version?.value;
      if (!group || !componentName || !version) {
        throw new MetadataRefusal(`${file} has a component without a group, a name, or a version`);
      }
      if (group !== "run.workhorse") modules.push({ group, name: componentName, version });
    }
    open.push(name);
  });
  parser.on("closetag", () => open.pop());
  try {
    parser.write(contents).close();
  } catch (error) {
    if (error instanceof MetadataRefusal) throw error;
    throw new Error(
      `${file} is not well-formed XML: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (modules.length === 0) {
    throw new Error(`${file} has no component. The JVM scan cannot read the build that it scans.`);
  }
  return modules;
}

/** Each distinct module version in the metadata files, with each file that lists it. */
export function metadataModules(
  files: readonly MetadataFile[],
): ReadonlyMap<string, { readonly module: ResolvedModule; readonly reachedBy: string[] }> {
  const modules = new Map<string, { module: ResolvedModule; reachedBy: string[] }>();
  for (const { file, contents } of files) {
    for (const module of parseVerificationMetadata(file, contents)) {
      const key = `${moduleKey(module)}:${module.version}`;
      const entry = modules.get(key) ?? { module, reachedBy: [] };
      if (!entry.reachedBy.includes(file)) entry.reachedBy.push(file);
      modules.set(key, entry);
    }
  }
  return new Map([...modules].toSorted(([left], [right]) => left.localeCompare(right)));
}

/**
 * Flatten one or more `pip-audit` reports into one entry per advisory and distribution.
 *
 * The development export and the build backend are audited in separate runs, and a distribution
 * both pin at one version appears in each. It is reported once.
 */
export function collectPythonFindings(
  ...reports: readonly PipAuditReport[]
): readonly PythonFinding[] {
  const findings: PythonFinding[] = [];
  const seen = new Set<string>();
  for (const dependency of reports.flatMap((report) => report.dependencies ?? [])) {
    for (const vulnerability of dependency.vulns ?? []) {
      const key = `${dependency.name ?? ""}\0${dependency.version ?? ""}\0${vulnerability.id ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({
        id: vulnerability.id ?? "unknown",
        aliases: vulnerability.aliases ?? [],
        package: dependency.name ?? "unknown",
        version: dependency.version ?? "unknown",
        fixVersions: vulnerability.fix_versions ?? [],
      });
    }
  }
  return findings.toSorted(
    (left, right) => left.package.localeCompare(right.package) || left.id.localeCompare(right.id),
  );
}

function pythonIdentifiers(finding: PythonFinding): readonly string[] {
  return [finding.id, ...finding.aliases];
}

/**
 * Entries that fail before any advisory is judged: no reason, or a review date that is not a real
 * calendar date. An entry like that would otherwise pass forever or never.
 */
function findMalformedAcceptances(acceptances: ToolingAcceptances): readonly AuditProblem[] {
  const problems: AuditProblem[] = [];
  const entries = [
    ...acceptances.npm.map((entry) => ({ label: `npm advisory ${String(entry.advisory)}`, entry })),
    ...acceptances.python.map((entry) => ({ label: `Python advisory ${entry.id}`, entry })),
    ...acceptances.jvm.map((entry) => ({ label: `JVM advisory ${entry.advisory}`, entry })),
  ];
  for (const { label, entry } of entries) {
    const date = new Date(`${entry.reviewBy}T00:00:00Z`);
    const realDate =
      /^\d{4}-\d{2}-\d{2}$/.test(entry.reviewBy) &&
      !Number.isNaN(date.getTime()) &&
      date.toISOString().slice(0, 10) === entry.reviewBy;
    if (entry.reason.trim() === "" || !realDate) {
      problems.push({
        headline: `Acceptance of ${label} needs a reason and a reviewBy calendar date`,
        detail: [`Write both in ${toolingAcceptanceFileName}.`],
      });
    }
  }
  for (const entry of acceptances.jvm) {
    if (entry.advisory.trim() === "" || !/^[^:\s]+:[^:\s]+$/.test(entry.module)) {
      problems.push({
        headline: `Acceptance of JVM advisory "${entry.advisory}" needs an advisory and a group:name module`,
        detail: [`Write both in ${toolingAcceptanceFileName}.`],
      });
    }
  }
  return problems;
}

function productionClaim(label: string, ...instructions: string[]): AuditProblem {
  return {
    headline: `${toolingAcceptanceFileName} accepts ${label}, which the production gate reports`,
    detail: ["A tooling acceptance cannot let a production finding pass.", ...instructions],
  };
}

function npmPathKey(finding: AdvisoryFinding): string {
  return `${String(finding.advisory)}:${finding.dependencyPath}`;
}

function npmWorkspaceKey(advisory: number, name: string): string {
  return `${String(advisory)}:${name}`;
}

/**
 * Judge the npm development tree.
 *
 * The production list judges each advisory and path in `production`. The tooling list judges each
 * other pair in `all`. A workspace package can have both paths for the same advisory. Only a
 * development path can justify a tooling entry for that advisory in that workspace package.
 *
 * Without `--npm-production-report`, `production` comes from a second answer of the advisory
 * service, not from the answer that `pnpm npm:vuln` judged. Thus this scan judges each finding of
 * `production` against `productionAcceptances`, as `pnpm npm:vuln` does. It judges the production
 * paths only, because `pnpm npm:vuln` does not read a development path. It calls no entry of that
 * list stale, because the second answer can have fewer paths. `pnpm npm:vuln` does that, on its own
 * report.
 */
export function findNpmToolingProblems(
  all: readonly AdvisoryFinding[],
  production: readonly AdvisoryFinding[],
  acceptances: readonly Acceptance[],
  productionAcceptances: readonly Acceptance[],
  today: string,
): readonly AuditProblem[] {
  const productionPaths = new Set(production.map(npmPathKey));
  const toolingFindings = all.filter((finding) => !productionPaths.has(npmPathKey(finding)));
  const productionOnly = new Set(
    production.map((finding) => npmWorkspaceKey(finding.advisory, finding.workspacePackage)),
  );
  for (const finding of toolingFindings) {
    productionOnly.delete(npmWorkspaceKey(finding.advisory, finding.workspacePackage));
  }
  const problems: AuditProblem[] = [];
  const toolingAcceptances: Acceptance[] = [];
  for (const acceptance of acceptances) {
    const claimed = acceptance.workspacePackages.filter((name) =>
      productionOnly.has(npmWorkspaceKey(acceptance.advisory, name)),
    );
    if (claimed.length > 0) {
      problems.push(
        productionClaim(
          `npm advisory ${String(acceptance.advisory)}`,
          `Remove these production-only packages from workspacePackages: ${claimed.join(", ")}.`,
          "If no package remains, delete the entry.",
          `Fix the advisory or answer it in ${npmAcceptanceFileName}.`,
        ),
      );
    } else {
      toolingAcceptances.push(acceptance);
    }
  }
  problems.push(
    ...findProblems(toolingFindings, toolingAcceptances, today, toolingAcceptanceFileName),
  );
  const productionAdvisories = new Set(production.map((finding) => finding.advisory));
  const answering = productionAcceptances.filter((entry) =>
    productionAdvisories.has(entry.advisory),
  );
  problems.push(
    ...findProblems(production, answering, today, npmAcceptanceFileName, false).map((problem) => ({
      headline: problem.headline,
      detail: [
        ...problem.detail,
        "The list of pnpm npm:vuln judges this advisory, because the production report has it.",
      ],
    })),
  );
  return problems;
}

/**
 * Judge the Python development and build tooling.
 *
 * The production Python gate accepts nothing, so every advisory it reports already fails
 * `pnpm python:vuln`. This lane leaves those advisories to it and refuses an entry that names one.
 */
export function findPythonToolingProblems(
  all: readonly PythonFinding[],
  production: readonly PythonFinding[],
  acceptances: readonly PythonAcceptance[],
  today: string,
): readonly AuditProblem[] {
  const productionIds = new Set(production.flatMap(pythonIdentifiers));
  const problems: AuditProblem[] = [];
  const matched = new Set<PythonAcceptance>();
  const toolingAcceptances = acceptances.filter((acceptance) => {
    if (!productionIds.has(acceptance.id)) return true;
    problems.push(
      productionClaim(
        `Python advisory ${acceptance.id}`,
        "Delete the entry, and fix the advisory or answer it in the dependency itself.",
      ),
    );
    return false;
  });
  for (const finding of all) {
    const identifiers = pythonIdentifiers(finding);
    if (identifiers.some((id) => productionIds.has(id))) continue;
    const acceptance = toolingAcceptances.find(
      (entry) => entry.package === finding.package && identifiers.includes(entry.id),
    );
    if (acceptance) {
      matched.add(acceptance);
      continue;
    }
    problems.push({
      headline: `Advisory ${finding.id} in ${finding.package} is not accepted in ${toolingAcceptanceFileName}`,
      detail: [
        `${finding.package}@${finding.version} · ${[finding.id, ...finding.aliases].join(", ")}`,
        `fix:  ${finding.fixVersions.join(", ") || "no fixed version published"}`,
      ],
    });
  }
  for (const acceptance of toolingAcceptances) {
    if (acceptance.reviewBy < today) {
      problems.push({
        headline: `Acceptance of advisory ${acceptance.id} was due for review on ${acceptance.reviewBy}`,
        detail: [
          `${acceptance.package} · reason: ${acceptance.reason}`,
          `Take the fix, or restate the reason and move reviewBy forward in ${toolingAcceptanceFileName}.`,
        ],
      });
    } else if (!matched.has(acceptance)) {
      problems.push({
        headline: `Acceptance of advisory ${acceptance.id} matches nothing pip-audit reports`,
        detail: [
          `${acceptance.package}`,
          `Delete the entry from ${toolingAcceptanceFileName}; the advisory is gone from the tree.`,
        ],
      });
    }
  }
  return problems;
}

/** The advisory and module of a finding or an entry, as one key. */
function jvmPair(entry: { readonly advisory: string; readonly module: string }): string {
  return `${entry.advisory}\0${entry.module}`;
}

/**
 * Judge the JVM build tooling.
 *
 * `all` holds the findings for the components of the verification metadata, and `production` the
 * findings that `pnpm jvm:vuln` reports for the class paths of a caller. `productionAcceptances` is
 * the list of `pnpm jvm:vuln`.
 *
 * Each finding is judged by its advisory and module. The list of `pnpm jvm:vuln` judges a pair when
 * `production` has the pair, or when that list has an entry for the pair. An entry after its review
 * date still makes the pair a production pair, so the pair fails. The tooling list judges each
 * other pair. A tooling entry for a production pair fails.
 *
 * `production` comes from a second OSV answer, not from the answer that `pnpm jvm:vuln` judged.
 * Thus this scan judges each build finding of a production pair against `productionAcceptances`.
 * A finding that neither list accepts fails this scan, also when `pnpm jvm:vuln` passed on an older
 * answer. An entry of that list that answers no build finding is for `pnpm jvm:vuln` to judge, on
 * its own report.
 */
export function findJvmToolingProblems(
  all: readonly JvmFinding[],
  production: readonly JvmFinding[],
  acceptances: readonly JvmAcceptance[],
  productionAcceptances: readonly JvmAcceptance[],
  today: string,
): readonly AuditProblem[] {
  const productionPairs = new Set([...production, ...productionAcceptances].map(jvmPair));
  const problems: AuditProblem[] = [];
  const toolingAcceptances = acceptances.filter((acceptance) => {
    if (!productionPairs.has(jvmPair(acceptance))) return true;
    problems.push({
      headline: `${toolingAcceptanceFileName} accepts JVM advisory ${acceptance.advisory} in ${acceptance.module}, which the list of pnpm jvm:vuln judges`,
      detail: [
        "A tooling acceptance cannot let a finding of the production list pass.",
        `Delete the entry, and fix the advisory or answer it in ${jvmAcceptanceFileName}.`,
      ],
    });
    return false;
  });
  const toolingFindings = all.filter((finding) => !productionPairs.has(jvmPair(finding)));
  problems.push(
    ...findJvmProblems(toolingFindings, toolingAcceptances, today, toolingAcceptanceFileName),
  );
  const productionFindings = all.filter((finding) => productionPairs.has(jvmPair(finding)));
  const findingPairs = new Set(productionFindings.map(jvmPair));
  const answering = productionAcceptances.filter((entry) => findingPairs.has(jvmPair(entry)));
  problems.push(
    ...findJvmProblems(productionFindings, answering, today, jvmAcceptanceFileName).map(
      (problem) => ({
        headline: problem.headline,
        detail: [
          ...problem.detail,
          "The list of pnpm jvm:vuln judges this advisory and module, and it does not accept them.",
        ],
      }),
    ),
  );
  return problems;
}

/**
 * The six reports the lane compares, already flattened, and the lists of `pnpm npm:vuln` and
 * `pnpm jvm:vuln`.
 */
export interface ToolingScan {
  readonly npmAll: readonly AdvisoryFinding[];
  readonly npmProduction: readonly AdvisoryFinding[];
  /** The entries of `scripts/npm-advisory-acceptances.json`, which judge `npmProduction`. */
  readonly npmProductionAcceptances: readonly Acceptance[];
  readonly pythonAll: readonly PythonFinding[];
  readonly pythonProduction: readonly PythonFinding[];
  readonly jvmAll: readonly JvmFinding[];
  readonly jvmProduction: readonly JvmFinding[];
  /** The entries of `scripts/jvm-advisory-acceptances.json`, which judge `jvmProduction`. */
  readonly jvmProductionAcceptances: readonly JvmAcceptance[];
}

/** Every reason the tooling lane fails, given the scan and the acceptance list. */
export function findToolingProblems(
  scan: ToolingScan,
  acceptances: ToolingAcceptances,
  today: string,
): readonly AuditProblem[] {
  const malformed = findMalformedAcceptances(acceptances);
  if (malformed.length > 0) return malformed;
  return [
    ...findNpmToolingProblems(
      scan.npmAll,
      scan.npmProduction,
      acceptances.npm,
      scan.npmProductionAcceptances,
      today,
    ),
    ...findPythonToolingProblems(scan.pythonAll, scan.pythonProduction, acceptances.python, today),
    ...findJvmToolingProblems(
      scan.jvmAll,
      scan.jvmProduction,
      acceptances.jvm,
      scan.jvmProductionAcceptances,
      today,
    ),
  ];
}

/**
 * Scan the JVM build tooling: ask OSV about each component of the metadata files.
 *
 * `scanProduction` returns the findings of `pnpm jvm:vuln`. It builds the three artifacts with
 * Gradle, so the scan calls it only when there is a finding or an entry to judge. With neither,
 * the production findings cannot change the result.
 */
export async function scanJvmTooling(
  metadata: readonly MetadataFile[],
  acceptances: readonly JvmAcceptance[],
  scanProduction: () => Promise<readonly JvmFinding[]>,
): Promise<Pick<ToolingScan, "jvmAll" | "jvmProduction">> {
  const jvmAll = await findAdvisories(metadataModules(metadata));
  const jvmProduction =
    jvmAll.length === 0 && acceptances.length === 0 ? [] : await scanProduction();
  return { jvmAll, jvmProduction };
}

interface ProcessResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

async function capture(
  command: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
): Promise<ProcessResult> {
  return new Promise<ProcessResult>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: repositoryRoot,
      env: environment,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ stdout, stderr, exitCode }));
  });
}

/**
 * The pip-audit report, or a refusal when it describes a scan that never ran in full.
 *
 * pip-audit exits non-zero both on an advisory and on a service it could not reach. Only a completed
 * scan writes a `dependencies` list, so its absence is the signal, and the refusal names the service
 * rather than any acceptance entry. A dependency pip-audit could not look up carries a `skip_reason`
 * and no `vulns`, which would otherwise read as clean, so one skipped dependency refuses the report.
 */
export function requireReadablePipAuditReport(output: string, diagnostics: string): PipAuditReport {
  let report: PipAuditReport | undefined;
  try {
    report = JSON.parse(output) as PipAuditReport;
  } catch {
    report = undefined;
  }
  if (report && Array.isArray(report.dependencies)) {
    const skipped = report.dependencies.filter(
      (dependency) => dependency.skip_reason !== undefined,
    );
    if (skipped.length === 0) return report;
    const names = skipped
      .map((dependency) => `${dependency.name ?? "unknown"} (${dependency.skip_reason ?? ""})`)
      .join("; ");
    throw new Error(
      `pip-audit skipped dependencies it could not audit: ${names}. Nothing was decided about ` +
        `them, so the lane cannot pass.`,
    );
  }
  const reason = diagnostics.trim() || output.trim() || "no output";
  throw new Error(
    `pip-audit did not complete a scan: ${reason}. No decision was made about any dependency, ` +
      `and no acceptance in ${toolingAcceptanceFileName} is stale. Re-run when the service answers.`,
  );
}

/**
 * Export the uv lockfile to a requirements file and audit it with the pinned pip-audit.
 *
 * `--frozen` reads the committed lockfile without resolving. UV_LOCKED is dropped for the export
 * alone, for the reason `scripts/audit-python-dependencies.sh` gives.
 */
async function auditPython(
  directory: string,
  scope: "production" | "tooling",
  project = "python",
): Promise<PipAuditReport> {
  const requirements = path.join(directory, `${path.basename(project)}-${scope}.txt`);
  const environment = { ...process.env };
  delete environment.UV_LOCKED;
  const exported = await capture(
    "uv",
    [
      "export",
      "--project",
      project,
      "--frozen",
      "--all-extras",
      scope === "production" ? "--no-dev" : "--all-groups",
      "--no-emit-project",
      "--no-emit-package",
      "stablemates-workhorse",
      "--quiet",
      "--output-file",
      requirements,
    ],
    environment,
  );
  if (exported.exitCode !== 0) {
    throw new Error(
      `uv export for ${project} exited with ${String(exported.exitCode)}: ${exported.stderr.trim()}`,
    );
  }
  return runPipAudit(requirements);
}

async function runPipAudit(requirements: string): Promise<PipAuditReport> {
  const audited = await capture("uv", [
    "run",
    "--project",
    "python",
    "pip-audit",
    "--requirement",
    requirements,
    "--no-deps",
    "--disable-pip",
    "--format",
    "json",
    "--progress-spinner",
    "off",
  ]);
  return requireReadablePipAuditReport(audited.stdout, audited.stderr);
}

async function readToolingAcceptances(): Promise<ToolingAcceptances> {
  return JSON.parse(
    await readFile(path.join(repositoryRoot, toolingAcceptanceFileName), "utf8"),
  ) as ToolingAcceptances;
}

/** One scan of the lane: the tooling of one ecosystem. */
export type ToolingScanName = "npm" | "python" | "jvm";

const toolingScanNames: readonly ToolingScanName[] = ["npm", "python", "jvm"];

/**
 * The scans that `--scan` selects, or all three when it is not given.
 *
 * A release build judges only the tooling that it runs. The npm release build installs no Python
 * toolchain, and the PyPI release build runs no Gradle. The JVM scan needs Gradle and Java, so the
 * CI `static` task selects it only in the `jvm` lane. Each job gives all its scans to one run, so
 * a finding of one scan does not stop the others.
 */
export function selectedScans(values: readonly string[] | undefined): ReadonlySet<ToolingScanName> {
  if (values === undefined || values.length === 0) return new Set(toolingScanNames);
  const unknown = values.filter((value) => !toolingScanNames.includes(value as ToolingScanName));
  if (unknown.length > 0) {
    throw new Error(`--scan takes ${toolingScanNames.join(", ")}, received ${unknown.join(", ")}`);
  }
  return new Set(values as ToolingScanName[]);
}

const scanDescriptions: Record<ToolingScanName, string> = {
  npm: "pnpm audit over the development tree",
  python: "pip-audit over the development and build tooling",
  jvm: "OSV over the Gradle verification metadata",
};

/** One function per scan, each returning its part of the reports. */
export type ToolingScanners = Record<ToolingScanName, () => Promise<Partial<ToolingScan>>>;

/** What the selected scans read, and the error of each scan that did not finish. */
export interface ToolingScanRun {
  readonly scan: ToolingScan;
  readonly completed: ReadonlySet<ToolingScanName>;
  readonly failures: readonly string[];
}

/**
 * Run each selected scan, also after another scan fails.
 *
 * A scan that fails gives no reports, and the lane judges no entry of its section. Thus one run
 * shows each scan that could not finish and each finding of the scans that did.
 */
export async function runToolingScans(
  selected: ReadonlySet<ToolingScanName>,
  scanners: ToolingScanners,
): Promise<ToolingScanRun> {
  const scan: { -readonly [K in keyof ToolingScan]: ToolingScan[K] } = {
    npmAll: [],
    npmProduction: [],
    npmProductionAcceptances: [],
    pythonAll: [],
    pythonProduction: [],
    jvmAll: [],
    jvmProduction: [],
    jvmProductionAcceptances: [],
  };
  const completed = new Set<ToolingScanName>();
  const failures: string[] = [];
  for (const name of toolingScanNames) {
    if (!selected.has(name)) continue;
    try {
      Object.assign(scan, await scanners[name]());
      completed.add(name);
    } catch (error) {
      failures.push(
        `The ${name} scan did not finish: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return { scan, completed, failures };
}

/**
 * The failure message of the lane, or `undefined` when it passes.
 *
 * Only the entries of the scans that finished are judged, so a scan that could not finish does not
 * make its entries read as stale.
 */
export function judgeToolingScans(
  run: ToolingScanRun,
  acceptances: ToolingAcceptances,
  today: string,
): string | undefined {
  const judged: ToolingAcceptances = {
    npm: run.completed.has("npm") ? acceptances.npm : [],
    python: run.completed.has("python") ? acceptances.python : [],
    jvm: run.completed.has("jvm") ? acceptances.jvm : [],
  };
  const problems = findToolingProblems(run.scan, judged, today);
  const messages = [
    ...run.failures,
    ...(problems.length > 0 ? [describeProblems(problems, heading)] : []),
  ];
  return messages.length > 0 ? messages.join("\n\n") : undefined;
}

function toolingScanners(
  directory: string,
  jvm: readonly JvmAcceptance[],
  npmProductionReport: string | undefined,
): ToolingScanners {
  return {
    npm: async () => ({
      // A list that `pnpm npm:vuln` cannot judge stops the scan, so no advisory is left out.
      npmProductionAcceptances: parseNpmAcceptances(
        await readFile(path.join(repositoryRoot, npmAcceptanceFileName), "utf8"),
      ),
      npmAll: [
        ...collectFindings(await readAuditReport(repositoryRoot, "all", toolingAcceptanceFileName)),
        ...collectFindings(
          await readAuditReport(
            path.join(repositoryRoot, "typescript/frameworks"),
            "all",
            toolingAcceptanceFileName,
          ),
        ),
      ],
      npmProduction: collectFindings(
        npmProductionReport === undefined
          ? await readAuditReport(repositoryRoot, "prod", toolingAcceptanceFileName)
          : await readJudgedReport(npmProductionReport),
      ),
    }),
    // The build backend runs in an isolated environment, so it may pin a distribution the
    // development export also pins at another version. One pip-audit run refuses that.
    python: async () => {
      const reports = [
        await auditPython(directory, "tooling"),
        await runPipAudit(buildConstraints),
      ];
      for (const project of pythonFrameworkProjects) {
        reports.push(await auditPython(directory, "tooling", project));
      }
      return {
        pythonAll: collectPythonFindings(...reports),
        pythonProduction: collectPythonFindings(await auditPython(directory, "production")),
      };
    },
    jvm: async () => {
      const metadata = await Promise.all(
        jvmMetadataFiles.map(async (file) => ({
          file,
          contents: await readFile(path.join(repositoryRoot, file), "utf8"),
        })),
      );
      // A list that `pnpm jvm:vuln` cannot judge stops the scan, so no advisory is left out.
      const jvmProductionAcceptances = parseJvmAcceptances(
        await readFile(path.join(repositoryRoot, jvmAcceptanceFileName), "utf8"),
      );
      return {
        ...(await scanJvmTooling(
          metadata,
          jvm,
          async () => (await scanCallerClassPaths()).findings,
        )),
        jvmProductionAcceptances,
      };
    },
  };
}

export async function auditToolingDependencies(
  selected: ReadonlySet<ToolingScanName>,
  npmProductionReport?: string,
): Promise<void> {
  if (npmProductionReport !== undefined && !selected.has("npm")) {
    throw new Error("--npm-production-report needs the npm scan");
  }
  const acceptances = await readToolingAcceptances();
  // A scan that does not run judges no entry, so its entries cannot read as stale.
  const judged: ToolingAcceptances = {
    npm: selected.has("npm") ? acceptances.npm : [],
    python: selected.has("python") ? acceptances.python : [],
    jvm: selected.has("jvm") ? acceptances.jvm : [],
  };
  // A malformed entry fails before the scans, so the run reads no tree for a list it cannot judge.
  const malformed = findMalformedAcceptances(judged);
  if (malformed.length > 0) throw new Error(describeProblems(malformed, heading));
  const directory = await mkdtemp(path.join(tmpdir(), "workhorse-tooling-audit-"));
  let run: ToolingScanRun;
  try {
    run = await runToolingScans(
      selected,
      toolingScanners(directory, judged.jvm, npmProductionReport),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  const failure = judgeToolingScans(run, judged, new Date().toISOString().slice(0, 10));
  if (failure !== undefined) throw new Error(failure);
  const described = toolingScanNames
    .filter((name) => selected.has(name))
    .map((name) => scanDescriptions[name]);
  process.stdout.write(
    `${described.join(", ")}: no advisory outside the production gates that is not accepted.\n`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  try {
    const { values } = parseArgs({
      options: {
        scan: { type: "string", multiple: true },
        // The report that `pnpm npm:vuln --report-file` wrote in the same job.
        "npm-production-report": { type: "string" },
      },
    });
    await auditToolingDependencies(selectedScans(values.scan), values["npm-production-report"]);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
