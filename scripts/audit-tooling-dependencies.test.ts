import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Acceptance as JvmAcceptance,
  type AdvisoryFinding as JvmFinding,
  acceptanceFileName as jvmAcceptanceFileName,
  canary,
  distinctModules,
  findAdvisories,
  findProblems as findJvmProblems,
} from "./audit-jvm-dependencies.js";
import {
  type Acceptance,
  type AuditReport,
  acceptanceFileName as npmAcceptanceFileName,
  collectFindings,
} from "./audit-npm-dependencies.js";
import {
  type MetadataFile,
  type PipAuditReport,
  type PythonAcceptance,
  type ToolingAcceptances,
  type ToolingScan,
  collectPythonFindings,
  findJvmToolingProblems,
  findToolingProblems,
  judgeToolingScans,
  jvmMetadataFiles,
  metadataModules,
  parseVerificationMetadata,
  requireReadablePipAuditReport,
  runToolingScans,
  scanJvmTooling,
  selectedScans,
  toolingAcceptanceFileName,
} from "./audit-tooling-dependencies.js";
import { pythonFrameworkProjects } from "./python-frameworks.js";

const repositoryRoot = path.resolve(import.meta.dirname, "..");

const today = "2026-09-30";

// An advisory that reaches the workspace only through a development dependency of the root.
const devOnlyReport: AuditReport = {
  advisories: {
    "1200001": {
      id: 1200001,
      severity: "high",
      module_name: "esbuild",
      title: "esbuild: development server answers any origin",
      url: "https://github.com/advisories/GHSA-test-only-0001",
      github_advisory_id: "GHSA-test-only-0001",
      patched_versions: ">=0.99.0",
      findings: [{ version: "0.25.0", paths: [".>vite>esbuild"] }],
    },
  },
};

// An advisory that the production gate reports, through a published package.
const productionReport: AuditReport = {
  advisories: {
    "1200002": {
      id: 1200002,
      severity: "moderate",
      module_name: "pg-protocol",
      title: "pg-protocol: oversized message",
      url: "https://github.com/advisories/GHSA-test-prod-0002",
      github_advisory_id: "GHSA-test-prod-0002",
      patched_versions: ">=9.9.9",
      findings: [{ version: "1.0.0", paths: ["typescript__core>pg>pg-protocol"] }],
    },
  },
};

const devAcceptance: Acceptance = {
  advisory: 1200001,
  githubAdvisoryId: "GHSA-test-only-0001",
  module: "esbuild",
  workspacePackages: ["."],
  reason: "The development server never runs in CI or in a release job.",
  reviewBy: "2026-12-31",
};

const productionAcceptance: Acceptance = {
  advisory: 1200002,
  githubAdvisoryId: "GHSA-test-prod-0002",
  module: "pg-protocol",
  workspacePackages: ["typescript__core"],
  reason: "Trying to answer a production finding from the tooling list.",
  reviewBy: "2026-12-31",
};

// The entry of `scripts/npm-advisory-acceptances.json` that answers the production finding above.
const productionListAcceptance: Acceptance = {
  ...productionAcceptance,
  reason:
    "The protocol parser never reads a message from a source that the application does not trust.",
};

const pythonTooling: PipAuditReport = {
  dependencies: [
    { name: "hatchling", version: "1.27.0", vulns: [] },
    {
      name: "mypy",
      version: "1.0.0",
      vulns: [{ id: "PYSEC-TEST-1", aliases: ["CVE-TEST-1"], fix_versions: ["1.1.0"] }],
    },
    {
      name: "psycopg",
      version: "3.0.0",
      vulns: [{ id: "GHSA-test-py-prod", aliases: ["CVE-TEST-2"], fix_versions: ["3.3.0"] }],
    },
  ],
};

const pythonProduction: PipAuditReport = {
  dependencies: [
    {
      name: "psycopg",
      version: "3.0.0",
      vulns: [{ id: "GHSA-test-py-prod", aliases: ["CVE-TEST-2"], fix_versions: ["3.3.0"] }],
    },
  ],
};

const mypyAcceptance: PythonAcceptance = {
  id: "PYSEC-TEST-1",
  package: "mypy",
  reason: "Type checking reads only repository sources.",
  reviewBy: "2026-12-31",
};

const empty: ToolingAcceptances = { npm: [], python: [], jvm: [] };

function scan(overrides: Partial<ToolingScan> = {}): ToolingScan {
  return {
    npmAll: [],
    npmProduction: [],
    npmProductionAcceptances: [],
    pythonAll: [],
    pythonProduction: [],
    jvmAll: [],
    jvmProduction: [],
    jvmProductionAcceptances: [],
    ...overrides,
  };
}

function headlines(acceptances: ToolingAcceptances, input: ToolingScan): readonly string[] {
  return findToolingProblems(input, acceptances, today).map((problem) => problem.headline);
}

