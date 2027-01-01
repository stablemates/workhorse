import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse as parseToml } from "smol-toml";
import { parse as parseYaml } from "yaml";
import {
  describePostgresSupport,
  MINIMUM_NODE_MAJOR,
  MINIMUM_POSTGRES_MAJOR,
  SMOKE_TESTED_JS_RUNTIMES,
  SUPPORTED_NODE_MAJORS,
  SUPPORTED_POSTGRES_MAJORS,
} from "../src/support.js";
import { publishedPackages } from "../../../scripts/packages.js";
import { goFrameworkModules } from "../../../scripts/go-frameworks.js";
import { pythonFrameworkProjects } from "../../../scripts/python-frameworks.js";
import { rubyFrameworkLockfiles } from "../../../scripts/ruby-frameworks.js";
import { planLanes } from "../../../scripts/ci-lanes.js";
import { buildCiMatrices, WEEKLY_COMPATIBILITY_SCHEDULE } from "../../../scripts/ci-matrix.js";

// A supported-version contract is only worth stating if the statement and the thing that tests it
// cannot drift apart. support.json is the source of truth; everything below is a consumer of it,
// and this file is what makes adding a version in one place and forgetting the others a failure.

const repository = path.resolve(import.meta.dirname, "../../..");
// Which manifests are published is owned by scripts/packages.ts, so adding a package brings it
// under the engines and provenance checks below without an edit here.
const publishedManifests = (await publishedPackages()).map((entry) => entry.manifest);

async function read(relativePath: string): Promise<string> {
  return readFile(path.join(repository, relativePath), "utf8");
}

async function readManifest(relativePath: string): Promise<Record<string, unknown>> {
  return JSON.parse(await read(relativePath)) as Record<string, unknown>;
}

/**
 * Upstream end-of-life dates, keyed by the version string as the matrix lists it. `null` records
 * that upstream has not announced a date for that version yet.
 */
type EndOfLifeDates = Record<string, string | null>;

interface SupportManifest {
  readonly support: {
    readonly activejob: {
      readonly endOfLife: EndOfLifeDates;
      readonly minimum: string;
      readonly tested: string[];
    };
    readonly aspnetcore: {
      readonly endOfLife: EndOfLifeDates;
      readonly minimum: number;
      readonly tested: number[];
    };
    readonly dotnet: {
      readonly endOfLife: EndOfLifeDates;
      readonly minimum: number;
      /** The tested releases that have not shipped. CI tests each at its newest preview. */
      readonly prerelease?: number[];
      readonly tested: number[];
    };
    readonly efcore: {
      readonly endOfLife: EndOfLifeDates;
      readonly minimum: string;
      readonly tested: string[];
    };
    readonly go: { readonly minimum: string };
    readonly java: {
      readonly endOfLife: EndOfLifeDates;
      readonly minimum: number;
      readonly tested: number[];
    };
    readonly kotlin: { readonly minimum: string };
    readonly node: {
      readonly endOfLife: EndOfLifeDates;
      readonly minimum: number;
      readonly tested: number[];
    };
    readonly npgsql: { readonly minimum: string };
    readonly pgjdbc: { readonly minimum: string };
    readonly postgres: {
      readonly endOfLife: EndOfLifeDates;
      readonly minimum: number;
      readonly tested: number[];
    };
    readonly python: {
      readonly endOfLife: EndOfLifeDates;
      readonly minimum: string;
      readonly tested: string[];
    };
    readonly ruby: {
      readonly endOfLife: EndOfLifeDates;
      readonly minimum: string;
      readonly tested: string[];
    };
    readonly "spring-boot": {
      readonly endOfLife: EndOfLifeDates;
      readonly minimum: string;
      readonly tested: string[];
    };
  };
  readonly toolchains: {
    readonly go: string;
    readonly gradle: string;
    readonly java: string;
    readonly node: string;
    readonly pnpm: string;
    readonly ruby: string;
    readonly rust: string;
    readonly uv: string;
  };
}

async function readSupportManifest(): Promise<SupportManifest> {
  return JSON.parse(await read("support.json")) as SupportManifest;
}

/** Display names for the manifest's runtime keys, as both documentation tables spell them. */
/**
 * The SDKs whose package holds a native schema runner (ADR 0128), keyed as `SDK_READMES`. Their
 * deployment step runs `workhorse-schema install|migrate` and needs no Node.js.
 */
const SDKS_WITH_A_NATIVE_SCHEMA_RUNNER: ReadonlySet<keyof typeof SDK_READMES> = new Set([
  "python",
  "go",
  "rust",
]);

/** The README of each SDK that does not ship the Node.js CLI. */
const SDK_READMES = {
  python: "python/README.md",
  go: "go/README.md",
  rust: "rust/README.md",
  ruby: "ruby/README.md",
  jvm: "jvm/README.md",
  dotnet: "dotnet/README.md",
} as const;

const RUNTIME_NAMES = {
  activejob: "Active Job",
  aspnetcore: "ASP.NET Core",
  dotnet: ".NET",
  efcore: "EF Core",
  go: "Go",
  java: "Java",
  kotlin: "Kotlin",
  node: "Node.js",
  npgsql: "Npgsql",
  pgjdbc: "PgJDBC",
  postgres: "PostgreSQL",
  python: "Python",
  ruby: "Ruby",
  "spring-boot": "Spring Boot",
} satisfies Record<keyof SupportManifest["support"], string>;

// Go is deliberately absent: its policy is relative to whichever two releases are current, so the
// Go project publishes no date to transcribe, and recording one would make this repository the
// authority on a schedule it does not own. Kotlin, PgJDBC, and Npgsql are absent for the same
// reason: the Kotlin compiler ends a language version when it drops it, and the two drivers move
// under the dependency range rule. See "Raising a floor" in docs/compatibility.md.
const DATED_RUNTIMES = [
  "activejob",
  "aspnetcore",
  "dotnet",
  "efcore",
  "java",
  "node",
  "postgres",
  "python",
  "ruby",
  "spring-boot",
] as const;

/** The upstream schedules that publish only a month, keyed as `RUNTIME_NAMES` spells them. */
const MONTH_PRECISION_RUNTIMES: ReadonlySet<string> = new Set([
  RUNTIME_NAMES.java,
  RUNTIME_NAMES.python,
]);

type DatedRuntime = (typeof DATED_RUNTIMES)[number];

interface DatedVersion {
  /** The runtime as `support.json` keys it, for example `node`. */
  readonly key: DatedRuntime;
  /** The runtime as the documentation names it, for example `Node.js`. */
  readonly runtime: string;
  /** The version as `support.json` lists it, for example `22` or `3.12`. */
  readonly version: string;
  /** The recorded date, either `YYYY-MM-DD` or `YYYY-MM`. */
  readonly date: string;
  /** The first instant at which the date has passed. */
  readonly passedAt: number;
}

/**
 * The instant a recorded end-of-life date has passed.
 *
 * Node.js, PostgreSQL, Ruby, Rails, and Spring Boot publish a day. The Python developer guide publishes
 * only a month for a version that has not retired yet, and the Adoptium support roadmap publishes only
 * a month for a Temurin release, so a month-precision entry stands for the whole month and this
 * returns the start of the following one. Either way the answer is the moment after the last
 * instant upstream could still mean, so the check never fires early.
 */
function endOfLifePassedAt(date: string): number {
  const parts = /^(\d{4})-(\d{2})(?:-(\d{2}))?$/.exec(date);
  if (!parts) throw new Error(`end-of-life date ${date} is neither YYYY-MM-DD nor YYYY-MM`);
  const [, year, month, day] = parts;
  return day === undefined
    ? Date.UTC(Number(year), Number(month), 1)
    : Date.UTC(Number(year), Number(month) - 1, Number(day) + 1);
}

/** Every recorded date. A version whose date upstream has not announced has nothing to pass. */
function datedVersions(manifest: SupportManifest): DatedVersion[] {
  return DATED_RUNTIMES.flatMap((runtime) =>
    Object.entries(manifest.support[runtime].endOfLife).flatMap(([version, date]) =>
      date === null
        ? []
        : [
            {
              key: runtime,
              runtime: RUNTIME_NAMES[runtime],
              version,
              date,
              passedAt: endOfLifePassedAt(date),
            },
          ],
    ),
  );
}

/**
 * The versions still in the matrix whose upstream end of life has passed at `now`, as sentences
 * that name the version and the date, so a failure reads as the notice ADR 0058 requires.
 */
function retiredVersions(manifest: SupportManifest, now: number): string[] {
  return datedVersions(manifest)
    .filter((entry) => now >= entry.passedAt)
    .map(
      (entry) => `${entry.runtime} ${entry.version} reached upstream end of life on ${entry.date}`,
    );
}

/**
 * The changelog that announces the removal of each dated runtime: the changelog of the package line
 * that the runtime runs. PostgreSQL and Node.js belong to the root changelog, which also carries the
 * schema.
 */
const NOTICE_CHANGELOGS = {
  activejob: "ruby/CHANGELOG.md",
  aspnetcore: "dotnet/CHANGELOG.md",
  dotnet: "dotnet/CHANGELOG.md",
  efcore: "dotnet/CHANGELOG.md",
  java: "jvm/CHANGELOG.md",
  node: "CHANGELOG.md",
  postgres: "CHANGELOG.md",
  python: "python/CHANGELOG.md",
  ruby: "ruby/CHANGELOG.md",
  "spring-boot": "jvm/CHANGELOG.md",
} satisfies Record<DatedRuntime, string>;

/** The published minors that must announce a removal. A PostgreSQL major upgrade is a migration. */
const requiredNotices = (runtime: DatedRuntime): number => (runtime === "postgres" ? 2 : 1);

/**
 * How long before an end of life the notice check starts to fail, for each notice it requires. The
 * longest gap between two published minors up to 0.12.0 is 13 days, so 30 days leave time to ship a
 * minor with the notice after the check fails. PostgreSQL needs two minors, so it gets 60 days.
 */
const NOTICE_WINDOW_MS_PER_MINOR = 30 * 24 * 60 * 60 * 1000;

/**
 * The marker of a removal notice in a changelog entry. The marker names the runtime and the version
 * exactly as the documentation tables do, so the check matches a fixed form and not free prose.
 */
const NOTICE_MARKER = /^- \*\*Removal notice:\*\* (?<subject>.+?)\.(?=\s|$)/gm;

/** A published heading: a release version that ends in `.0` and its date. */
const PUBLISHED_MINOR_HEADING = /^## (?<version>\d+\.\d+\.0) — \d{4}-\d{2}-\d{2}$/;

/**
 * For each `<runtime> <version>` that a removal notice names, the published minors whose sections
 * carry the notice. `## Unreleased` and a patch section do not count, because no minor has shipped
 * the notice yet.
 */
function publishedNotices(changelog: string): Map<string, string[]> {
  const notices = new Map<string, string[]>();
  for (const section of changelog.split(/^(?=## )/m)) {
    const release = PUBLISHED_MINOR_HEADING.exec(section.split("\n", 1)[0]!)?.groups?.version;
    if (release === undefined) continue;
    for (const match of section.matchAll(NOTICE_MARKER)) {
      const subject = match.groups!.subject!;
      notices.set(subject, [...new Set([...(notices.get(subject) ?? []), release])]);
    }
  }
  return notices;
}

/**
 * The dated versions inside their notice window at `now` that the changelog has not announced in
 * enough published minors, as sentences that name the runtime, the version, the date, and the
 * changelog to update.
 */
function unannouncedRemovals(
  manifest: SupportManifest,
  changelogs: Readonly<Record<string, string>>,
  now: number,
): string[] {
  return datedVersions(manifest).flatMap((entry) => {
    const required = requiredNotices(entry.key);
    if (now < entry.passedAt - required * NOTICE_WINDOW_MS_PER_MINOR) return [];
    const changelog = NOTICE_CHANGELOGS[entry.key];
    const text = changelogs[changelog];
    if (text === undefined) throw new Error(`no text for ${changelog}`);
    const minors = publishedNotices(text).get(`${entry.runtime} ${entry.version}`) ?? [];
    if (minors.length >= required) return [];
    return [
      `${entry.runtime} ${entry.version} reaches upstream end of life on ${entry.date}, and ` +
        `${changelog} announces its removal in ${minors.length} of the ${required} published ` +
        `minor${required === 1 ? "" : "s"} it needs: add "- **Removal notice:** ` +
        `${entry.runtime} ${entry.version}." to the next minor`,
    ];
  });
}

async function readNoticeChangelogs(): Promise<Record<string, string>> {
  const files = [...new Set(Object.values(NOTICE_CHANGELOGS))];
  return Object.fromEntries(await Promise.all(files.map(async (file) => [file, await read(file)])));
}

/** A manifest whose only dated versions are `dates`, for the notice tests. */
function noticeManifest(dates: Partial<Record<DatedRuntime, EndOfLifeDates>>): SupportManifest {
  const support = Object.fromEntries(
    DATED_RUNTIMES.map((runtime) => [runtime, { endOfLife: dates[runtime] ?? {} }]),
  );
  return { support } as unknown as SupportManifest;
}

/** Each notice changelog, empty unless `texts` gives it. */
function noticeChangelogs(texts: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(
    Object.values(NOTICE_CHANGELOGS).map((file) => [file, texts[file] ?? "# Changelog\n"]),
  );
}

/** A changelog with one published section. */
const released = (version: string, entry: string) =>
  `## ${version} — 2026-11-20\n\n### Changed\n\n${entry}\n\n`;

/** The `End of life` cell both documentation tables carry for one runtime. */
function endOfLifeCell(dates: EndOfLifeDates): string {
  return Object.entries(dates)
    .map(([version, date]) => `${version}: ${date ?? "not announced"}`)
    .join(", ");
}

/** Markdown wraps prose at will, so a sentence check compares runs of whitespace as one space. */
function collapseWhitespace(source: string): string {
  return source.replace(/\s+/g, " ");
}

function markdownTable(source: string, heading: string): Record<string, Record<string, string>> {
  const tableSource = source.slice(source.indexOf(heading) + heading.length).trimStart();
  const lines: string[] = [];
  for (const line of tableSource.split("\n")) {
    if (!line.startsWith("|")) break;
    lines.push(line);
  }
  const cells = lines.map((line) =>
    line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim()),
  );
  const [headers, , ...rows] = cells;
  if (!headers) throw new Error(`${heading} has no Markdown table`);
  return Object.fromEntries(
    rows.map((row) => [
      row[0]!,
      Object.fromEntries(headers.map((header, index) => [header, row[index]!])),
    ]),
  );
}

// Every script a command reaches through `pnpm <script>`, including the command itself.
function reachableScripts(scripts: Record<string, string>, root: string): Set<string> {
  const reached = new Set<string>();
  const pending = [root];
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    if (reached.has(name)) continue;
    reached.add(name);
    for (const match of (scripts[name] ?? "").matchAll(/\bpnpm ([a-z][\w:-]*)/g)) {
      if (match[1] && match[1] in scripts) pending.push(match[1]);
    }
  }
  return reached;
}