describe("the npm scan of the tooling lane", () => {
  it("fails on an advisory present only in a development dependency", () => {
    const input = scan({ npmAll: collectFindings(devOnlyReport) });
    expect(headlines(empty, input)).toEqual([
      `Advisory 1200001 in esbuild is not accepted in ${toolingAcceptanceFileName}`,
    ]);
  });

  it("lets an accepted development advisory pass", () => {
    const input = scan({ npmAll: collectFindings(devOnlyReport) });
    expect(headlines({ npm: [devAcceptance], python: [], jvm: [] }, input)).toEqual([]);
  });

  it("leaves an advisory the production gate reports to the list of that gate", () => {
    const production = collectFindings(productionReport);
    const input = scan({
      npmAll: production,
      npmProduction: production,
      npmProductionAcceptances: [productionListAcceptance],
    });
    expect(headlines(empty, input)).toEqual([]);
  });

  // SM-2114: `pnpm npm:vuln` and this scan each ask the advisory service. If an advisory is
  // published after `pnpm npm:vuln` passed, only the production report of this scan has it. That
  // report must not move the advisory out of every gate.
  it("fails on a production advisory that the list of pnpm npm:vuln does not accept", () => {
    const production = collectFindings(productionReport);
    const problems = findToolingProblems(
      scan({ npmAll: production, npmProduction: production }),
      empty,
      today,
    );
    expect(problems.map((problem) => problem.headline)).toEqual([
      `Advisory 1200002 in pg-protocol is not accepted in ${npmAcceptanceFileName}`,
    ]);
    expect(problems[0]?.detail).toContain(
      "The list of pnpm npm:vuln judges this advisory, because the production report has it.",
    );
  });

  it.each([".", "typescript__core"])(
    "requires a tooling acceptance for a development path through %s even when production accepts the advisory",
    (workspacePackage) => {
      const production = collectFindings(productionReport);
      const developmentPath = {
        ...production[0]!,
        dependencyPath: `${workspacePackage}>vite>pg-protocol`,
        workspacePackage,
      };
      const input = scan({
        npmAll: [...production, developmentPath],
        npmProduction: production,
        npmProductionAcceptances: [productionListAcceptance],
      });
      const problems = findToolingProblems(input, empty, today);
      expect(problems).toHaveLength(1);
      expect(problems[0]?.headline).toBe(
        `Advisory 1200002 in pg-protocol is not accepted in ${toolingAcceptanceFileName}`,
      );
      expect(problems[0]?.detail).toContain(`path: ${developmentPath.dependencyPath}`);

      const tooling = { ...productionAcceptance, workspacePackages: [workspacePackage] };
      expect(headlines({ ...empty, npm: [tooling] }, input)).toEqual([]);
      expect(
        headlines({ ...empty, npm: [tooling] }, { ...input, npmProductionAcceptances: [] }),
      ).toEqual([`Advisory 1200002 in pg-protocol is not accepted in ${npmAcceptanceFileName}`]);
    },
  );

  it("does not exclude another advisory on the same path", () => {
    const production = collectFindings(productionReport);
    const input = scan({
      npmAll: [...production, { ...production[0]!, advisory: 1200003 }],
      npmProduction: production,
      npmProductionAcceptances: [productionListAcceptance],
    });
    expect(headlines(empty, input)).toEqual([
      `Advisory 1200003 in pg-protocol is not accepted in ${toolingAcceptanceFileName}`,
    ]);
  });

  it("fails on an overdue entry of the production list, and leaves its other entries to that gate", () => {
    const production = collectFindings(productionReport);
    const overdue = { ...productionListAcceptance, reviewBy: "2026-09-01" };
    expect(
      headlines(
        empty,
        scan({
          npmAll: production,
          npmProduction: production,
          npmProductionAcceptances: [overdue],
        }),
      ),
    ).toEqual(["Acceptance of advisory 1200002 was due for review on 2026-09-01"]);
    // An entry that answers no finding of this report is stale only for `pnpm npm:vuln`.
    expect(headlines(empty, scan({ npmProductionAcceptances: [overdue] }))).toEqual([]);
  });

  // `pnpm npm:vuln` saw the advisory in `typescript__core` and in `site`, and accepted both. The
  // second answer has only `typescript__core`. The entry for `site` is not stale for this scan.
  it("does not call an entry of the production list stale when its own report has fewer paths", () => {
    const production = collectFindings(productionReport);
    const site: Acceptance = { ...productionListAcceptance, workspacePackages: ["site"] };
    const input = scan({
      npmAll: production,
      npmProduction: production,
      npmProductionAcceptances: [productionListAcceptance, site],
    });
    expect(headlines(empty, input)).toEqual([]);
    // A production path that no entry names still fails.
    expect(headlines(empty, { ...input, npmProductionAcceptances: [site] })).toEqual([
      `Advisory 1200002 now reaches typescript__core, which ${npmAcceptanceFileName} does not accept`,
    ]);
  });

  it("refuses a tooling acceptance for a workspace with only a production path", () => {
    const production = collectFindings(productionReport);
    const input = scan({
      npmAll: production,
      npmProduction: production,
      npmProductionAcceptances: [productionListAcceptance],
    });
    expect(headlines({ npm: [productionAcceptance], python: [], jvm: [] }, input)).toEqual([
      `${toolingAcceptanceFileName} accepts npm advisory 1200002, which the production gate reports`,
    ]);
    const development = {
      ...production[0]!,
      dependencyPath: ".>vite>pg-protocol",
      workspacePackage: ".",
    };
    const mixed = { ...productionAcceptance, workspacePackages: [".", "typescript__core"] };
    const problems = findToolingProblems(
      { ...input, npmAll: [...production, development] },
      { ...empty, npm: [mixed] },
      today,
    );
    expect(problems[0]?.detail).toContain(
      "Remove these production-only packages from workspacePackages: typescript__core.",
    );
    const stale = { ...productionAcceptance, workspacePackages: ["site"] };
    expect(headlines({ ...empty, npm: [stale] }, input)).toEqual([
      "Acceptance of advisory 1200002 matches nothing pnpm audit reports",
    ]);
  });

  it("fails on an overdue or unmatched entry", () => {
    const overdue = { ...devAcceptance, reviewBy: "2026-09-01" };
    expect(
      headlines(
        { npm: [overdue], python: [], jvm: [] },
        scan({ npmAll: collectFindings(devOnlyReport) }),
      ),
    ).toEqual(["Acceptance of advisory 1200001 was due for review on 2026-09-01"]);
    expect(headlines({ npm: [devAcceptance], python: [], jvm: [] }, scan())).toEqual([
      "Acceptance of advisory 1200001 matches nothing pnpm audit reports",
    ]);
  });
});

describe("the Python scan of the tooling lane", () => {
  it("audits every isolated framework without installing it in the SDK environment", async () => {
    const projects = await readdir(path.join(repositoryRoot, "python/frameworks"), {
      withFileTypes: true,
    });
    expect(
      projects
        .filter((entry) => entry.isDirectory())
        .map((entry) => `python/frameworks/${entry.name}`)
        .toSorted(),
    ).toEqual(pythonFrameworkProjects);
    const packages = async (project: string) => {
      const lock = parseToml(await readFile(path.join(repositoryRoot, project, "uv.lock"), "utf8"));
      return (lock.package as { name: string }[]).map(({ name }) => name);
    };
    const sdk = await packages("python");
    for (const project of pythonFrameworkProjects) {
      const framework = path.basename(project);
      const name = framework === "pydanticai" ? "pydantic-ai-slim" : framework;
      expect(await packages(project)).toContain(name);
      expect(sdk).not.toContain(name);
    }
    expect(sdk).not.toContain("orjson");
  });

  const all = collectPythonFindings(pythonTooling);
  const production = collectPythonFindings(pythonProduction);

  it("fails on an advisory present only in the development or build tooling", () => {
    expect(headlines(empty, scan({ pythonAll: all, pythonProduction: production }))).toEqual([
      `Advisory PYSEC-TEST-1 in mypy is not accepted in ${toolingAcceptanceFileName}`,
    ]);
  });

  it("lets an accepted tooling advisory pass, matched by id or alias", () => {
    const input = scan({ pythonAll: all, pythonProduction: production });
    expect(headlines({ npm: [], python: [mypyAcceptance], jvm: [] }, input)).toEqual([]);
    const byAlias = { ...mypyAcceptance, id: "CVE-TEST-1" };
    expect(headlines({ npm: [], python: [byAlias], jvm: [] }, input)).toEqual([]);
  });

  it("refuses an entry that names a production advisory by any of its identifiers", () => {
    const claim: PythonAcceptance = { ...mypyAcceptance, id: "CVE-TEST-2", package: "psycopg" };
    const input = scan({ pythonAll: all, pythonProduction: production });
    expect(headlines({ npm: [], python: [mypyAcceptance, claim], jvm: [] }, input)).toEqual([
      `${toolingAcceptanceFileName} accepts Python advisory CVE-TEST-2, which the production gate reports`,
    ]);
  });

  it("fails on an overdue or unmatched entry", () => {
    const overdue = { ...mypyAcceptance, reviewBy: "2026-09-01" };
    expect(headlines({ npm: [], python: [overdue], jvm: [] }, scan({ pythonAll: all }))).toEqual([
      "Advisory GHSA-test-py-prod in psycopg is not accepted in scripts/tooling-advisory-acceptances.json",
      "Acceptance of advisory PYSEC-TEST-1 was due for review on 2026-09-01",
    ]);
    expect(headlines({ npm: [], python: [mypyAcceptance], jvm: [] }, scan())).toEqual([
      "Acceptance of advisory PYSEC-TEST-1 matches nothing pip-audit reports",
    ]);
  });
});

describe("collectPythonFindings across the development export and the build backend", () => {
  it("keeps both versions of a distribution the two environments pin differently", () => {
    const development: PipAuditReport = {
      dependencies: [
        { name: "packaging", version: "24.0", vulns: [{ id: "PYSEC-TEST-OLD" }] },
        { name: "mypy", version: "1.0.0", vulns: [{ id: "PYSEC-TEST-1" }] },
      ],
    };
    const backend: PipAuditReport = {
      dependencies: [
        { name: "packaging", version: "26.3", vulns: [{ id: "PYSEC-TEST-NEW" }] },
        { name: "mypy", version: "1.0.0", vulns: [{ id: "PYSEC-TEST-1" }] },
      ],
    };
    const findings = collectPythonFindings(development, backend);
    expect(
      findings.map((finding) => `${finding.package}@${finding.version} ${finding.id}`),
    ).toEqual([
      "mypy@1.0.0 PYSEC-TEST-1",
      "packaging@26.3 PYSEC-TEST-NEW",
      "packaging@24.0 PYSEC-TEST-OLD",
    ]);
  });
});

describe("tooling acceptance entries", () => {
  it.each([
    ["no reason", { reason: " " }],
    ["a date that is not on the calendar", { reviewBy: "2026-02-30" }],
    ["a date in another format", { reviewBy: "31/12/2026" }],
  ])("fail with %s", (_label, change) => {
    const entry = { ...mypyAcceptance, ...change };
    expect(headlines({ npm: [], python: [entry], jvm: [] }, scan())).toEqual([
      "Acceptance of Python advisory PYSEC-TEST-1 needs a reason and a reviewBy calendar date",
    ]);
  });
});