// The gates `pnpm check` must reach for each governed language line. Removing one from the command
// makes the full local check green while that line's formatting, lint, or tests fail.
const LANGUAGE_GATES = {
  TypeScript: [
    "format:check",
    "lint",
    "lint:dead-code",
    "typecheck",
    "test",
    "npm:vuln",
    "typescript-api:check",
  ],
  Python: [
    "python:format:check",
    "python:lint",
    "python:typecheck",
    "python:test",
    "python:vuln",
    "python-api:check",
  ],
  Go: ["go:fmt:check", "go:lint", "go:vet", "go:test", "go:test:race", "go:vuln", "go-api:check"],
  Rust: [
    "rust:format:check",
    "rust:clippy",
    "rust:test",
    "rust:conformance:check",
    "rust:vuln",
    "rust-api:check",
  ],
  Ruby: ["ruby:lint", "ruby:test", "ruby:vuln", "ruby-api:check"],
  JVM: [
    "jvm:format:check",
    "jvm:lint",
    "jvm:build",
    "jvm:verification-metadata:check",
    "jvm:test",
    "jvm:vuln",
    "java-api:check",
    "kotlin-api:check",
  ],
  ".NET": ["dotnet:build", "dotnet:lint", "dotnet:test", "dotnet:vuln", "dotnet-api:check"],
} as const;

/** The `major.minor` line of a full version, for example `4.0` for `4.0.8`. */
const minor = (version: string | undefined) => /^(\d+\.\d+)\./.exec(version ?? "")?.[1];