describe("requireReadablePipAuditReport", () => {
  it("returns a completed scan even when pip-audit exits non-zero", () => {
    const output = JSON.stringify(pythonTooling);
    expect(requireReadablePipAuditReport(output, "Found 2 known vulnerabilities")).toEqual(
      pythonTooling,
    );
  });

  it("refuses a dependency pip-audit skipped instead of reading it as clean", () => {
    const output = JSON.stringify({
      dependencies: [
        { name: "mypy", version: "1.0.0", vulns: [] },
        { name: "hatchling", skip_reason: "Dependency not found on PyPI and could not be audited" },
      ],
    });
    expect(() => requireReadablePipAuditReport(output, "")).toThrow(
      "pip-audit skipped dependencies it could not audit: hatchling (Dependency not found on PyPI and could not be audited).",
    );
  });

  it("refuses output that describes no scan", () => {
    expect(() => requireReadablePipAuditReport("", "ConnectionError: pypi.org")).toThrow(
      `pip-audit did not complete a scan: ConnectionError: pypi.org. No decision was made about any dependency, and no acceptance in ${toolingAcceptanceFileName} is stale.`,
    );
  });
});

// A verification metadata file in the shape that Gradle writes, with one plugin library at `version`.
function buildMetadata(bouncyCastle: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<verification-metadata xmlns="https://schema.gradle.org/dependency-verification">
   <configuration>
      <verify-metadata>true</verify-metadata>
      <trusted-artifacts>
         <trust group="run.workhorse"/>
      </trusted-artifacts>
   </configuration>
   <components>
      <component group="org.bouncycastle" name="bcprov-jdk18on" version="${bouncyCastle}">
         <artifact name="bcprov-jdk18on-${bouncyCastle}.jar">
            <sha256 value="00" origin="Generated by Gradle"/>
         </artifact>
      </component>
      <component group="org.jspecify" name="jspecify" version="1.0.1">
         <artifact name="jspecify-1.0.1.jar">
            <sha256 value="00" origin="Generated by Gradle"/>
         </artifact>
      </component>
   </components>
</verification-metadata>
`;
}

const buildFile = "jvm/gradle/verification-metadata.xml";

// A verification metadata file whose <components> element holds only `components`.
function metadataWith(components: string): string {
  return `<verification-metadata xmlns="https://schema.gradle.org/dependency-verification"><components>${components}</components></verification-metadata>`;
}

// Trimmed from `GET https://api.osv.dev/v1/vulns/<id>` for the two advisories that OSV reports for
// bcprov-jdk18on 1.84, the version that the Kotlin plugin asks for (SM-2096).
const bouncyCastleRecords: Record<string, unknown> = {
  "GHSA-9pwp-9qqc-pr26": {
    id: "GHSA-9pwp-9qqc-pr26",
    summary: "Bouncy Castle: Name Constraints bypass via trailing dot in rfc822Name and URI",
    affected: [
      {
        package: { ecosystem: "Maven", name: "org.bouncycastle:bcprov-jdk18on" },
        ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "1.85" }] }],
      },
    ],
  },
  "GHSA-qp49-qgx5-5m26": {
    id: "GHSA-qp49-qgx5-5m26",
    summary: "Bouncy Castle: Lazy ASN.1 sequence forcing resets nesting-depth guard",
    affected: [
      {
        package: { ecosystem: "Maven", name: "org.bouncycastle:bcprov-jdk18on" },
        ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "1.85" }] }],
      },
    ],
  },
};

interface OsvQuery {
  readonly package: { readonly name: string };
  readonly version: string;
}

/**
 * A stand-in for the OSV API, so the tests make no network request. It reports the two Bouncy
 * Castle advisories for bcprov-jdk18on 1.84, the canary advisory for the canary, and nothing else.
 * `published` returns false while OSV has not yet published the Bouncy Castle advisories.
 */
function stubOsv(
  options: { readonly canary?: boolean; readonly published?: () => boolean } = {},
): string[] {
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: { body?: string }) => {
    const pathname = new URL(url).pathname;
    requests.push(pathname);
    if (pathname === "/v1/querybatch") {
      const { queries } = JSON.parse(init?.body ?? "{}") as { queries: readonly OsvQuery[] };
      const results = queries.map(({ package: { name }, version }) => {
        const published = options.published?.() ?? true;
        if (published && name === "org.bouncycastle:bcprov-jdk18on" && version === "1.84") {
          return { vulns: Object.keys(bouncyCastleRecords).map((id) => ({ id })) };
        }
        const canaryName = `${canary.module.group}:${canary.module.name}`;
        if (options.canary !== false && name === canaryName && version === canary.module.version) {
          return { vulns: [{ id: canary.advisory }] };
        }
        return {};
      });
      return Response.json({ results });
    }
    const record = bouncyCastleRecords[decodeURIComponent(pathname.replace("/v1/vulns/", ""))];
    return record ? Response.json(record) : new Response("not found", { status: 404 });
  });
  return requests;
}

const bouncyCastleAcceptance: JvmAcceptance = {
  advisory: "GHSA-9pwp-9qqc-pr26",
  module: "org.bouncycastle:bcprov-jdk18on",
  reason: "Fixture for the test; the build checks no certificate name constraint.",
  reviewBy: "2026-12-31",
};

// The production entries that accept both Bouncy Castle advisories in `pnpm jvm:vuln`.
const productionBouncyCastleAcceptances: readonly JvmAcceptance[] = Object.keys(
  bouncyCastleRecords,
).map((advisory) => ({
  advisory,
  module: "org.bouncycastle:bcprov-jdk18on",
  reason: "Fixture for the test; the production list accepts the advisory.",
  reviewBy: "2026-12-31",
}));

// A build finding of GHSA-9pwp-9qqc-pr26 in `module`.
function buildFinding(module: string): JvmFinding {
  return {
    advisory: "GHSA-9pwp-9qqc-pr26",
    module,
    version: "1.84",
    reachedBy: [buildFile],
    title: "",
    url: "",
    fixedVersions: [],
  };
}

async function judgeJvm(
  metadata: readonly MetadataFile[],
  acceptances: readonly JvmAcceptance[],
  production: readonly JvmFinding[] = [],
  productionAcceptances: readonly JvmAcceptance[] = [],
): Promise<{ readonly headlines: readonly string[]; readonly productionScans: number }> {
  let productionScans = 0;
  const jvm = await scanJvmTooling(metadata, acceptances, async () => {
    productionScans += 1;
    return production;
  });
  const lists: ToolingAcceptances = { npm: [], python: [], jvm: acceptances };
  const input = scan({ ...jvm, jvmProductionAcceptances: productionAcceptances });
  return { headlines: headlines(lists, input), productionScans };
}

describe("the JVM scan of the tooling lane", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fails on Bouncy Castle 1.84 in the build, and passes on the 1.86 floor", async () => {
    stubOsv();
    const vulnerable = await judgeJvm([{ file: buildFile, contents: buildMetadata("1.84") }], []);
    expect(vulnerable.headlines).toEqual([
      `Advisory GHSA-9pwp-9qqc-pr26 in org.bouncycastle:bcprov-jdk18on is not accepted in ${toolingAcceptanceFileName}`,
      `Advisory GHSA-qp49-qgx5-5m26 in org.bouncycastle:bcprov-jdk18on is not accepted in ${toolingAcceptanceFileName}`,
    ]);
    const floor = await judgeJvm([{ file: buildFile, contents: buildMetadata("1.86") }], []);
    expect(floor.headlines).toEqual([]);
    // With no finding and no entry, the run does not build the artifacts for `pnpm jvm:vuln`.
    expect(floor.productionScans).toBe(0);
  });

  it("names the metadata file and the fixed version in the failure", async () => {
    stubOsv();
    const jvm = await scanJvmTooling(
      [{ file: buildFile, contents: buildMetadata("1.84") }],
      [],
      async () => [],
    );
    const [problem] = findToolingProblems(scan(jvm), { npm: [], python: [], jvm: [] }, today);
    expect(problem?.detail).toEqual([
      `org.bouncycastle:bcprov-jdk18on:1.84 on ${buildFile} · Bouncy Castle: Name Constraints bypass via trailing dot in rfc822Name and URI`,
      "fix:  upgrade to 1.85",
      "see:  https://osv.dev/vulnerability/GHSA-9pwp-9qqc-pr26",
    ]);
  });

  it("lets an accepted build advisory pass, and fails on the one that no entry covers", async () => {
    stubOsv();
    const { headlines: result } = await judgeJvm(
      [{ file: buildFile, contents: buildMetadata("1.84") }],
      [bouncyCastleAcceptance],
    );
    expect(result).toEqual([
      `Advisory GHSA-qp49-qgx5-5m26 in org.bouncycastle:bcprov-jdk18on is not accepted in ${toolingAcceptanceFileName}`,
    ]);
  });

  it("leaves an advisory and module that `pnpm jvm:vuln` reports and accepts to that gate", async () => {
    stubOsv();
    // The caller class path reaches the advisory at another version. One advisory has one gate.
    const production: JvmFinding[] = Object.keys(bouncyCastleRecords).map((advisory) => ({
      advisory,
      module: "org.bouncycastle:bcprov-jdk18on",
      version: "1.83",
      reachedBy: ["workhorse[]"],
      title: "",
      url: "",
      fixedVersions: [],
    }));
    const metadata = [{ file: buildFile, contents: buildMetadata("1.84") }];
    const accepted = productionBouncyCastleAcceptances;
    const left = await judgeJvm(metadata, [], production, accepted);
    expect(left).toEqual({ headlines: [], productionScans: 1 });
    const claimed = await judgeJvm(metadata, [bouncyCastleAcceptance], production, accepted);
    expect(claimed.headlines).toEqual([
      `${toolingAcceptanceFileName} accepts JVM advisory GHSA-9pwp-9qqc-pr26 in org.bouncycastle:bcprov-jdk18on, which the list of pnpm jvm:vuln judges`,
    ]);
    // A production entry that is due for review does not let the advisory pass this scan.
    const [first, second] = accepted;
    const overdue = await judgeJvm(metadata, [], production, [
      { ...first!, reviewBy: "2026-09-01" },
      second!,
    ]);
    expect(overdue.headlines).toEqual([
      "Acceptance of advisory GHSA-9pwp-9qqc-pr26 was due for review on 2026-09-01",
    ]);
  });

  // The release runs `pnpm jvm:vuln`, then this scan, and each asks OSV. OSV can publish an
  // advisory between the two answers. This scan then reads it in the build and on the caller class
  // paths, but `pnpm jvm:vuln` never judged it. Leaving it out would let it pass both gates.
  it("fails on an advisory that it leaves out and that `pnpm jvm:vuln` does not accept", async () => {
    let published = false;
    stubOsv({ published: () => published });
    const callerModules = distinctModules([
      {
        artifact: "workhorse-spring-boot-starter",
        features: [],
        modules: [{ group: "org.bouncycastle", name: "bcprov-jdk18on", version: "1.84" }],
      },
    ]);
    // `pnpm jvm:vuln` asks OSV first, and passes.
    expect(findJvmProblems(await findAdvisories(callerModules), [], today)).toEqual([]);

    published = true;
    const metadata = [{ file: buildFile, contents: buildMetadata("1.84") }];
    const jvm = await scanJvmTooling(metadata, [], async () => findAdvisories(callerModules));
    expect(new Set(jvm.jvmProduction.map((finding) => finding.advisory))).toEqual(
      new Set(Object.keys(bouncyCastleRecords)),
    );
    expect(headlines(empty, scan(jvm))).toEqual(
      Object.keys(bouncyCastleRecords).map(
        (advisory) =>
          `Advisory ${advisory} in org.bouncycastle:bcprov-jdk18on is not accepted in ${jvmAcceptanceFileName}`,
      ),
    );
    const [problem] = findToolingProblems(scan(jvm), empty, today);
    expect(problem?.detail.at(-1)).toContain("The list of pnpm jvm:vuln judges this advisory");
    // When the list of `pnpm jvm:vuln` accepts both advisories, the JVM scan passes them.
    const accepted = scan({ ...jvm, jvmProductionAcceptances: productionBouncyCastleAcceptances });
    expect(headlines(empty, accepted)).toEqual([]);
  });

  // The reverse order: OSV removes an advisory between the two answers. `pnpm jvm:vuln` reported
  // it and its list accepted it, but the caller report of this scan does not have it. The entry of
  // that list still answers it, so a tooling entry is not necessary, and is a duplicate.
  it("leaves an advisory and module that the list of `pnpm jvm:vuln` accepts to that list, also when its own caller report does not have them", async () => {
    let published = true;
    stubOsv({ published: () => published });
    const callerModules = distinctModules([
      {
        artifact: "workhorse-spring-boot-starter",
        features: [],
        modules: [{ group: "org.bouncycastle", name: "bcprov-jdk18on", version: "1.84" }],
      },
    ]);
    // `pnpm jvm:vuln` asks OSV first, and its list accepts both advisories.
    const accepted = productionBouncyCastleAcceptances;
    expect(findJvmProblems(await findAdvisories(callerModules), accepted, today)).toEqual([]);

    const metadata = [{ file: buildFile, contents: buildMetadata("1.84") }];
    const jvm = await scanJvmTooling(metadata, [], async () => {
      published = false;
      return findAdvisories(callerModules);
    });
    expect(new Set(jvm.jvmAll.map((finding) => finding.advisory))).toEqual(
      new Set(Object.keys(bouncyCastleRecords)),
    );
    expect(jvm.jvmProduction).toEqual([]);
    expect(headlines(empty, scan({ ...jvm, jvmProductionAcceptances: accepted }))).toEqual([]);
    // A tooling entry for such an advisory is a duplicate.
    const lists = { ...empty, jvm: [bouncyCastleAcceptance] };
    expect(headlines(lists, scan({ ...jvm, jvmProductionAcceptances: accepted }))).toEqual([
      `${toolingAcceptanceFileName} accepts JVM advisory GHSA-9pwp-9qqc-pr26 in org.bouncycastle:bcprov-jdk18on, which the list of pnpm jvm:vuln judges`,
    ]);
    // Neither list accepts the advisory: the scan fails.
    expect(headlines(empty, scan(jvm))).toEqual(
      Object.keys(bouncyCastleRecords).map(
        (advisory) =>
          `Advisory ${advisory} in org.bouncycastle:bcprov-jdk18on is not accepted in ${toolingAcceptanceFileName}`,
      ),
    );
    // An entry after its review date keeps the pair with that list, and the pair fails.
    const [first, second] = accepted;
    const overdue = [{ ...first!, reviewBy: "2026-09-29" }, second!];
    expect(headlines(empty, scan({ ...jvm, jvmProductionAcceptances: overdue }))).toEqual([
      "Acceptance of advisory GHSA-9pwp-9qqc-pr26 was due for review on 2026-09-29",
    ]);
    // On the review date, the entry still answers the finding.
    const due = [{ ...first!, reviewBy: today }, second!];
    expect(headlines(empty, scan({ ...jvm, jvmProductionAcceptances: due }))).toEqual([]);
    // An entry for another module does not answer the finding, and the tooling list judges it.
    const otherModule = [{ ...first!, module: "org.bouncycastle:bcpkix-jdk18on" }, second!];
    expect(headlines(empty, scan({ ...jvm, jvmProductionAcceptances: otherModule }))).toEqual([
      `Advisory GHSA-9pwp-9qqc-pr26 in org.bouncycastle:bcprov-jdk18on is not accepted in ${toolingAcceptanceFileName}`,
    ]);
  });

  // One advisory can reach a caller module and another module that only the build loads. Each
  // finding is judged by its advisory and module, so a production entry for the caller module does
  // not hide the build module (SM-2101 review, round 4).
  it("judges each build module by its own advisory and module, also when the caller report has the advisory", () => {
    const callerModule = "org.bouncycastle:bcprov-jdk18on";
    const buildModule = "org.bouncycastle:bcpkix-jdk18on";
    const all = [buildFinding(callerModule), buildFinding(buildModule)];
    const caller = [buildFinding(callerModule)];
    const accepted = productionBouncyCastleAcceptances.slice(0, 1);
    const toolingFailure = `Advisory GHSA-9pwp-9qqc-pr26 in ${buildModule} is not accepted in ${toolingAcceptanceFileName}`;
    const judge = (
      production: readonly JvmFinding[],
      tooling: readonly JvmAcceptance[] = [],
      productionList: readonly JvmAcceptance[] = accepted,
    ) =>
      findJvmToolingProblems(all, production, tooling, productionList, today).map(
        (problem) => problem.headline,
      );
    // The production list accepts the caller module. The build module fails, with or without a
    // caller report, and the standalone production gate passes.
    expect(judge(caller)).toEqual([toolingFailure]);
    expect(judge([])).toEqual([toolingFailure]);
    expect(findJvmProblems(caller, accepted, today)).toEqual([]);
    // A tooling entry for the build module lets it pass.
    const buildEntry = { ...bouncyCastleAcceptance, module: buildModule };
    expect(judge(caller, [buildEntry])).toEqual([]);
    // When the caller report has the build module too, the production list judges it.
    const [problem, ...rest] = findJvmToolingProblems(
      all,
      [...caller, buildFinding(buildModule)],
      [],
      accepted,
      today,
    );
    expect(rest).toEqual([]);
    expect(problem?.headline).toBe(
      `Advisory GHSA-9pwp-9qqc-pr26 in ${buildModule} is not accepted in ${jvmAcceptanceFileName}`,
    );
    expect(problem?.detail.at(-1)).toContain("The list of pnpm jvm:vuln judges this advisory");
    // A production entry for the build module makes the list of `pnpm jvm:vuln` judge it.
    expect(judge(caller, [], [...accepted, buildEntry])).toEqual([]);
    expect(judge(caller, [buildEntry], [...accepted, buildEntry])).toEqual([
      `${toolingAcceptanceFileName} accepts JVM advisory GHSA-9pwp-9qqc-pr26 in ${buildModule}, which the list of pnpm jvm:vuln judges`,
    ]);
    // An empty caller report does not change the reason in the duplicate diagnostic.
    expect(judge([], [{ ...bouncyCastleAcceptance }])).toEqual([
      `${toolingAcceptanceFileName} accepts JVM advisory GHSA-9pwp-9qqc-pr26 in ${callerModule}, which the list of pnpm jvm:vuln judges`,
      toolingFailure,
    ]);
  });

  it("fails on an overdue or unmatched entry", async () => {
    stubOsv();
    const overdue = { ...bouncyCastleAcceptance, reviewBy: "2026-09-01" };
    const vulnerable = [{ file: buildFile, contents: buildMetadata("1.84") }];
    expect((await judgeJvm(vulnerable, [overdue])).headlines).toContain(
      "Acceptance of advisory GHSA-9pwp-9qqc-pr26 was due for review on 2026-09-01",
    );
    const floor = [{ file: buildFile, contents: buildMetadata("1.86") }];
    const unmatched = await judgeJvm(floor, [bouncyCastleAcceptance]);
    expect(unmatched.headlines).toEqual([
      "Acceptance of advisory GHSA-9pwp-9qqc-pr26 matches nothing OSV reports",
    ]);
    // An entry needs the production findings, because it can name an advisory of that gate.
    expect(unmatched.productionScans).toBe(1);
  });

  it.each([
    ["no reason", { reason: " " }, "needs a reason and a reviewBy calendar date"],
    ["a date that is not on the calendar", { reviewBy: "2026-02-30" }, "a reviewBy calendar date"],
    ["a module that is not group:name", { module: "bcprov-jdk18on" }, "a group:name module"],
  ])("fails an entry with %s", (_label, change, expected) => {
    const entry = { ...bouncyCastleAcceptance, ...change };
    const [headline] = headlines({ npm: [], python: [], jvm: [entry] }, scan());
    expect(headline).toContain(expected);
  });

  it("refuses a scan when OSV does not report the canary advisory", async () => {
    stubOsv({ canary: false });
    await expect(
      scanJvmTooling([{ file: buildFile, contents: buildMetadata("1.86") }], [], async () => []),
    ).rejects.toThrow("No decision was made about any dependency");
  });
});