/** The Active Job minor a Bundler lockfile resolved. */
const lockedActiveJob = (source: string) => /^ {4}activejob \((\d+\.\d+)\./m.exec(source)?.[1];

describe("supported version constants", () => {
  it("matches the repository support manifest", async () => {
    const manifest = await readSupportManifest();

    // Each entry also carries `endOfLife`, whose contents and exact key set are asserted by the
    // `upstream end of life` block below, so this one matches the two fields it owns.
    expect(manifest.support.node).toMatchObject({
      minimum: MINIMUM_NODE_MAJOR,
      tested: SUPPORTED_NODE_MAJORS,
    });
    expect(manifest.support.postgres).toMatchObject({
      minimum: MINIMUM_POSTGRES_MAJOR,
      tested: SUPPORTED_POSTGRES_MAJORS,
    });
  });

  it("keeps local toolchains on the declared support floor", async () => {
    const [manifest, miseSource, rootPackage, workflow] = await Promise.all([
      readSupportManifest(),
      read("mise.toml"),
      readManifest("package.json"),
      read(".github/workflows/ci.yml"),
    ]);
    const mise = parseToml(miseSource) as { tools: Record<string, string> };
    const devDependencies = rootPackage.devDependencies as Record<string, string>;
    const dotnetVersions = [
      ...workflow.matchAll(/dotnet-version: (\S+) # Pinned to the dotnet version in mise\.toml\./g),
    ].map((match) => match[1]);
    expect(dotnetVersions.length).toBeGreaterThan(1);
    expect(new Set(dotnetVersions).size).toBe(1);

    expect(mise.tools).toEqual({
      // CI installs the advisory scanner itself, so `pnpm rust:vuln` runs the same release there.
      "cargo-deny": /tool: cargo-deny@(\S+)/.exec(workflow)?.[1],
      // Every job that builds the .NET solution installs this SDK. support.json records no second
      // pin of it, as ADR 0107 rejects global.json for the same reason.
      dotnet: dotnetVersions[0],
      go: manifest.toolchains.go,
      gradle: manifest.toolchains.gradle,
      java: manifest.toolchains.java,
      // mise bootstraps the hook runner before pnpm install, so it pins the same release.
      lefthook: devDependencies.lefthook!.replace(/^\^/, ""),
      node: manifest.toolchains.node,
      pnpm: manifest.toolchains.pnpm,
      python: manifest.support.python.minimum,
      ruby: manifest.toolchains.ruby,
      rust: manifest.toolchains.rust,
      uv: manifest.toolchains.uv,
    });
    // The static job installs the JDK and Gradle that lint and format the JVM sources, and every JVM
    // job installs the same Gradle, so CI runs the releases that mise.toml pins.
    const gradleVersions = [
      ...workflow.matchAll(/gradle-version: (\S+) # Pinned to the gradle version in mise\.toml\./g),
    ].map((match) => match[1]);
    expect(gradleVersions.length).toBeGreaterThan(0);
    expect(new Set(gradleVersions)).toEqual(new Set([manifest.toolchains.gradle]));
    expect(
      `temurin-${/java-version: (\S+) # Pinned to the java version in mise\.toml\./.exec(workflow)?.[1]}`,
    ).toBe(manifest.toolchains.java);
    // The JDK pin may run ahead of the Java floor, because the build compiles with `--release` set
    // to the floor. It must still be a release that CI tests.
    expect(manifest.support.java.tested).toContain(
      Number(/^temurin-(\d+)\./.exec(manifest.toolchains.java)?.[1]),
    );
    // The .NET floor lane runs on the runtime that the pinned SDK carries (ADR 0107, "Floors"). An
    // SDK of a later release would leave the floor without a lane.
    expect(Number(/^(\d+)\./.exec(mise.tools.dotnet ?? "")?.[1])).toBe(
      manifest.support.dotnet.minimum,
    );
    // The Go pin may run ahead of the floor when only a newer release carries a standard library
    // fix (SM-1206). The `go` CI lane still runs the floor, because setup-go sets GOTOOLCHAIN=local.
    const [goMajor, goMinor] = manifest.toolchains.go.split(".").map(Number);
    const [floorMajor, floorMinor] = manifest.support.go.minimum.split(".").map(Number);
    expect(goMajor).toBe(floorMajor);
    expect(goMinor).toBeGreaterThanOrEqual(floorMinor!);
    // `pnpm check` runs the site smoke on this pin, so CI runs it on the same one. Otherwise a
    // Node major that changes URL parsing fails every local check while CI stays green.
    expect(
      /name: demo and site smoke\n(?:    .*\n)*?\s+node-version: (\S+)/.exec(workflow)?.[1],
    ).toBe(mise.tools.node);
  });

  it("builds every container image on the Node major the toolchains pin", async () => {
    const containers = ["Dockerfile", "Dockerfile.dashboard", "Dockerfile.site"];
    const manifest = await readSupportManifest();
    // Node 25 removed corepack from the distribution, and all three images reach pnpm through it.
    // A base image ahead of this pin therefore fails the image build at `corepack enable`, which
    // no repository check runs. Dependabot reads support.json no more than it reads mise.toml, so
    // this test is what refuses a Node major the repository has not adopted.
    const majors = await Promise.all(
      containers.map(async (name) => [
        name,
        [
          ...new Set(
            [...(await read(name)).matchAll(/^FROM node:(\d+)-alpine/gm)].map((match) => match[1]!),
          ),
        ],
      ]),
    );

    const nodeMajor = manifest.toolchains.node.split(".")[0]!;
    expect(Object.fromEntries(majors)).toEqual(
      Object.fromEntries(containers.map((name) => [name, [nodeMajor]])),
    );
  });

  it("matches the Go and Python package manifests", async () => {
    const [manifest, goMod, pythonSource] = await Promise.all([
      readSupportManifest(),
      read("go/go.mod"),
      read("python/pyproject.toml"),
    ]);
    const goDirectives = Object.fromEntries(
      goMod
        .split("\n")
        .map((line) => line.trim().split(/\s+/, 2))
        .filter(([directive]) => directive === "go" || directive === "toolchain"),
    );
    const python = parseToml(pythonSource) as {
      project: { classifiers: string[]; "requires-python": string };
      tool: { mypy: { python_version: string }; ruff: { "target-version": string } };
    };
    const pythonClassifierPrefix = "Programming Language :: Python :: ";
    const pythonClassifiers = python.project.classifiers
      .filter((classifier) => /^Programming Language :: Python :: 3\.\d+$/.test(classifier))
      .map((classifier) => classifier.slice(pythonClassifierPrefix.length));

    expect(goDirectives).toEqual({
      go: manifest.support.go.minimum,
      toolchain: `go${manifest.toolchains.go}`,
    });
    expect(python.project["requires-python"]).toBe(`>=${manifest.support.python.minimum}`);
    expect(pythonClassifiers).toEqual(manifest.support.python.tested);
    expect(python.tool.mypy.python_version).toBe(manifest.support.python.minimum);
    expect(python.tool.ruff["target-version"]).toBe(
      `py${manifest.support.python.minimum.replace(".", "")}`,
    );
  });

  it("matches the Ruby gem and the Active Job bundles CI runs", async () => {
    const [manifest, gemspec, adapter, gemEntry, lockfile, floorLockfile, workflow] =
      await Promise.all([
        readSupportManifest(),
        read("ruby/stablemates-workhorse.gemspec"),
        read("ruby/lib/stablemates/workhorse/active_job.rb"),
        read("ruby/lib/stablemates/workhorse.rb"),
        read("ruby/Gemfile.lock"),
        read("ruby/gemfiles/rails_8_1.gemfile.lock"),
        read(".github/workflows/ci.yml"),
      ]);
    const { activejob, ruby } = manifest.support;

    expect(ruby.tested[0]).toBe(ruby.minimum);
    expect(activejob.tested[0]).toBe(activejob.minimum);
    // RubyGems enforces the Ruby floor and the adapter refuses to load below the Active Job one,
    // so the manifest cannot claim a floor the gem does not hold.
    expect(gemspec).toContain(`spec.required_ruby_version = ">= ${ruby.minimum}"`);
    // The load hook of the gem skips the adapter below the same floor.
    for (const source of [adapter, gemEntry]) {
      expect(source).toContain(
        `::ActiveJob.gem_version >= Gem::Version.new("${activejob.minimum}")`,
      );
    }
    // The default bundle runs the newest tested Active Job in every Ruby lane, and the `ruby-rails`
    // job runs the floor through its own gemfile. While the floor is the newest release, both
    // lockfiles name it. A version between the two would need a lane of its own.
    expect(lockedActiveJob(floorLockfile)).toBe(activejob.minimum);
    expect(lockedActiveJob(lockfile)).toBe(activejob.tested.at(-1));
    expect(activejob.tested.length).toBeLessThanOrEqual(2);
    expect(workflow).toContain(
      "BUNDLE_GEMFILE: ${{ github.workspace }}/ruby/gemfiles/rails_8_1.gemfile",
    );
  });

  it("matches the JVM build and the Spring Boot lines CI runs", async () => {
    const [manifest, catalogueSource, rootBuild, kotlinBuild, starterBuild, workflow] =
      await Promise.all([
        readSupportManifest(),
        read("jvm/gradle/libs.versions.toml"),
        read("jvm/build.gradle.kts"),
        read("jvm/workhorse-kotlin/build.gradle.kts"),
        read("jvm/workhorse-spring-boot-starter/build.gradle.kts"),
        read(".github/workflows/ci.yml"),
      ]);
    const catalogue = parseToml(catalogueSource) as { versions: Record<string, string> };
    const { java, kotlin, pgjdbc } = manifest.support;
    const springBoot = manifest.support["spring-boot"];

    // Every JVM module compiles with `--release` set to the floor, so no class needs a newer JDK.
    expect(java.tested[0]).toBe(java.minimum);
    expect(rootBuild).toContain(`val javaFloor = ${java.minimum}\n`);
    expect(kotlinBuild).toContain(`jvmTarget = JvmTarget.JVM_${java.minimum}\n`);
    // A Kotlin caller on the floor reads the module and resolves no newer standard library.
    const kotlinLine = kotlin.minimum.replace(".", "_");
    expect(kotlinBuild).toContain(`val kotlinFloor = KotlinVersion.KOTLIN_${kotlinLine}\n`);
    expect(kotlinBuild).toContain("languageVersion = kotlinFloor\n");
    expect(kotlinBuild).toContain("apiVersion = kotlinFloor\n");
    expect(minor(catalogue.versions["kotlin-core-libraries"])).toBe(kotlin.minimum);
    expect(catalogue.versions.pgjdbc).toBe(pgjdbc.minimum);
    // The main sources compile against the Spring Boot floor. The `jvm` job tests the floor, and
    // the `spring-boot` job tests the newest line with the floor-compiled jar.
    expect(springBoot.tested[0]).toBe(springBoot.minimum);
    // The floor line selects the `spring-boot` catalogue version, and each newer line selects its
    // own, such as `spring-boot-4-2`. Both modules use the floor by default.
    for (const build of [starterBuild, kotlinBuild]) {
      expect(build).toContain(
        `providers.gradleProperty("workhorse.springBoot").getOrElse("${springBoot.minimum}")`,
      );
    }
    for (const [index, line] of springBoot.tested.entries()) {
      const key = index === 0 ? "spring-boot" : `spring-boot-${line.replace(".", "-")}`;
      expect(minor(catalogue.versions[key])).toBe(line);
      for (const build of [starterBuild, kotlinBuild]) {
        expect(build).toContain(`"${line}" -> "${key}"\n`);
      }
    }
    const newestSpringBoot = springBoot.tested.at(-1);
    expect(workflow).toContain(`name: Spring Boot ${newestSpringBoot} starter`);
    expect(workflow).toContain(
      `:workhorse-spring-boot-starter:test -Pworkhorse.springBoot=${newestSpringBoot}\n`,
    );
  });

  it("matches the .NET build and the .NET lanes CI runs", async () => {
    const [manifest, buildProps, packagesProps, aspNetCoreProject, workflow] = await Promise.all([
      readSupportManifest(),
      read("dotnet/Directory.Build.props"),
      read("dotnet/Directory.Packages.props"),
      read("dotnet/src/Workhorse.AspNetCore/Workhorse.AspNetCore.csproj"),
      read(".github/workflows/ci.yml"),
    ]);
    const { aspnetcore, dotnet, efcore, npgsql } = manifest.support;
    // A shipped package states each dependency as a floor without an upper bound, so the version
    // that Directory.Packages.props gives a shipped dependency is the floor a caller resolves.
    const shipped = packagesProps.slice(packagesProps.indexOf('Label="Shipped dependencies"'));
    const shippedVersions = Object.fromEntries(
      [
        ...shipped
          .slice(0, shipped.indexOf("</ItemGroup>"))
          .matchAll(/<PackageVersion Include="([^"]+)" Version="([^"]+)" \/>/g),
      ].map((match) => [match[1]!, match[2]!]),
    );

    // Every package targets the floor, and a later runtime runs it without a second target.
    expect(dotnet.tested[0]).toBe(dotnet.minimum);
    expect(buildProps).toContain(`<TargetFramework>net${dotnet.minimum}.0</TargetFramework>`);
    // A release in `prerelease` is a later release that CI tests at its newest preview.
    for (const release of dotnet.prerelease ?? []) {
      expect(dotnet.tested.slice(1)).toContain(release);
    }
    expect(shippedVersions.Npgsql).toBe(npgsql.minimum);
    // The `Microsoft.Extensions.*` floor is the first release of the .NET floor (ADR 0107).
    const extensions = Object.entries(shippedVersions).filter(([name]) =>
      name.startsWith("Microsoft.Extensions."),
    );
    expect(extensions.length).toBeGreaterThan(0);
    for (const [, version] of extensions) expect(version).toBe(`${dotnet.minimum}.0.0`);
    expect(efcore.tested[0]).toBe(efcore.minimum);
    expect(shippedVersions["Microsoft.EntityFrameworkCore.Relational"]).toBe(`${efcore.minimum}.0`);
    expect(Object.keys(shippedVersions).toSorted()).toEqual(
      [
        "Microsoft.EntityFrameworkCore.Relational",
        "Npgsql",
        ...extensions.map(([name]) => name),
      ].toSorted(),
    );
    // ASP.NET Core is a shared framework. Each .NET lane installs the ASP.NET Core runtime of its
    // release, so the two entries test the same releases and end on the same dates.
    expect(aspNetCoreProject).toContain(
      '<FrameworkReference Include="Microsoft.AspNetCore.App" />',
    );
    expect(aspnetcore).toEqual({
      endOfLife: dotnet.endOfLife,
      minimum: dotnet.minimum,
      tested: dotnet.tested,
    });
    expect(workflow).toContain("for runtime in dotnet aspnetcore; do\n");
  });

  it("keeps each list sorted, non-empty, and anchored at its minimum", () => {
    expect(SUPPORTED_NODE_MAJORS.length).toBeGreaterThan(0);
    expect(SUPPORTED_POSTGRES_MAJORS.length).toBeGreaterThan(0);
    // Ascending order is what makes `[0]` the minimum and `.at(-1)` the newest tested major, which
    // both this file and the documentation rely on.
    for (const list of [SUPPORTED_NODE_MAJORS, SUPPORTED_POSTGRES_MAJORS]) {
      for (let index = 1; index < list.length; index += 1) {
        expect(list[index]!).toBeGreaterThan(list[index - 1]!);
      }
    }
    expect(SUPPORTED_NODE_MAJORS[0]).toBe(MINIMUM_NODE_MAJOR);
    expect(SUPPORTED_POSTGRES_MAJORS[0]).toBe(MINIMUM_POSTGRES_MAJOR);
  });

  it("only claims even-numbered Node.js releases, which are the ones with long-term support", () => {
    for (const major of SUPPORTED_NODE_MAJORS) expect(major % 2).toBe(0);
  });
});

// ADR 0058 lets a floor rise only when the version being dropped has reached its upstream end of
// life. That rule had no data behind it: the matrix was correct, but nothing in the repository knew
// when a listed version retires, so a removal could not be justified from the repository alone and
// nobody was told before it happened. These tests make the dates the fact the rule stands on.
describe("upstream end of life", () => {
  it("records a date for exactly the versions in the matrix", async () => {
    const manifest = await readSupportManifest();

    for (const runtime of DATED_RUNTIMES) {
      const entry = manifest.support[runtime];
      // Recording the same version list twice is what lets a date go missing when a version is
      // added, so the keys are held to `tested` in order rather than as a set.
      expect(Object.keys(entry.endOfLife)).toEqual(entry.tested.map(String));
      // An unexpected key would slip past the manifest-match test's toMatchObject above. Only
      // .NET lists the releases that CI tests before they ship.
      expect(Object.keys(entry).toSorted()).toEqual(
        runtime === "dotnet"
          ? ["endOfLife", "minimum", "prerelease", "tested"]
          : ["endOfLife", "minimum", "tested"],
      );
    }
    for (const runtime of ["go", "kotlin", "npgsql", "pgjdbc"] as const) {
      expect(Object.keys(manifest.support[runtime])).toEqual(["minimum"]);
    }
  });

  it("dates every floor, and leaves a date unannounced only while upstream has not set one", async () => {
    const manifest = await readSupportManifest();

    // Ruby names a branch's end only once the branch enters security maintenance, so a newer
    // branch has no date to transcribe and `null` says so rather than guessing one. The floor
    // retires first, so it must always carry a date, or the check below could never fire.
    for (const runtime of DATED_RUNTIMES) {
      const entry = manifest.support[runtime];
      expect(entry.endOfLife[String(entry.minimum)]).toEqual(expect.any(String));
    }
    for (const runtime of [
      "activejob",
      "efcore",
      "java",
      "node",
      "postgres",
      "python",
      "spring-boot",
    ] as const) {
      expect(Object.values(manifest.support[runtime].endOfLife)).not.toContain(null);
    }
    // Microsoft states the end of support of a .NET release only when the release ships, so only a
    // release that CI tests at a preview has no date yet.
    for (const runtime of ["dotnet", "aspnetcore"] as const) {
      const unannounced = Object.entries(manifest.support[runtime].endOfLife)
        .filter(([, date]) => date === null)
        .map(([version]) => Number(version));
      expect(unannounced).toEqual(manifest.support.dotnet.prerelease ?? []);
    }
  });

  it("transcribes each date at the precision its upstream schedule publishes", async () => {
    const manifest = await readSupportManifest();

    // nodejs/Release, the PostgreSQL versioning policy, Ruby's maintenance branches page, the
    // Rails maintenance policy, the Spring Boot support page, the .NET support policy, and the EF
    // Core releases page all name a day. The Python
    // developer guide names only a month until a version actually retires, and the Adoptium support
    // roadmap names only a month for each Temurin release. Rounding either to a day would invent a
    // date the schedule does not state.
    for (const entry of datedVersions(manifest)) {
      const precision = MONTH_PRECISION_RUNTIMES.has(entry.runtime)
        ? /^\d{4}-\d{2}$/
        : /^\d{4}-\d{2}-\d{2}$/;
      expect(entry.date).toMatch(precision);
    }
  });

  it("keeps no version in the matrix past its upstream end of life", async () => {
    // Dropping the version is the fix, in a minor with the notice ADR 0058 requires. Editing the
    // date to quiet this is not: the upstream schedule is the authority.
    expect(retiredVersions(await readSupportManifest(), Date.now())).toEqual([]);
  });

  it("fails from the first instant a date has passed, naming the version and the date", async () => {
    const manifest = await readSupportManifest();
    const soonest = datedVersions(manifest).reduce((earliest, entry) =>
      entry.passedAt < earliest.passedAt ? entry : earliest,
    );

    expect(retiredVersions(manifest, soonest.passedAt - 1)).toEqual([]);
    expect(retiredVersions(manifest, soonest.passedAt)).toContain(
      `${soonest.runtime} ${soonest.version} reached upstream end of life on ${soonest.date}`,
    );
  });

  it("finds a published removal notice for each version near its upstream end of life", async () => {
    // A minor that drops a version needs a published minor before it that announced the drop
    // (ADR 0058). This check fails while there is still time to publish that notice.
    expect(
      unannouncedRemovals(await readSupportManifest(), await readNoticeChangelogs(), Date.now()),
    ).toEqual([]);
  });

  it("fails from the first instant of the notice window, naming the changelog to update", () => {
    const manifest = noticeManifest({ node: { "22": "2027-04-30" } });
    const passedAt = endOfLifePassedAt("2027-04-30");
    const opens = passedAt - NOTICE_WINDOW_MS_PER_MINOR;

    expect(unannouncedRemovals(manifest, noticeChangelogs({}), opens - 1)).toEqual([]);
    expect(unannouncedRemovals(manifest, noticeChangelogs({}), opens)).toEqual([
      "Node.js 22 reaches upstream end of life on 2027-04-30, and CHANGELOG.md announces its " +
        "removal in 0 of the 1 published minor it needs: add " +
        '"- **Removal notice:** Node.js 22." to the next minor',
    ]);
  });

  it("accepts a notice only in a published minor section of the owning changelog", () => {
    const manifest = noticeManifest({ "spring-boot": { "4.0": "2026-12-31" } });
    const now = endOfLifePassedAt("2026-12-31") - 1;
    const notice = "- **Removal notice:** Spring Boot 4.0. A later minor drops it.";
    const unannounced = (changelogs: Record<string, string>) =>
      unannouncedRemovals(manifest, noticeChangelogs(changelogs), now).length;

    expect(unannounced({ "jvm/CHANGELOG.md": released("0.13.0", notice) })).toBe(0);
    expect(unannounced({ "jvm/CHANGELOG.md": released("1.0.0", notice) })).toBe(0);
    // An entry that has not shipped, a patch, another changelog, and prose do not count.
    expect(unannounced({ "jvm/CHANGELOG.md": `## Unreleased\n\n${notice}\n` })).toBe(1);
    expect(unannounced({ "jvm/CHANGELOG.md": released("0.12.1", notice) })).toBe(1);
    expect(unannounced({ "CHANGELOG.md": released("0.13.0", notice) })).toBe(1);
    expect(
      unannounced({
        "jvm/CHANGELOG.md": released("0.13.0", "- A later minor drops Spring Boot 4.0."),
      }),
    ).toBe(1);
    expect(
      unannounced({ "jvm/CHANGELOG.md": released("0.13.0", notice.replace("4.0", "4.1")) }),
    ).toBe(1);
  });

  it("requires PostgreSQL notice in two published minors, from twice the window", () => {
    const manifest = noticeManifest({ postgres: { "15": "2027-11-11" } });
    const passedAt = endOfLifePassedAt("2027-11-11");
    const opens = passedAt - 2 * NOTICE_WINDOW_MS_PER_MINOR;
    const notice = "- **Removal notice:** PostgreSQL 15.";
    const once = released("0.13.0", notice);
    const twice = `${released("0.14.0", notice)}${once}`;

    expect(unannouncedRemovals(manifest, noticeChangelogs({}), opens - 1)).toEqual([]);
    expect(unannouncedRemovals(manifest, noticeChangelogs({}), opens)).toHaveLength(1);
    expect(
      unannouncedRemovals(manifest, noticeChangelogs({ "CHANGELOG.md": once }), opens),
    ).toEqual([expect.stringContaining("announces its removal in 1 of the 2 published minors")]);
    expect(
      unannouncedRemovals(manifest, noticeChangelogs({ "CHANGELOG.md": twice }), opens),
    ).toEqual([]);
  });

  it("exempts a version whose date upstream has not announced", () => {
    const manifest = noticeManifest({ ruby: { "3.4": null } });
    expect(unannouncedRemovals(manifest, noticeChangelogs({}), Date.UTC(2099, 0, 1))).toEqual([]);
  });

  it("treats a month-precision date as the whole month", () => {
    expect(endOfLifePassedAt("2028-10")).toBe(Date.UTC(2028, 10, 1));
    expect(endOfLifePassedAt("2030-12")).toBe(Date.UTC(2031, 0, 1));
    expect(endOfLifePassedAt("2027-04-30")).toBe(Date.UTC(2027, 4, 1));
    expect(() => endOfLifePassedAt("2027")).toThrow(/neither YYYY-MM-DD nor YYYY-MM/);
  });
});

describe("declared engines", () => {
  it.each(publishedManifests)(
    "%s requires the minimum supported Node.js major",
    async (manifest) => {
      const parsed = await readManifest(manifest);
      const engines = parsed.engines as { node?: string } | undefined;
      expect(engines?.node).toBe(`>=${MINIMUM_NODE_MAJOR}`);
    },
  );

  it.each(publishedManifests)(
    "%s carries the metadata npm provenance requires",
    async (manifest) => {
      const parsed = await readManifest(manifest);
      const repositoryField = parsed.repository as { url?: string } | undefined;
      const publishConfig = parsed.publishConfig as
        | { access?: string; provenance?: boolean }
        | undefined;
      expect(repositoryField?.url).toContain("github.com/stablemates/workhorse");
      expect(publishConfig?.provenance).toBe(true);
      expect(publishConfig?.access).toBe("public");
    },
  );

  it("versions every published package in lockstep", async () => {
    const versions = await Promise.all(
      publishedManifests.map(async (manifest) => (await readManifest(manifest)).version),
    );
    expect(new Set(versions).size).toBe(1);
  });
});

describe("continuous integration", () => {
  it("uses latest versions continuously and the full support matrix weekly", async () => {
    const manifest = await readSupportManifest();
    const pullRequest = buildCiMatrices(manifest, "pull_request");
    const push = buildCiMatrices(manifest, "push");
    const full = buildCiMatrices(manifest, "schedule", WEEKLY_COMPATIBILITY_SCHEDULE);

    expect(pullRequest.typescript.include).toEqual([{ node: 24, postgres: 18 }]);
    expect(pullRequest.python.include).toEqual([
      { python: "3.14", postgres: 18, suite: "sdk" },
      { python: "3.14", postgres: 18, suite: "frameworks" },
    ]);
    expect(pullRequest.go.include).toEqual([{ go: "1.26", postgres: 18 }]);
    expect(pullRequest.rust.include).toEqual([{ postgres: 18 }]);
    expect(pullRequest.ruby.include).toEqual([{ ruby: "4.0", postgres: 18 }]);
    expect(pullRequest.jvm.include).toEqual([
      { java: 21, postgres: 18 },
      { java: 27, postgres: 18 },
    ]);
    expect(pullRequest.dotnet.include).toEqual([
      { dotnet: 10, runtime: "sdk", postgres: 18 },
      { dotnet: 11, runtime: "preview", postgres: 18 },
    ]);
    expect(pullRequest.packed.include).toEqual([{ node: 24 }]);
    expect(push).toEqual(pullRequest);

    expect(full.typescript.include).toHaveLength(
      manifest.support.node.tested.length * manifest.support.postgres.tested.length,
    );
    expect(full.python.include).toHaveLength(
      2 * manifest.support.python.tested.length * manifest.support.postgres.tested.length,
    );
    // The floor against every PostgreSQL, and the development compiler against the newest.
    expect(full.go.include).toHaveLength(manifest.support.postgres.tested.length + 1);
    expect(full.go.include).toContainEqual({ go: manifest.toolchains.go, postgres: 18 });
    expect(full.rust.include).toEqual(
      manifest.support.postgres.tested.map((postgres) => ({ postgres })),
    );
    expect(full.ruby.include).toHaveLength(
      manifest.support.ruby.tested.length * manifest.support.postgres.tested.length,
    );
    expect(full.jvm.include).toHaveLength(
      manifest.support.java.tested.length * manifest.support.postgres.tested.length,
    );
    expect(full.dotnet.include).toHaveLength(
      manifest.support.dotnet.tested.length * manifest.support.postgres.tested.length,
    );
    expect(full.packed.include).toEqual([{ node: 24 }]);
    for (const node of manifest.support.node.tested) {
      for (const postgres of manifest.support.postgres.tested) {
        expect(full.typescript.include).toContainEqual({ node, postgres });
      }
    }
    for (const python of manifest.support.python.tested) {
      for (const postgres of manifest.support.postgres.tested) {
        expect(full.python.include).toContainEqual({ python, postgres, suite: "sdk" });
        expect(full.python.include).toContainEqual({ python, postgres, suite: "frameworks" });
      }
    }
    for (const postgres of manifest.support.postgres.tested) {
      expect(full.go.include).toContainEqual({ go: "1.26", postgres });
    }
  });

  it("exposes one stable required check without granting pull requests write access", async () => {
    const workflow = await read(".github/workflows/ci.yml");

    expect(workflow).toContain("permissions:\n  contents: read");
    expect(workflow).toContain("schedule:");
    expect(workflow).toContain("name: required");
    const requiredNeeds = /name: required\n    if: always\(\)\n    needs:\s*\[([^\]]*)\]/.exec(
      workflow,
    )?.[1];
    expect(
      requiredNeeds
        ?.split(",")
        .map((need) => need.trim())
        .filter(Boolean),
    ).toEqual([
      "plan",
      "static",
      "unit",
      "npm-release-scope",
      "typescript",
      "python",
      "go",
      "runtime-smoke",
      "packed",
      "rust",
      "ruby",
      "jvm",
      "jvm-verification-metadata",
      "dotnet",
      "spring-boot",
      "ruby-rails",
      "demo",
    ]);
    // The lane plan selects the weekly lanes only for this schedule, so a scheduled run of any
    // other cron plans no lanes. One constant names the schedule for the plan and the workflow.
    expect(workflow).toContain(
      `cron: "${WEEKLY_COMPATIBILITY_SCHEDULE}" # Weekly full compatibility matrix.`,
    );
    const scheduleComparisons = [...workflow.matchAll(/github\.event\.schedule == '([^']*)'/g)];
    expect(scheduleComparisons.length).toBeGreaterThan(0);
    for (const [, schedule] of scheduleComparisons) {
      expect(schedule).toBe(WEEKLY_COMPATIBILITY_SCHEDULE);
    }
    expect(workflow.match(/- cron:/g)).toHaveLength(1);
    // SM-1548: every lane runs only when the lane plan selects it, and the required job holds each
    // result to that plan. A selected lane must succeed, so a failed or canceled lane fails the
    // check, and a lane that the plan skips passes it only as skipped.
    for (const lane of requiredNeeds?.split(",").map((need) => need.trim()) ?? []) {
      if (lane === "plan" || lane === "") continue;
      expect(workflow).toContain(`    if: fromJSON(needs.plan.outputs.lanes)['${lane}']\n`);
    }
    expect(workflow).toContain("LANES: ${{ needs.plan.outputs.lanes }}");
    expect(workflow).toContain('jq -r .plan.result)" != success');
    expect(workflow).toContain('if .selected == true then .result != "success"');
    expect(workflow).toContain('elif .selected == false then .result != "skipped"');
    expect(workflow).toContain('if [ "$mismatches" != "[]" ]; then');
    expect(workflow).toContain(
      "name: demo and site smoke\n    needs: plan\n    if: fromJSON(needs.plan.outputs.lanes)['demo']",
    );
    expect(workflow.match(/max-parallel: 2/g)).toHaveLength(7);
    expect(workflow).toContain("pnpm --silent exec tsx scripts/ci-matrix.ts");
  });

  it("runs each language suite once per change and every variation weekly", async () => {
    const workflow = await read(".github/workflows/ci.yml");
    const scripts = (await readManifest("package.json")).scripts as Record<string, string>;
    const weekly = `\n        if: github.event.schedule == '${WEEKLY_COMPATIBILITY_SCHEDULE}'`;

    // ADR 0083: a variation of a suite never delays a pull request.
    expect(workflow).toContain(
      `- run: pnpm go:test\n      - run: pnpm go:test:frameworks\n      - run: pnpm go:test:race${weekly}`,
    );
    expect(workflow).toContain(`- run: pnpm rust:test:no-features${weekly}`);
    expect(workflow).toContain(`- run: pnpm go:package-check${weekly}`);
    expect(workflow).toContain(`- run: pnpm rust:package-check${weekly}`);
    // SM-1138: the Ruby package check takes seconds, so every change runs it on the newest Ruby.
    expect(workflow).toMatch(/\n {6}- run: pnpm ruby:package-check\n\n/);
    expect(workflow).not.toContain("pnpm rust:integration");
    expect(workflow).toContain("matrix: ${{ fromJSON(needs.plan.outputs.rust) }}");
    expect(workflow).toContain("matrix: ${{ fromJSON(needs.plan.outputs.ruby) }}");
    expect(workflow).toContain("- run: pnpm ruby:gates");
    expect(scripts["ruby:gates"]).toContain("WORKHORSE_REQUIRE_DATABASE=1 pnpm ruby:test");
    // ADR 0075: the default lockfile tests the Active Job adapter against Rails 8.1 on every change.
    // The Active Job floor gates weekly, and Rails main reports weekly without gating.
    expect(workflow).toContain(
      "BUNDLE_GEMFILE: ${{ github.workspace }}/ruby/gemfiles/rails_8_1.gemfile",
    );
    expect(workflow).toContain(
      "BUNDLE_GEMFILE: ${{ github.workspace }}/ruby/gemfiles/rails_main.gemfile",
    );
    expect(workflow).toMatch(
      /name: Ruby Active Job on Rails main\n(?:    .*\n)*?    continue-on-error: true\n/,
    );
    expect(workflow.match(/- run: pnpm ruby:test:active-job/g)).toHaveLength(2);

    expect(scripts["rust:test"]).toContain("cargo test --workspace --all-features");
    expect(scripts["rust:test:no-features"]).toContain("cargo test --workspace");
    expect(scripts["rust:test:no-features"]).not.toContain("--features");
    expect(scripts["rust:gates"]).toContain("pnpm rust:test");
    // All five language lines are scanned for advisories in the static job, or one line's tree
    // silently stops being checked. A pull request runs the scan of one language only when the
    // plan selects that language, and scripts/ci-lanes.test.ts holds each scan to its lane
    // (SM-1877).
    const staticJob = workflow.slice(
      workflow.indexOf("\n  static:\n"),
      workflow.indexOf("\n  unit:\n"),
    );
    for (const scan of ["npm:vuln", "python:vuln", "go:vuln", "rust:vuln", "ruby:vuln"])
      expect(staticJob).toMatch(new RegExp(`\\n {6}- (?:if: .*\\n {8})?run: pnpm ${scan}\\n`));
  });

  it("exposes each language check through structured package scripts", async () => {
    const scripts = (await readManifest("package.json")).scripts as Record<string, string>;
    const check = scripts.check;
    expect(check).toBeDefined();
    if (!check) throw new Error("package.json has no check script");

    expect(scripts["python:test"]).toContain("pytest python/tests");
    expect(scripts["python:vuln"]).toContain("audit-python-dependencies.sh");
    expect(scripts["go:test"]).toContain("run-go-check.ts test -count=1 ./...");
    expect(scripts["go:test:frameworks"]).toContain(
      "run-go-check.ts --frameworks test -count=1 ./...",
    );
    expect(scripts["go:test:race"]).toContain("run-go-check.ts --all test -count=1 -race ./...");
    for (const script of ["go:lint", "go:vet", "go:vuln"]) {
      expect(scripts[script]).toContain("run-go-check.ts --all");
    }
    expect(scripts["go:vuln"]).toContain("govulncheck");
    expect(scripts["npm:vuln"]).toContain("audit-npm-dependencies.ts");
    expect(scripts["rust:vuln"]).toContain("audit-rust-dependencies.ts");
    expect(scripts["ruby:vuln"]).toContain("audit-ruby-dependencies.ts");
    expect(check).toContain("pnpm npm:vuln");
    expect(check).toContain("pnpm python:vuln");
    expect(check).toContain("pnpm go:vuln");
    expect(check).toContain("pnpm rust:vuln");
    expect(check).toContain("pnpm ruby:vuln");
    expect(check).toContain("pnpm go:test:race");
    expect(check).toContain("pnpm build:verified");
    expect(check.indexOf("pnpm build:verified")).toBeLessThan(check.indexOf("pnpm test"));
  });

  it("runs every governed language's gates in pnpm check", async () => {
    const scripts = (await readManifest("package.json")).scripts as Record<string, string>;
    const reached = reachableScripts(scripts, "check");

    expect(reached).toContain("rust:gates");
    for (const [language, gates] of Object.entries(LANGUAGE_GATES)) {
      const missing = gates.filter((gate) => !reached.has(gate));
      expect({ language, missing }).toEqual({ language, missing: [] });
    }
  });

  // `pnpm check` is the local reproduction of CI's static lane, so a step added to that lane alone
  // passes locally and fails only after a push. `go:sqlc:check` was once that step.
  it("reaches every command of CI's static lane from pnpm check", async () => {
    const scripts = (await readManifest("package.json")).scripts as Record<string, string>;
    const reached = reachableScripts(scripts, "check");
    const ci = await read(".github/workflows/ci.yml");
    const staticLane = /\n  static:\n[\s\S]*?(?=\n\n  \S)/.exec(ci)?.[0] ?? "";
    // pnpm check builds through `build:verified`, which also verifies the dashboard bundle.
    const coveredIndirectly = new Set(["build:runtime:dev", "dashboard-bundle:check"]);
    expect(reached).toContain("build:verified");
    expect(await read("scripts/full-build.ts")).toContain('"--check-dashboard-bundle"');
    // With no `--scan`, `tooling:vuln` runs every scan. Thus pnpm check covers each selection of
    // scans that CI makes.
    expect(reached).toContain("tooling:vuln");

    const runs = [...staticLane.matchAll(/run: pnpm ([\w:-]+)((?: --scan \w+)*)$/gm)];
    // Only `tooling:vuln` takes `--scan`.
    expect(runs.filter((match) => match[2] !== "").map((match) => match[1])).toEqual([
      "tooling:vuln",
    ]);
    const commands = runs.map((match) => match[1]!);
    expect(commands).toContain("go:sqlc:check");
    expect(commands).toContain("tooling:vuln");
    const missing = commands.filter(
      (command) =>
        command !== "install" && !coveredIndirectly.has(command) && !reached.has(command),
    );
    expect(missing).toEqual([]);
  });

  // A database test skips when DATABASE_URL_TEST is missing. The flag turns that skip into a
  // failure, so a lane that loses its database URL cannot report a pass. See SM-1657.
  it.each(["python", "go", "ruby", "jvm", "dotnet"])(
    "requires PostgreSQL in the %s lane",
    async (job) => {
      const ci = await read(".github/workflows/ci.yml");
      const lane = new RegExp(`\\n  ${job}:\\n[\\s\\S]*?(?=\\n\\n  \\S)`).exec(ci)?.[0] ?? "";
      expect(lane).toContain(
        "DATABASE_URL_TEST: postgres://workhorse:workhorse@localhost:5432/workhorse_test\n",
      );
      expect(lane).toContain('WORKHORSE_REQUIRE_DATABASE: "1"');
    },
  );

  it("smoke-tests exactly the declared JS runtimes without claiming them as supported", async () => {
    const workflow = await read(".github/workflows/ci.yml");

    // The lane exercises the round-trip script per runtime; the runtime list in the workflow
    // matrix and the exported constant must agree, or the documentation claims an untested lane.
    expect(workflow).toContain(`runtime: [${SMOKE_TESTED_JS_RUNTIMES.join(", ")}]`);
    expect(workflow).toContain("pnpm test:runtime-smoke:${{ matrix.runtime }}");

    const scripts = (await readManifest("package.json")).scripts as Record<string, string>;
    for (const runtime of SMOKE_TESTED_JS_RUNTIMES) {
      const script = scripts[`test:runtime-smoke:${runtime}`];
      expect(script).toContain(runtime);
      expect(script).toContain("typescript/core/test/runtime-smoke.ts");
    }
  });

  // The main CI run can be older than an advisory. A moderate npm advisory published after that run
  // passes the packed scan, which refuses only high and critical advisories. Thus each release build
  // runs `npm:vuln` again before its tooling scans, and before it builds anything for publication
  // (SM-2114).
  it.each([
    [
      ".github/workflows/release.yml",
      [
        "tsx scripts/check-main-ci-plan.ts",
        "pnpm npm:vuln",
        "pnpm jvm:vuln",
        "pnpm tooling:vuln --scan npm --scan jvm --npm-production-report",
        "pnpm npm:release-check",
      ],
    ],
    [
      ".github/workflows/release-python.yml",
      [
        "tsx scripts/check-main-ci-plan.ts",
        "pnpm npm:vuln",
        "pnpm tooling:vuln --scan npm --scan python --npm-production-report",
        "pnpm python:release-check",
      ],
    ],
  ])("runs a new npm:vuln gate in the build job of %s", async (file, order) => {
    const workflow = await read(file);
    const build = /\n  build:\n[\s\S]*?(?=\n\n  \S)/.exec(workflow)?.[0] ?? "";
    const runs = [...build.matchAll(/^\s+(?:- )?run: (.+)$/gm)].map((match) => match[1]!);
    const steps = order.map((command) => runs.findIndex((run) => run.includes(command)));

    expect(steps).not.toContain(-1);
    expect(steps).toEqual(steps.toSorted((left, right) => left - right));
    // The tooling scan reads the report that `npm:vuln` judged, from the same file.
    const report = '"$RUNNER_TEMP/npm-production-audit.json"';
    expect(runs.filter((run) => run.includes("pnpm npm:vuln"))).toEqual([
      `pnpm npm:vuln --report-file ${report}`,
    ]);
    const tooling = runs.filter((run) => run.includes("pnpm tooling:vuln"));
    expect(tooling).toHaveLength(1);
    expect(tooling[0]?.endsWith(` --npm-production-report ${report}`)).toBe(true);
    // No other job of the workflow runs the gate. The build job runs it once.
    expect(workflow.match(/pnpm npm:vuln/g)).toHaveLength(1);
  });

  it("publishes exact npm tarballs through a focused gate with provenance", async () => {
    const workflow = await read(".github/workflows/release.yml");
    const releaseCheck = await read("scripts/check-npm-release.ts");
    const npmTestConfig = await read("vitest.npm.config.ts");
    const scripts = (await readManifest("package.json")).scripts as Record<string, string>;

    expect(workflow).toContain('tags: ["v*"]');
    expect(workflow).toContain("actions: read");
    expect(workflow).toContain(
      'pnpm --silent exec tsx scripts/check-main-ci-plan.ts "$GITHUB_REPOSITORY" "$GITHUB_SHA"',
    );
    expect(workflow).toContain("DATABASE_URL_TEST_PACKED:");
    expect(workflow).toContain("pnpm npm:release-check");
    expect(workflow).not.toContain("pnpm check");
    expect(workflow).not.toContain("actions/setup-go");
    expect(workflow).not.toContain("astral-sh/setup-uv");
    // The tooling that builds the tarballs runs beside the publishing credentials, so its
    // advisories are judged before the release check builds anything. Without a Python toolchain
    // here, this job runs the npm and JVM scans; release-python.yml and main CI run Python. One
    // step runs both scans, so a finding of the npm scan does not stop the JVM scan.
    const toolingStep =
      '- run: pnpm tooling:vuln --scan npm --scan jvm --npm-production-report "$RUNNER_TEMP/npm-production-audit.json"\n';
    expect(workflow).toContain(toolingStep);
    expect(workflow.match(/run: pnpm tooling:vuln/g)).toHaveLength(1);
    expect(workflow.indexOf(toolingStep)).toBeLessThan(workflow.indexOf("pnpm npm:release-check"));
    // The main CI run can be older than an advisory, so the release job runs `jvm:vuln` again.
    expect(workflow).toContain("- run: pnpm jvm:vuln\n");
    expect(workflow.indexOf("pnpm jvm:vuln")).toBeLessThan(
      workflow.indexOf("pnpm npm:release-check"),
    );
    // One run of the script runs each selected scan, so it reports every failure.
    expect(scripts["tooling:vuln"]).toBe(
      "tsx scripts/with-env.ts tsx scripts/audit-tooling-dependencies.ts",
    );
    expect(scripts.check).toContain("pnpm tooling:vuln &&");
    expect(releaseCheck).toContain('checkRelease("npm", releaseTag(version))');
    expect(releaseCheck).toContain('["sql-catalogues:check:typescript"]');
    expect(scripts["sql-catalogues:check:typescript"]).toContain("--typescript-only");
    expect(releaseCheck).toContain('["dashboard-spec:check"]');
    expect(releaseCheck).toContain('["build:runtime:check-dashboard-bundle"]');
    expect(releaseCheck).toContain('["npm:lint"]');
    expect(releaseCheck).toContain('["npm:typecheck"]');
    expect(releaseCheck).toContain('["npm:test:unit"]');
    expect(scripts["npm:test:unit"]).toContain("vitest.npm.config.ts");
    expect(npmTestConfig).toContain('"scripts/sql-catalogue-python-bindings.test.ts"');
    expect(npmTestConfig).toContain('"scripts/check-attestation-upload.test.ts"');
    expect(npmTestConfig).toContain("...pythonToolchainTestFiles,");
    // Main CI runs the same suite without uv, so a test that spawns it fails the pull request
    // instead of the release. The unit lane runs only the files this scope leaves out, so each
    // unit test runs once per change (ADR 0083).
    const ci = await read(".github/workflows/ci.yml");
    const lane = (name: string) =>
      new RegExp(`\\n  ${name}:\\n[\\s\\S]*?(?=\\n\\n  \\S)`).exec(ci)?.[0];
    const releaseScope = lane("npm-release-scope");
    const unitLane = lane("unit");
    expect(unitLane).toContain("run: pnpm npm:test:python-toolchain");
    expect(unitLane).not.toContain("run: pnpm test:unit");
    expect(unitLane).not.toContain("run: pnpm npm:test:unit");
    expect(scripts["npm:test:python-toolchain"]).toContain("vitest.python-toolchain.config.ts");
    expect(await read("vitest.python-toolchain.config.ts")).toContain(
      "include: pythonToolchainTestFiles",
    );
    // The two lanes split the TypeScript part of `pnpm test:unit`. The python and go lanes run
    // their whole suite, which contains its unit scope, so no lane runs that scope a second time.
    expect(scripts["test:unit"]).toContain("--config vitest.unit.config.ts");
    expect(scripts["test:unit"]).toContain("pnpm python:test:unit && pnpm go:test:unit");
    expect(unitLane).not.toContain("python:test");
    expect(unitLane).not.toContain("go:test");
    expect(unitLane).not.toContain("actions/setup-go");
    expect(lane("python")).toContain("matrix: ${{ fromJSON(needs.plan.outputs.python) }}");
    expect(lane("python")).toContain("- run: pnpm python:test\n        if: matrix.suite == 'sdk'");
    expect(lane("python")).toContain(
      "- run: pnpm python:test:frameworks\n        if: matrix.suite == 'frameworks'",
    );
    expect(scripts["test"]).toContain("pnpm python:test && pnpm python:test:frameworks");
    expect(lane("go")).toMatch(/- run: pnpm go:test$/m);
    for (const [job, suite] of [
      ["go", "go:test:frameworks"],
      ["typescript", "typescript:test:frameworks"],
      ["ruby", "ruby:test:sequel"],
    ] as const) {
      expect(lane(job)).toContain(`- run: pnpm ${suite}`);
      expect(scripts.test).toContain(`pnpm ${suite}`);
    }
    expect(releaseScope).toContain("run: pnpm build:runtime:check-dashboard-bundle");
    expect(releaseScope).toContain("run: pnpm npm:test:unit");
    expect(releaseScope).toContain("if command -v uv; then");
    expect(releaseScope).not.toContain("actions/setup-go");
    expect(releaseScope).not.toContain("astral-sh/setup-uv");
    expect(releaseCheck).toContain("WORKHORSE_NPM_TARBALLS: stagedTarballs");
    expect(releaseCheck).toContain('"pack",');
    // The packed tree is scanned through the one reader that tells an unreachable advisory service
    // apart from an advisory. A bare `pnpm audit` exits non-zero for both, and a release cannot act
    // on that: one answer says stop and fix the tree, the other says wait and re-run.
    const packedTest = await read("typescript/core/test/packed-packages.ts");
    expect(packedTest).toContain("auditPackedTree(auditConsumer)");
    expect(packedTest).not.toContain('"audit",');
    expect(workflow).toContain("needs: build");
    expect(workflow).toContain("environment: npm");
    expect(workflow).toContain("actions/download-artifact");
    expect(workflow).toContain("id-token: write");
    // The publish step is a script rather than a loop, because npm publication cannot be rolled
    // back: this runner's ability to authenticate and every target version are checked before the
    // first write, and a failure partway through names what reached the registry.
    expect(workflow).toContain("run: pnpm npm:publish");
    const publish = await read("scripts/publish-npm.ts");
    expect(scripts["npm:publish"]).toContain("scripts/publish-npm.ts");
    expect(publish).toContain('"publish", "--provenance", "--access", "public", tarball');
    expect(publish).toContain("await preflight(packages)");
    expect(publish).toContain("describeLedger(ledger)");
    // npm publication holds no secret. It authenticates by exchanging the job's OIDC identity,
    // which npm performs from 11.5.1 and Node 22 does not ship. A token in this workflow would be
    // readable by everything the step runs, and there is no longer one to read.
    expect(workflow).not.toContain("NODE_AUTH_TOKEN:");
    // Maven Central has no trusted publishing, so its job is the one that reads secrets. The nuget
    // job reads only the profile name that NuGet/login needs, and no key.
    const withoutCentral =
      workflow.slice(0, workflow.indexOf("\n  maven-central:")) +
      workflow.slice(workflow.indexOf("\n  github-release:"));
    expect(withoutCentral).not.toContain("secrets.");
    expect(publish).toContain("readOidcIdentity(process.env)");
    expect(publish).not.toContain('"whoami"');
    expect(publish).not.toContain('"access", "list", "packages"');
  });

  it("publishes the Rust crate through crates.io trusted publishing on matching tags", async () => {
    const workflow = await read(".github/workflows/release.yml");
    const job = workflow.slice(
      workflow.indexOf("\n  crates-io:"),
      workflow.indexOf("\n  rubygems:"),
    );

    expect(workflow).toContain(
      "- run: pnpm rust:release-check\n        env:\n          DATABASE_URL_TEST: postgres://",
    );
    expect(job).toContain("if: startsWith(github.ref, 'refs/tags/v') && inputs.dry-run != true");
    expect(job).toContain("needs: publish");
    // crates.io mints a token only for the trusted publisher registered on the crate, which names
    // this workflow file and this environment. Renaming either stops publication.
    expect(job).toContain("environment: crates-io");
    expect(job).toContain("id-token: write");
    expect(job).toContain("rust-lang/crates-io-auth-action@");
    expect(job).toContain("CARGO_REGISTRY_TOKEN: ${{ steps.auth.outputs.token }}");
    expect(job).toContain('if [ "v$crate" = "$GITHUB_REF_NAME" ]; then');
    expect(job).toContain("cargo publish --package workhorse --locked");
    expect(job).not.toContain("secrets.");
    // A re-run after a published upload checks crates.io first, and mints no token (SM-1860).
    const check = job.indexOf("node scripts/check-registry-version.ts crates-io workhorse");
    expect(check).toBeGreaterThan(job.indexOf("cargo package --package workhorse --locked"));
    expect(check).toBeLessThan(job.indexOf("rust-lang/crates-io-auth-action@"));
    expect(job.match(/if: steps\.registry\.outputs\.upload == 'true'/g)).toHaveLength(2);
  });

  it("publishes the Ruby gem through RubyGems trusted publishing on matching tags", async () => {
    const workflow = await read(".github/workflows/release.yml");
    const scripts = (await readManifest("package.json")).scripts as Record<string, string>;
    const rakefile = await read("ruby/Rakefile");
    const job = workflow.slice(
      workflow.indexOf("\n  rubygems:"),
      workflow.indexOf("\n  maven-central:"),
    );

    expect(workflow).toContain(
      "- run: pnpm ruby:release-check\n        env:\n          DATABASE_URL_TEST: postgres://",
    );
    expect(scripts["ruby:release-check"]).toBe(
      "pnpm ruby:gates && pnpm ruby:vuln && pnpm ruby:package-check",
    );
    expect(scripts["ruby:package-check"]).toContain("scripts/check-ruby-release.ts");
    expect(job).toContain("if: startsWith(github.ref, 'refs/tags/v') && inputs.dry-run != true");
    expect(job).toContain("needs: publish");
    // RubyGems.org mints a key only for the trusted publisher registered on the gem, which names
    // this workflow file and this environment. Renaming either stops publication.
    expect(job).toContain("environment: rubygems");
    expect(job).toContain("id-token: write");
    expect(job).toContain("contents: read");
    expect(job).not.toContain("contents: write");
    expect(job).toContain('if [ "v$gem" = "$GITHUB_REF_NAME" ]; then');
    expect(job).toContain("uses: rubygems/release-gem@");
    expect(job).toContain("working-directory: ruby");
    expect(job).not.toContain("bundler-cache: true");
    expect(job).not.toContain("secrets.");
    // A re-run after a published upload checks RubyGems.org first (SM-1860).
    const check = job.indexOf(
      "node scripts/check-registry-version.ts rubygems stablemates-workhorse",
    );
    expect(check).toBeGreaterThan(job.indexOf("gem build stablemates-workhorse.gemspec"));
    expect(check).toBeLessThan(job.indexOf("bundle install"));
    expect(job.match(/if: steps\.registry\.outputs\.upload == 'true'/g)).toHaveLength(4);
    // The action signs the gem outside the bundle, with the newest `json` of the system gem home.
    // With json 3 the signer failed, and the action pushed 0.7.1 through 1.0.0 without an
    // attestation. The bundle goes outside the system gem home, and a step loads the signer's
    // trusted root before the push.
    const install = job.indexOf("- name: Install the gem's bundle");
    const signer = job.indexOf("- name: Check that the gem signer loads its trusted root");
    expect(job.slice(install, signer)).toContain(
      'echo "BUNDLE_PATH=$RUNNER_TEMP/bundle" >> "$GITHUB_ENV"',
    );
    expect(signer).toBeGreaterThan(install);
    expect(signer).toBeLessThan(job.indexOf("uses: rubygems/release-gem@"));
    expect(job.slice(signer)).toContain("Sigstore::TrustedRoot.production");
    expect(job).not.toContain("attestations: false");
    // SM-2077: the action's wait step installs the newest Bundler and crashed after a correct
    // upload. The job turns it off and waits for the pushed gem's checksum with the script.
    expect(job).toContain("          await-release: false\n");
    const wait = job.indexOf(
      "node scripts/check-registry-version.ts --wait rubygems stablemates-workhorse",
    );
    expect(wait).toBeGreaterThan(job.indexOf("uses: rubygems/release-gem@"));
    expect(job.slice(wait)).toContain('"ruby/pkg/stablemates-workhorse-$version.gem"');
    // A failed push or a failed wait must fail the job, so github-release does not run.
    expect(job).not.toContain("continue-on-error");
    // The action runs `rake release`, which only Bundler's gem tasks define.
    expect(rakefile).toContain('require "bundler/gem_tasks"');
  });

  // SM-1556: the check writes the Gradle verification metadata from nothing, which takes minutes.
  // Its own job runs it beside the jvm lanes, on every change to a JVM input, and the required check
  // gates on it.
  it("checks the JVM verification metadata on the Java floor in its own gating job", async () => {
    const ci = await read(".github/workflows/ci.yml");
    const lane = (name: string) =>
      new RegExp(`\\n  ${name}:\\n[\\s\\S]*?(?=\\n\\n  \\S)`).exec(ci)?.[0] ?? "";
    const job = lane("jvm-verification-metadata");
    expect(job).toContain("    needs: plan\n");
    expect(job).toContain(
      "    if: fromJSON(needs.plan.outputs.lanes)['jvm-verification-metadata']\n",
    );
    // SM-1877: a pull request runs the job when it changes a file that decides which plugins and
    // libraries Gradle resolves, and not for a change to a JVM source.
    expect(
      planLanes("pull_request", "", ["jvm/workhorse/src/main/java/run/workhorse/Worker.java"]).plan[
        "jvm-verification-metadata"
      ],
    ).toBe(false);
    const files = [
      "jvm/gradle/verification-metadata.xml",
      "jvm/gradle/libs.versions.toml",
      "jvm/build.gradle.kts",
      "jvm/release-consumer/java/gradle/verification-metadata.xml",
    ];
    expect(
      files.filter(
        (file) => !planLanes("pull_request", "", [file]).plan["jvm-verification-metadata"],
      ),
    ).toEqual([]);
    expect(job).toContain(
      "java-version: ${{ fromJSON(needs.plan.outputs.jvm).include[0].java }}\n",
    );
    expect(job).toMatch(/\n {6}- run: pnpm jvm:verification-metadata:check$/);
    expect(job).not.toContain("services:");
    expect(ci.match(/pnpm jvm:verification-metadata:check/g)).toHaveLength(1);
    expect(ci.slice(ci.indexOf("\n  notify:"))).toMatch(/\n {8}jvm-verification-metadata,\n/);
  });

  it("uploads the JVM artifacts to the Central Portal from the protected maven-central environment", async () => {
    const workflow = await read(".github/workflows/release.yml");
    const ci = await read(".github/workflows/ci.yml");
    const scripts = (await readManifest("package.json")).scripts as Record<string, string>;
    const job = workflow.slice(
      workflow.indexOf("\n  maven-central:"),
      workflow.indexOf("\n  nuget:"),
    );
    const steps = job.split(/\n      - /);
    const stepReading = (secret: string) =>
      steps.filter((step) => step.includes(`\${{ secrets.${secret} }}`));

    // The dry run: the build job and the CI floor lane sign with a throwaway key and read no secret.
    expect(workflow).toContain(
      "- run: pnpm jvm:release-check\n        env:\n          DATABASE_URL_TEST: postgres://",
    );
    expect(scripts["jvm:release-check"]).toBe("pnpm jvm:gates && pnpm jvm:package-check");
    expect(scripts["jvm:package-check"]).toContain("scripts/check-jvm-release.ts");
    expect(ci).toContain(
      "- if: matrix.java == fromJSON(needs.plan.outputs.jvm).include[0].java\n        run: pnpm jvm:package-check\n",
    );
    expect(ci).not.toContain("secrets.MAVEN");

    expect(job).toContain("if: startsWith(github.ref, 'refs/tags/v') && inputs.dry-run != true");
    expect(job).toContain("needs: publish");
    expect(job).toContain("environment: maven-central");
    expect(job).toContain("contents: read");
    expect(job).not.toContain("id-token: write");
    expect(job).not.toContain("contents: write");
    // The lockfiles alone decide what runs beside the key and the token.
    expect(job).not.toContain("cache: pnpm");
    expect(job).toContain("cache-disabled: true");
    // A mismatched version publishes nothing. On a match, a missing secret fails the job (SM-1861).
    expect(job).toContain('node scripts/check-release-line.ts maven-central "$GITHUB_REF_NAME"');
    // The job reads exactly the four secrets that SM-1384 creates, each in one step only. The
    // version step learns only whether they exist.
    expect(new Set([...job.matchAll(/secrets\.(\w+)/g)].map((match) => match[1]))).toEqual(
      new Set([
        "MAVEN_CENTRAL_USERNAME",
        "MAVEN_CENTRAL_PASSWORD",
        "MAVEN_SIGNING_KEY",
        "MAVEN_SIGNING_PASSWORD",
      ]),
    );
    const signing = stepReading("MAVEN_SIGNING_KEY");
    expect(signing).toHaveLength(1);
    expect(stepReading("MAVEN_SIGNING_PASSWORD")).toEqual(signing);
    expect(signing[0]).toContain(
      'pnpm jvm:package-check --tag "$GITHUB_REF_NAME" --signing-key environment',
    );
    const upload = stepReading("MAVEN_CENTRAL_USERNAME");
    expect(upload).toHaveLength(1);
    expect(stepReading("MAVEN_CENTRAL_PASSWORD")).toEqual(upload);
    expect(upload[0]).toContain("scripts/upload-maven-central.ts");
    // A re-run after a late publish checks Maven Central at the tag version first (SM-1838).
    expect(upload[0]).toContain('"workhorse-jvm-$GITHUB_REF_NAME" "${GITHUB_REF_NAME#v}"');
    expect(upload[0]).not.toContain("SIGNING");
    // The Portal publishes a valid deployment, and the upload waits for PUBLISHED (SM-1837).
    const uploadScript = await read("scripts/upload-maven-central.ts");
    expect(uploadScript).toContain('publishingType: "AUTOMATIC"');
    expect(workflow.slice(workflow.indexOf("\n  github-release:"))).toMatch(
      /needs: \[[^\]]*\bmaven-central\b[^\]]*\]/,
    );
  });

  it("publishes the .NET packages from the protected nuget environment on each v* tag", async () => {
    const workflow = await read(".github/workflows/release.yml");
    const ci = await read(".github/workflows/ci.yml");
    const scripts = (await readManifest("package.json")).scripts as Record<string, string>;
    const job = workflow.slice(
      workflow.indexOf("\n  nuget:"),
      workflow.indexOf("\n  github-release:"),
    );
    const steps = job.split(/\n      - /);
    const release = workflow.slice(workflow.indexOf("\n  github-release:"));

    // The dry run: the CI .NET lane packs, checks, and runs the consumer, and reads no secret.
    // The release build job runs the full .NET release check before npm publishes.
    expect(scripts["dotnet:package-check"]).toContain("scripts/check-dotnet-release.ts");
    expect(workflow).toContain(
      "- run: pnpm dotnet:release-check\n        env:\n          DATABASE_URL_TEST: postgres://",
    );
    expect(ci).toContain(
      "- if: matrix.runtime == 'sdk' && matrix.postgres == fromJSON(needs.plan.outputs.dotnet).include[0].postgres\n        run: pnpm dotnet:package-check\n",
    );
    expect(ci).not.toContain("secrets.NUGET");
    expect(ci).not.toContain("NuGet/login");

    // The job runs on each v* tag that is not a dry run, and github-release waits for it.
    expect(job).toContain(
      "\n    if: startsWith(github.ref, 'refs/tags/v') && inputs.dry-run != true\n",
    );
    expect(job).not.toContain("false &&");
    expect(release).toMatch(/needs: \[[^\]]*\bnuget\b/);
    expect(workflow.replaceAll(/^\s*#.*$/gm, "").match(/dotnet nuget push/g)).toHaveLength(1);
    expect(workflow.replaceAll(/^\s*#.*$/gm, "").match(/NuGet\/login@/g)).toHaveLength(1);

    expect(job).toContain("needs: publish");
    expect(job).toContain("environment: nuget");
    expect(job).toContain("id-token: write");
    expect(job).toContain("contents: read");
    expect(job).not.toContain("contents: write");
    expect(job).not.toContain("cache: pnpm");
    // A mismatched version publishes nothing. On a match, a missing secret fails the job (SM-1861).
    expect(job).toContain('node scripts/check-release-line.ts nuget "$GITHUB_REF_NAME"');
    expect(job).toContain(
      'pnpm dotnet:package-check --tag "$GITHUB_REF_NAME" --output "$RUNNER_TEMP/nuget"',
    );
    // The job reads one secret, the profile name of SM-1441, and passes it only to NuGet/login.
    // Only the push step receives the one-hour key.
    expect(new Set([...job.matchAll(/secrets\.(\w+)/g)].map((match) => match[1]))).toEqual(
      new Set(["NUGET_USER"]),
    );
    const login = steps.filter((step) => step.includes("uses: NuGet/login@"));
    expect(login).toHaveLength(1);
    expect(login[0]).toContain("user: ${{ secrets.NUGET_USER }}");
    const key = steps.filter((step) => step.includes("steps.login.outputs.NUGET_API_KEY"));
    expect(key).toHaveLength(1);
    expect(key[0]).toContain("dotnet nuget push");
    expect(key[0]).toContain("--skip-duplicate");
    expect(key[0]).not.toContain("pnpm");
  });

  it("announces the GitHub release only after every registry on the v* tag succeeds", async () => {
    const workflow = await read(".github/workflows/release.yml");
    const job = workflow.slice(workflow.indexOf("\n  github-release:"));
    const registries = [
      workflow.slice(workflow.indexOf("\n  crates-io:"), workflow.indexOf("\n  rubygems:")),
      workflow.slice(workflow.indexOf("\n  rubygems:"), workflow.indexOf("\n  maven-central:")),
    ];
    const gated = [
      workflow.slice(workflow.indexOf("\n  maven-central:"), workflow.indexOf("\n  nuget:")),
      workflow.slice(workflow.indexOf("\n  nuget:"), workflow.indexOf("\n  github-release:")),
    ];

    expect(job).toContain("needs: [publish, crates-io, rubygems, maven-central, nuget]");
    expect(job).toContain("if: startsWith(github.ref, 'refs/tags/v') && inputs.dry-run != true");
    // A registry job whose version differs from the tag must still succeed, or the release never
    // appears. scripts/check-release-line.test.ts holds the Maven Central and nuget.org jobs to it.
    for (const registry of registries) {
      expect(registry).toContain('echo "publish=false" >> "$GITHUB_OUTPUT"');
      expect(registry).not.toContain("exit 1");
    }
    for (const registry of gated) {
      expect(registry).toContain("node scripts/check-release-line.ts");
      expect(registry).not.toContain("exit 1");
    }
  });

  it("publishes Python distributions from a checked, versioned tag", async () => {
    const workflow = await read(".github/workflows/release-python.yml");
    const releaseCheck = await read("scripts/check-python-release.ts");

    expect(workflow).toContain('tags: ["python/v*"]');
    expect(workflow).toContain("actions: read");
    expect(workflow).toContain(
      'pnpm --silent exec tsx scripts/check-main-ci-plan.ts "$GITHUB_REPOSITORY" "$GITHUB_SHA"',
    );
    expect(workflow).toContain("DATABASE_URL_TEST:");
    expect(workflow).toContain("pnpm python:release-check");
    expect(workflow).not.toContain("pnpm check");
    expect(workflow).not.toContain("actions/setup-go");
    expect(workflow).not.toContain("DATABASE_URL_TEST_PACKED");
    // Main CI judges the Rust gates on this commit, and release.yml runs the Rust release check
    // before the crate publishes. Running it here again only exposed PyPI to Rust test flakes.
    // Comments may name the Rust check to explain its absence, so only the steps are searched,
    // whether a step writes its command on one line or in a block.
    const steps = workflow.replaceAll(/^\s*#.*$/gm, "");
    expect(steps).not.toContain("pnpm rust:");
    expect(steps).not.toContain("cargo");
    expect(steps).not.toMatch(/rust-?toolchain|rustup/);
    expect(releaseCheck).toContain('checkRelease("python", releaseTag(version))');
    expect(releaseCheck).toContain('["dashboard-bundle:check"]');
    expect(releaseCheck).toContain('["python:format:check"]');
    expect(releaseCheck).toContain('["python:lint"]');
    expect(releaseCheck).toContain('["python:vuln"]');
    expect(releaseCheck).toContain('["python:typecheck"]');
    expect(releaseCheck).toContain('["python:test"]');
    expect(releaseCheck).toContain("WORKHORSE_PYTHON_DISTRIBUTIONS: stagedDistributions");
    expect(releaseCheck).toContain('["build", "--project", "python", "--out-dir"');
    expect(workflow).toContain("needs: build");
    expect(workflow).toContain("environment: pypi");
    expect(workflow).toContain("id-token: write");
    // That an attestation covers the distributions before they publish is the claim here. The
    // action's version is Dependabot's to move, and the pinning test below proves the pin itself.
    const attest = workflow.match(/astral-sh\/attest-action@[0-9a-f]{40}/);
    const publish = "uv publish --trusted-publishing always python/dist/*";
    expect(attest).not.toBeNull();
    expect(workflow).toContain("paths: python/dist/*");
    expect(workflow).toContain(publish);
    expect(workflow).not.toContain("python/dist/*.whl python/dist/*.tar.gz");
    expect(attest!.index).toBeLessThan(workflow.indexOf(publish));
  });

  it("creates Go module tags only after the release check and full repository gate", async () => {
    const script = await read("scripts/release-go.sh");

    const releaseCheck = script.indexOf('pnpm go:release-check "$version"');
    expect(releaseCheck).toBeGreaterThan(-1);
    // The candidate guards refuse a wrong HEAD before the long checks start.
    for (const guard of ["git merge-base --is-ancestor", '"python/v$python_version"']) {
      expect(script.indexOf(guard)).toBeGreaterThan(-1);
      expect(script.indexOf(guard)).toBeLessThan(releaseCheck);
    }
    expect(releaseCheck).toBeLessThan(script.indexOf("pnpm check"));
    expect(script.indexOf("pnpm check")).toBeLessThan(script.indexOf('git tag --annotate "$tag"'));
    expect(script).toContain("pnpm db:reset:test");
    expect(script).toContain("pnpm db:reset:test-packed");
    expect(script).toContain("git diff --quiet");
    expect(script).toContain('git push origin "$tag"');
  });

  it("installs the non-Node toolchains before static and release checks", async () => {
    const ci = await read(".github/workflows/ci.yml");
    // Which action installs each toolchain is the claim here. Its version is Dependabot's to
    // move, and the pinning test below proves the pin itself, so neither belongs in this one.
    expect(ci).toMatch(/actions\/setup-go@[0-9a-f]{40}/);
    expect(ci).toContain("go-version-file: go/go.mod");
    // setup-go keys its module cache on a go.sum at the repository root unless told otherwise.
    // This module keeps it under go/, so a step without the path never restores the cache.
    const goSetups = [
      ...ci.matchAll(/uses: actions\/setup-go@\S+.*\n {8}with:\n((?: {10}.*\n)+)/g),
    ];
    expect(goSetups).toHaveLength(ci.match(/uses: actions\/setup-go@/g)?.length ?? 0);
    expect(goSetups.length).toBeGreaterThan(0);
    for (const [, inputs] of goSetups) {
      expect(inputs).toContain("cache-dependency-path: go/go.sum");
    }
    expect(ci).toMatch(/astral-sh\/setup-uv@[0-9a-f]{40}/);

    const npmRelease = await read(".github/workflows/release.yml");
    expect(npmRelease).not.toContain("actions/setup-go");
    expect(npmRelease).not.toContain("astral-sh/setup-uv");

    const pythonRelease = await read(".github/workflows/release-python.yml");
    expect(pythonRelease).toMatch(/astral-sh\/setup-uv@[0-9a-f]{40}/);
    expect(pythonRelease).not.toContain("actions/setup-go");
    // The PyPI build runs no Gradle, so it runs the npm and Python scans of the tooling lane, in one
    // step. Thus a finding of the npm scan does not stop the Python scan.
    const pythonTooling =
      '- run: pnpm tooling:vuln --scan npm --scan python --npm-production-report "$RUNNER_TEMP/npm-production-audit.json"\n';
    expect(pythonRelease).toContain(pythonTooling);
    expect(pythonRelease.match(/run: pnpm tooling:vuln/g)).toHaveLength(1);
    expect(pythonRelease.indexOf(pythonTooling)).toBeLessThan(
      pythonRelease.indexOf("pnpm python:release-check"),
    );
    expect(pythonRelease).not.toContain("pnpm jvm:vuln");
    // The JVM scan needs Gradle and Java, which the static task sets up only in the jvm lane. With
    // the jvm lane, one step runs all three scans. Without it, one step runs the npm and Python scans.
    const lane = "fromJSON(needs.plan.outputs.lanes)['jvm']";
    expect(ci).toContain(`- if: ${lane}\n        run: pnpm tooling:vuln\n`);
    expect(ci).toContain(
      `- if: \${{ !${lane} }}\n        run: pnpm tooling:vuln --scan npm --scan python\n`,
    );
    expect(ci.match(/run: pnpm tooling:vuln/g)).toHaveLength(2);
    // uv.lock does not pin the build backend, so an editable build would pick the newest hatchling
    // rather than the one the tooling lane audits, unless every job that runs uv names the pin.
    const constraint = "UV_BUILD_CONSTRAINT: ${{ github.workspace }}/python/build-constraints.txt";
    expect(ci).toContain(`\n  ${constraint}\n`);
    expect(pythonRelease).toContain(`\n  ${constraint}\n`);
  });

  // A tag push and a manual run for the same tag must not publish side by side, and cancelling a
  // run part-way through a publish could leave a registry holding half a release.
  it("serializes each release workflow per ref without cancelling a run in progress", async () => {
    for (const name of ["release", "release-python"]) {
      const workflow = await read(`.github/workflows/${name}.yml`);
      expect(`${name}.yml\n${workflow}`).toContain(
        "\nconcurrency:\n  group: release-${{ github.workflow }}-${{ github.ref }}\n  cancel-in-progress: false\n",
      );
    }
  });

  // A tag is a pointer its owner can move, so a workflow that names one lets whoever controls that
  // tag decide what runs against the release credentials. Only a commit SHA fixes that. The
  // trailing version comment is what Dependabot reads to propose the next SHA, so a pin without
  // one stops receiving updates and is as much a failure as no pin at all.
  it("pins every workflow action to a commit SHA carrying its version", async () => {
    const workflows = ["benchmark", "ci", "release", "release-python"];
    for (const name of workflows) {
      const workflow = await read(`.github/workflows/${name}.yml`);
      const references = [...workflow.matchAll(/uses: (\S+)(.*)$/gm)];
      expect(references.length).toBeGreaterThan(0);
      for (const [, reference, trailer] of references) {
        expect(`${name}.yml: ${reference}`).toMatch(/@[0-9a-f]{40}$/);
        expect(`${name}.yml: ${reference}${trailer}`).toMatch(/ # v\d/);
      }
    }
  });

  // Mantine ships one version across its packages, so a lone `@mantine/core` bump cannot build.
  // OpenTelemetry JS releases its API and SDK packages as one line with narrow peer ranges, so a
  // lone `@opentelemetry/*` bump cannot install cleanly. A group exists for each to carry its
  // packages together. Dependabot assigns a dependency to the most specific group that matches it,
  // so the broader `npm` group claims every such package unless it excludes it, and the narrower
  // group silently stops existing. Nothing in a passing CI run reports that, so the exclusions are
  // asserted here instead.
  it("keeps the Mantine and OpenTelemetry groups reachable in the Dependabot configuration", async () => {
    const dependabot = await read(".github/dependabot.yml");

    expect(dependabot).toMatch(/ {6}mantine:\n {8}patterns: \["@mantine\/\*"\]/);
    expect(dependabot).toMatch(/ {6}opentelemetry:\n {8}patterns: \["@opentelemetry\/\*"\]/);
    const heading = "      npm:\n";
    const start = dependabot.indexOf(heading);
    expect(start).toBeGreaterThan(-1);
    const rules = dependabot.slice(start + heading.length);
    const next = rules.search(/^ {0,6}\S/m);
    expect(`npm rules: ${next === -1 ? rules : rules.slice(0, next)}`).toContain(
      'exclude-patterns: ["@mantine/*", "@opentelemetry/*"]',
    );
  });

  // Dependabot validates `.github/dependabot.yml` only after it lands on `main`, and it rejects the
  // whole file for one unsupported key. Then no ecosystem gets a version update, and no check on a
  // pull request reports it. `github-actions` and `docker` versions are not semantic versions, so
  // their cooldown accepts only `default-days`. SM-1839 set `semver-major-days` on both.
  it("sets only the cooldown keys each Dependabot ecosystem supports", async () => {
    const dependabot = await read(".github/dependabot.yml");
    const entries = dependabot.split(/^ {2}- package-ecosystem: /m).slice(1);
    const ecosystems = entries.map((entry) => entry.slice(0, entry.indexOf("\n")));
    expect(ecosystems).toEqual(expect.arrayContaining(["github-actions", "docker"]));
    for (const entry of entries) {
      const ecosystem = entry.slice(0, entry.indexOf("\n"));
      if (ecosystem !== "github-actions" && ecosystem !== "docker") continue;
      expect(`${ecosystem}: ${entry}`).not.toMatch(/^ {6}semver-\w+-days:/m);
    }
  });

  // Each line that `pnpm check` scans for advisories also receives Dependabot's monthly updates, so
  // a reported advisory arrives with a pull request that fixes it.
  it("updates every scanned language line through Dependabot", async () => {
    const rubyLockfiles = await rubyFrameworkLockfiles(path.join(repository, "ruby"));
    const { updates } = parseYaml(await read(".github/dependabot.yml")) as {
      updates: { "package-ecosystem": string; directory?: string; directories?: string[] }[];
    };
    for (const [ecosystem, expected] of Object.entries({
      npm: ["/", "/typescript/frameworks"],
      uv: ["/python", ...pythonFrameworkProjects.map((project) => `/${project}`)],
      gomod: ["/go", ...goFrameworkModules.map((module) => `/${module}`)],
      bundler: ["/ruby", ...rubyLockfiles.map((file) => `/ruby/${path.posix.dirname(file)}`)],
      cargo: ["/"],
      gradle: ["/jvm"],
      nuget: ["/dotnet"],
    })) {
      const directories = updates
        .filter((entry) => entry["package-ecosystem"] === ecosystem)
        .flatMap((entry) => entry.directories ?? [entry.directory]);
      expect.soft(directories, ecosystem).toEqual(expect.arrayContaining(expected));
    }
  });

  it("installs a PostgreSQL client that matches the npm release service", async () => {
    const npmRelease = await read(".github/workflows/release.yml");
    expect(npmRelease).toContain("image: postgres:18-alpine");
    expect(npmRelease).toContain(
      "DATABASE_URL_TEST_PACKED: postgres://workhorse:workhorse@localhost:5432/workhorse_test_packed",
    );
    expect(npmRelease).not.toContain("DATABASE_URL_PRIMARY");
    expect(npmRelease).toContain("postgresql-client-18");
    expect(npmRelease).toContain("/usr/lib/postgresql/18/bin");

    // The Python tests create their databases through psycopg, so that release needs the service
    // but no client binaries.
    const pythonRelease = await read(".github/workflows/release-python.yml");
    expect(pythonRelease).toContain("image: postgres:18-alpine");
    expect(pythonRelease).toContain(
      "DATABASE_URL_TEST: postgres://workhorse:workhorse@localhost:5432/workhorse_test",
    );
    expect(pythonRelease).not.toContain("postgresql-client");
  });

  it("benchmarks weekly on a supported PostgreSQL major under an explicit timeout", async () => {
    const workflow = await read(".github/workflows/benchmark.yml");
    const manifest = await readManifest("package.json");
    const scripts = manifest.scripts as Record<string, string>;

    // Without a ceiling a hung scenario occupies a runner for GitHub's six-hour default, so the
    // timeout is part of the contract rather than a tuning detail.
    expect(workflow).toMatch(/^\s*timeout-minutes: \d+$/m);
    expect(workflow).not.toMatch(/^  push:/m);
    expect(workflow).toContain('cron: "17 6 * * 0"');
    expect(workflow).toContain("workflow_dispatch:");
    expect(workflow).toContain("--profile smoke");
    expect(workflow).toContain("--output");
    expect(workflow).toContain("actions/upload-artifact");
    expect(scripts.benchmark).toContain("--conditions=workhorse-source");

    const image = /image: postgres:(\d+)-alpine/.exec(workflow);
    expect(SUPPORTED_POSTGRES_MAJORS).toContain(Number(image?.[1]));
  });
});

describe("documentation", () => {
  it("keeps the exact matrix in the reference and links guides to it", async () => {
    const [
      compatibility,
      sitePage,
      installation,
      readme,
      coreReadme,
      goReadme,
      pythonReadme,
      goMod,
      manifest,
    ] = await Promise.all([
      read("docs/compatibility.md"),
      read("site/content/docs/compatibility.mdx"),
      read("site/content/docs/installation.mdx"),
      read("README.md"),
      read("typescript/core/README.md"),
      read("go/README.md"),
      read("python/README.md"),
      read("go/go.mod"),
      readSupportManifest(),
    ]);
    const claimed = `${SUPPORTED_POSTGRES_MAJORS.join(", ")}`;
    const claimedNodeMajors = SUPPORTED_NODE_MAJORS.join(", ");
    const supportTable = markdownTable(compatibility, "## Supported versions");
    const goMinimum = manifest.support.go.minimum.replace(/\.0$/, "");
    const pythonTested = manifest.support.python.tested;
    const pgxVersion = goMod
      .split("\n")
      .find((line) => line.startsWith("require github.com/jackc/pgx/v5 "))
      ?.split(" ")
      .at(-1);
    // The published page carries the same four rows as the reference rather than deferring to it,
    // because a reader deciding whether to adopt should not have to open a Markdown file on GitHub
    // to learn whether their Python version is supported. Both tables are asserted from the same
    // expectation, so the two layers cannot state different numbers.
    const siteTable = markdownTable(sitePage, "## The tested matrix");
    // The End of life column is what gives ADR 0058's notice somewhere to appear before the minor
    // that drops a version, rather than in the changelog that already dropped it. Deriving each
    // cell from support.json is what stops a published date from outliving the recorded one.
    const expectedSupport = {
      Go: {
        Supported: `${goMinimum} and newer`,
        Minimum: goMinimum,
        "End of life": "No date; Go supports its two most recent releases",
      },
      "Node.js": {
        Supported: claimedNodeMajors,
        Minimum: String(manifest.support.node.minimum),
        "End of life": endOfLifeCell(manifest.support.node.endOfLife),
      },
      PostgreSQL: {
        Supported: claimed,
        Minimum: String(manifest.support.postgres.minimum),
        "End of life": endOfLifeCell(manifest.support.postgres.endOfLife),
      },
      Python: {
        Supported: `${pythonTested[0]}–${pythonTested.at(-1)}`,
        Minimum: manifest.support.python.minimum,
        "End of life": endOfLifeCell(manifest.support.python.endOfLife),
      },
      Ruby: {
        Supported: manifest.support.ruby.tested.join(", "),
        Minimum: manifest.support.ruby.minimum,
        "End of life": endOfLifeCell(manifest.support.ruby.endOfLife),
      },
      "Active Job": {
        Supported: manifest.support.activejob.tested.join(", "),
        Minimum: manifest.support.activejob.minimum,
        "End of life": endOfLifeCell(manifest.support.activejob.endOfLife),
      },
      Java: {
        Supported: manifest.support.java.tested.join(", "),
        Minimum: String(manifest.support.java.minimum),
        "End of life": endOfLifeCell(manifest.support.java.endOfLife),
      },
      Kotlin: {
        Supported: `${manifest.support.kotlin.minimum} and newer`,
        Minimum: manifest.support.kotlin.minimum,
        "End of life": "No date; the Kotlin compiler drops a language version",
      },
      "Spring Boot": {
        Supported: manifest.support["spring-boot"].tested.join(", "),
        Minimum: manifest.support["spring-boot"].minimum,
        "End of life": endOfLifeCell(manifest.support["spring-boot"].endOfLife),
      },
      PgJDBC: {
        Supported: `${manifest.support.pgjdbc.minimum} and newer`,
        Minimum: manifest.support.pgjdbc.minimum,
        "End of life": "No date; the dependency range rule applies",
      },
      ".NET": {
        Supported: manifest.support.dotnet.tested.join(", "),
        Minimum: String(manifest.support.dotnet.minimum),
        "End of life": endOfLifeCell(manifest.support.dotnet.endOfLife),
      },
      Npgsql: {
        Supported: `${manifest.support.npgsql.minimum} and newer`,
        Minimum: manifest.support.npgsql.minimum,
        "End of life": "No date; the dependency range rule applies",
      },
      "EF Core": {
        Supported: manifest.support.efcore.tested.join(", "),
        Minimum: manifest.support.efcore.minimum,
        "End of life": endOfLifeCell(manifest.support.efcore.endOfLife),
      },
      "ASP.NET Core": {
        Supported: manifest.support.aspnetcore.tested.join(", "),
        Minimum: String(manifest.support.aspnetcore.minimum),
        "End of life": endOfLifeCell(manifest.support.aspnetcore.endOfLife),
      },
    } satisfies Record<string, { Supported: string; Minimum: string; "End of life": string }>;
    for (const [runtime, cells] of Object.entries(expectedSupport)) {
      expect(supportTable[runtime]).toMatchObject(cells);
      expect(siteTable[runtime]).toMatchObject(cells);
    }
    expect(supportTable.Go).toMatchObject({
      Notes: `pgx ${pgxVersion} is the minimum and the tested version.`,
    });
    expect(supportTable.Java?.Notes).toContain(`\`--release ${manifest.support.java.minimum}\``);
    expect(supportTable[".NET"]?.Notes).toContain(`\`net${manifest.support.dotnet.minimum}.0\``);
    expect(supportTable.Kotlin?.Notes).toContain(
      `language and API version ${manifest.support.kotlin.minimum}`,
    );
    const servletFloor = /^jakarta-servlet = "(\d+\.\d+)\.\d+"$/m.exec(
      await read("jvm/gradle/libs.versions.toml"),
    )?.[1];
    expect(servletFloor).toBeDefined();
    expect(collapseWhitespace(compatibility)).toContain(
      `Its floor is Jakarta Servlet ${servletFloor}.`,
    );
    for (const sdkReadme of [coreReadme, pythonReadme, goReadme]) {
      const sections = [
        "## Install",
        "## Run one task",
        "## Package boundary",
        "## Next",
        "## License",
      ];
      const positions = sections.map((section) => sdkReadme.indexOf(section));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect(positions).toEqual(positions.toSorted((left, right) => left - right));
    }
    const postgresRange = `${manifest.support.postgres.tested[0]} through ${manifest.support.postgres.tested.at(-1)}`;
    expect(coreReadme).toContain(
      `Requires Node.js ${SUPPORTED_NODE_MAJORS.join(" or ")} and PostgreSQL ${postgresRange}.`,
    );
    expect(goReadme).toContain(
      `Requires Go ${goMinimum} or newer and PostgreSQL ${postgresRange}. pgx ${pgxVersion} is the minimum and the tested version.`,
    );
    expect(goReadme).not.toContain("go/vX.Y.Z");
    expect(pythonReadme).toContain(
      `Requires Python ${pythonTested[0]} through ${pythonTested.at(-1)} and PostgreSQL ${postgresRange}.`,
    );
    expect(pythonReadme).not.toContain("Psycopg 3.3 through the next major");
    expect(pythonReadme).not.toContain("asyncpg 0.31 through the next major");
    // An SDK without a native schema runner installs the schema with the Node.js CLI, so its README
    // is the one place outside Compatibility that states the deployment machine's Node floor. An
    // SDK with a native runner states that its runner needs no Node.js, and that only the status
    // and contract commands need the Node.js CLI. Deriving the sentences here keeps that number
    // from drifting when support.json raises the floor.
    const deploymentNodeFloor = `The machine that runs that deployment step needs Node.js ${MINIMUM_NODE_MAJOR} or newer.`;
    const nativeRunnerNeedsNoNode =
      "`workhorse-schema install` and `workhorse-schema migrate` need no Node.js.";
    const nodeOnlySchemaCommands = `Only \`workhorse schema status\` and \`workhorse schema contract\` need the Node.js CLI, which needs Node.js ${MINIMUM_NODE_MAJOR} or newer.`;
    for (const [sdk, file] of Object.entries(SDK_READMES) as [keyof typeof SDK_READMES, string][]) {
      const sdkReadme = collapseWhitespace(await read(file));
      const sentences = SDKS_WITH_A_NATIVE_SCHEMA_RUNNER.has(sdk)
        ? {
            present: [nativeRunnerNeedsNoNode, nodeOnlySchemaCommands],
            absent: deploymentNodeFloor,
          }
        : { present: [deploymentNodeFloor], absent: nativeRunnerNeedsNoNode };
      expect({
        [file]: sentences.present.filter((sentence) => !sdkReadme.includes(sentence)),
      }).toEqual({ [file]: [] });
      expect({ [file]: sdkReadme.includes(sentences.absent) }).toEqual({ [file]: false });
    }
    expect(sitePage).toContain(
      "https://github.com/stablemates/workhorse/blob/main/docs/compatibility.md",
    );
    expect(installation).toContain("[Compatibility](/docs/compatibility)");
    // The runtime names come from the manifest's own keys, so a newly supported runtime fails here
    // until it is given a row on both tables and brought under the restatement rule below.
    expect(Object.keys(RUNTIME_NAMES).toSorted()).toEqual(Object.keys(manifest.support).toSorted());
    expect(Object.keys(expectedSupport).toSorted()).toEqual(
      Object.values(RUNTIME_NAMES).toSorted(),
    );
    // Every version on Compatibility belongs to its table, where the assertions above hold it to
    // support.json. Prose on that page evades those assertions, which is how "Node.js 22 and 24
    // with PostgreSQL 15, 16, 17, and 18" outlived the matrix it restated, so the shape is
    // forbidden outside the table rather than any particular value. Installation carries the same
    // rule throughout, because it links to Compatibility instead of restating a floor.
    const sitePageProse = sitePage
      .split("\n")
      .filter((line) => !line.startsWith("|"))
      .join("\n");
    for (const name of Object.values(RUNTIME_NAMES)) {
      const restatement = new RegExp(`${name.replaceAll(".", "\\.")}\\s\\d`);
      expect(installation).not.toMatch(restatement);
      expect(sitePageProse).not.toMatch(restatement);
    }
    // The model is a floor with no ceiling inside a major line, so the page must not promise the
    // exact match or the refusal of a newer schema that ADR 0053 replaced.
    expect(sitePage).not.toMatch(/schema must agree exactly|exact-match schema/);
    expect(sitePage).not.toContain("or newer schemas");
    // Schema tooling ships only in the TypeScript package, and the page that states the support
    // boundary is where a Python or Go reader learns their deployment machine needs Node.js.
    expect(sitePage).toContain("## Schema tooling ships in the TypeScript package");
    for (const entrypoint of [
      "assertSchemaCompatible",
      "assert_schema_compatible",
      "AssertSchemaCompatible",
    ]) {
      expect(sitePage).toContain(entrypoint);
    }
    // The repository is public and its workflows run. A page that says otherwise tells a reader
    // the release paths they can see running are forbidden to run.
    expect(sitePage).not.toContain("while the repository is private");
    // The smoke tier is a weaker claim than support, and both layers must state it as such: the
    // reference names each runtime's tier section, and the site page describes it without pinning
    // versions it does not test.
    for (const runtime of SMOKE_TESTED_JS_RUNTIMES) {
      expect(compatibility.toLowerCase()).toContain(runtime);
      expect(sitePage.toLowerCase()).toContain(runtime);
    }
    expect(compatibility).toContain("## JS runtime smoke tier");
    expect(sitePage).toContain("smoke-tested tier, not support");
    expect(readme).toContain("[Compatibility](docs/compatibility.md)");
    expect(readme).not.toContain(`PostgreSQL **${MINIMUM_POSTGRES_MAJOR} or newer**`);
    expect(readme).not.toContain(`Node.js **>= ${MINIMUM_NODE_MAJOR}**`);
    expect(readme).not.toContain("mise install");
  });

  it("documents the released version in the changelog", async () => {
    const [changelog, manifest] = await Promise.all([
      read("CHANGELOG.md"),
      readManifest("typescript/core/package.json"),
    ]);
    expect(changelog).toContain(`## ${String(manifest.version)} `);
  });
});

describe("describePostgresSupport", () => {
  it("decodes a server_version_num into its major", () => {
    expect(describePostgresSupport(150_004, "15.4").major).toBe(15);
    expect(describePostgresSupport(180_000, "18.0").major).toBe(18);
  });

  it("rejects a server below the minimum", () => {
    const support = describePostgresSupport((MINIMUM_POSTGRES_MAJOR - 1) * 10_000, "old");
    expect(support.supported).toBe(false);
    expect(support.tested).toBe(false);
  });

  it("accepts a server newer than the tested set without claiming coverage", () => {
    const newest = SUPPORTED_POSTGRES_MAJORS.at(-1)!;
    const support = describePostgresSupport((newest + 1) * 10_000, "future");
    expect(support.supported).toBe(true);
    expect(support.tested).toBe(false);
  });

  it("reports a tested major as covered", () => {
    for (const major of SUPPORTED_POSTGRES_MAJORS) {
      const support = describePostgresSupport(major * 10_000 + 3, `${major}.3`);
      expect(support).toMatchObject({ major, supported: true, tested: true });
    }
  });
});