describe("the Gradle verification metadata", () => {
  it("reads each component, and skips the run.workhorse group", () => {
    const contents = buildMetadata("1.86").replace(
      "<components>",
      '<components>\n      <component group="run.workhorse" name="workhorse" version="1.3.0"/>',
    );
    expect(parseVerificationMetadata(buildFile, contents)).toEqual([
      { group: "org.bouncycastle", name: "bcprov-jdk18on", version: "1.86" },
      { group: "org.jspecify", name: "jspecify", version: "1.0.1" },
    ]);
  });

  it("refuses a file with no component, or a component without a version", () => {
    expect(() => parseVerificationMetadata(buildFile, metadataWith(""))).toThrow(
      `${buildFile} has no component`,
    );
    expect(() =>
      parseVerificationMetadata(buildFile, metadataWith('<component group="a" name="b"/>')),
    ).toThrow("a component without a group, a name, or a version");
  });

  it("decodes a character or entity reference in an attribute", () => {
    const contents = metadataWith(
      '<component group="org.bouncycastle" name="bcprov&#45;jdk18on" version="1&#46;84"/>',
    );
    expect(parseVerificationMetadata(buildFile, contents)).toEqual([
      { group: "org.bouncycastle", name: "bcprov-jdk18on", version: "1.84" },
    ]);
  });

  it("ignores a component in a comment, or outside <components>", () => {
    const contents = buildMetadata("1.86")
      .replace(
        "<components>",
        '<components>\n      <!-- <component group="fake" name="module" version="1"/> -->',
      )
      .replace(
        "</configuration>",
        '<component group="fake" name="configuration" version="1"/></configuration>',
      );
    expect(parseVerificationMetadata(buildFile, contents)).toEqual([
      { group: "org.bouncycastle", name: "bcprov-jdk18on", version: "1.86" },
      { group: "org.jspecify", name: "jspecify", version: "1.0.1" },
    ]);
  });

  it("refuses a truncated or malformed file, or a file with another root element", () => {
    const complete = buildMetadata("1.86");
    const truncated = complete.slice(0, complete.indexOf("<artifact"));
    expect(truncated).toContain('<component group="org.bouncycastle"');
    expect(() => parseVerificationMetadata(buildFile, truncated)).toThrow(
      `${buildFile} is not well-formed XML`,
    );
    expect(() =>
      parseVerificationMetadata(buildFile, complete.replace("</components>", "</component>")),
    ).toThrow(`${buildFile} is not well-formed XML`);
    expect(() =>
      parseVerificationMetadata(
        buildFile,
        '<components><component group="a" name="b" version="1"/></components>',
      ),
    ).toThrow(`${buildFile} is not Gradle verification metadata`);
  });

  it("lists each module version once, with each file that lists it", () => {
    const consumer = "jvm/release-consumer/kotlin/gradle/verification-metadata.xml";
    const modules = metadataModules([
      { file: buildFile, contents: buildMetadata("1.86") },
      { file: consumer, contents: buildMetadata("1.84") },
    ]);
    expect([...modules.keys()]).toEqual([
      "org.bouncycastle:bcprov-jdk18on:1.84",
      "org.bouncycastle:bcprov-jdk18on:1.86",
      "org.jspecify:jspecify:1.0.1",
    ]);
    expect(modules.get("org.jspecify:jspecify:1.0.1")?.reachedBy).toEqual([buildFile, consumer]);
  });

  it("reads the committed files of the JVM build and of each release consumer", async () => {
    expect(jvmMetadataFiles).toEqual([
      "jvm/gradle/verification-metadata.xml",
      "jvm/release-consumer/java/gradle/verification-metadata.xml",
      "jvm/release-consumer/kotlin/gradle/verification-metadata.xml",
      "jvm/release-consumer/spring-boot/gradle/verification-metadata.xml",
    ]);
    const files = await Promise.all(
      jvmMetadataFiles.map(async (file) => ({
        file,
        contents: await readFile(path.join(repositoryRoot, file), "utf8"),
      })),
    );
    const modules = metadataModules(files);
    // The Bouncy Castle that the Kotlin plugin loads is at its build-only floor.
    const bouncyCastle = [...modules.values()].filter(
      ({ module }) => `${module.group}:${module.name}` === "org.bouncycastle:bcprov-jdk18on",
    );
    expect(bouncyCastle.map(({ module }) => module.version)).toEqual(["1.87"]);
  });
});

describe("the scans of the lane", () => {
  it("runs every scan by default, or the scans that --scan names", () => {
    expect([...selectedScans(undefined)]).toEqual(["npm", "python", "jvm"]);
    expect([...selectedScans(["npm", "jvm"])]).toEqual(["npm", "jvm"]);
    expect(() => selectedScans(["gradle"])).toThrow("--scan takes npm, python, jvm");
  });

  it("runs each selected scan after one fails, and reports every failure", async () => {
    const ran: string[] = [];
    const run = await runToolingScans(new Set(["npm", "python", "jvm"]), {
      npm: async () => {
        ran.push("npm");
        return { npmAll: collectFindings(devOnlyReport) };
      },
      python: async () => {
        ran.push("python");
        throw new Error("pip-audit did not complete a scan");
      },
      jvm: async () => {
        ran.push("jvm");
        return { jvmAll: [] };
      },
    });
    expect(ran).toEqual(["npm", "python", "jvm"]);
    expect([...run.completed]).toEqual(["npm", "jvm"]);
    const stale: JvmAcceptance = { ...bouncyCastleAcceptance };
    const message = judgeToolingScans(
      run,
      { npm: [], python: [mypyAcceptance], jvm: [stale] },
      today,
    );
    // The Python scan did not finish, and the npm and JVM scans each have a finding to report.
    expect(message).toContain("The python scan did not finish: pip-audit did not complete a scan");
    expect(message).toContain(
      `Advisory 1200001 in esbuild is not accepted in ${toolingAcceptanceFileName}`,
    );
    expect(message).toContain(
      "Acceptance of advisory GHSA-9pwp-9qqc-pr26 matches nothing OSV reports",
    );
    // An entry of a scan that did not finish is not stale.
    expect(message).not.toContain("PYSEC-TEST-1");
  });

  it("passes when every selected scan finishes with nothing to judge", async () => {
    const run = await runToolingScans(new Set(["npm"]), {
      npm: async () => ({}),
      python: async () => {
        throw new Error("not selected");
      },
      jvm: async () => {
        throw new Error("not selected");
      },
    });
    expect(judgeToolingScans(run, empty, today)).toBeUndefined();
  });

  it("reads a committed acceptance list with a section for each scan", async () => {
    const committed = JSON.parse(
      await readFile(path.join(repositoryRoot, toolingAcceptanceFileName), "utf8"),
    ) as ToolingAcceptances;
    expect(Object.keys(committed).toSorted()).toEqual(["jvm", "npm", "python"]);
  });
});
