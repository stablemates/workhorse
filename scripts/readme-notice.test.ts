import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { publishedPackages, repositoryRoot } from "./packages.js";
import {
  compatibilityNotice,
  hasCutoverException,
  hasReadmeCutoverNotice,
  offlineUpgradeSteps,
  hasRetiredLabel,
  hasAnyStabilityNotice,
  prose,
  semverNotice,
} from "./readme-notice.js";

/** The release this repository cuts next: one version on every registry from one commit. */
const releaseVersion = "1.5.0";
const releaseDate = "2026-12-18";
/** From 1.0.0 a peer range covers the major line, as `scripts/check-release.ts` requires. */
const corePeerRange = ">=1.0.0 <2.0.0";

/** The published beta. Its entries stay in the changelogs as history and must keep their facts. */
const betaNpmVersion = "0.1.0-beta.2";
const betaPythonVersion = "0.1.0b3";
const betaGoVersion = "0.1.0-beta.1";
const betaPublicationDate = "2026-09-01";
const npmSourceCommit = "856cdcf354aa83a3acf8ee67043145adb9c99e09";
const pythonSourceCommit = "663c526805746786f12b3be3e151e8ce06c80057";
const goSourceCommit = "dbd5437362930f712157ffcc72c3296e971e4f5a";

interface SupportManifest {
  readonly support: {
    readonly go: { readonly minimum: string };
    readonly node: { readonly minimum: number };
    readonly postgres: { readonly minimum: number };
    readonly python: { readonly minimum: string };
  };
}

async function read(relativePath: string): Promise<string> {
  return readFile(path.join(repositoryRoot, relativePath), "utf8");
}

/** One `## version — date` entry of a changelog, up to the next `##` heading. */
function changelogEntry(changelog: string, version: string, date: string): string {
  const heading = `## ${version} — ${date}`;
  const start = changelog.indexOf(heading);
  expect(start).toBeGreaterThan(-1);
  const body = changelog.slice(start + heading.length);
  const next = body.search(/^## /m);
  return next === -1 ? body : body.slice(0, next);
}

describe("the 1.5.0 release", () => {
  it("carries the plain version and peer range in every published manifest", async () => {
    for (const entry of await publishedPackages()) {
      const manifest = JSON.parse(await read(entry.manifest)) as {
        description?: string;
        peerDependencies?: Record<string, string>;
        version?: string;
      };
      expect(manifest.version).toBe(releaseVersion);
      // At 1.0.0 the public beta label retires, and "stable" is the absence of a qualifier.
      expect(hasRetiredLabel(manifest.description ?? "")).toBe(false);
      const workhorsePeer = manifest.peerDependencies?.["@stablemates/workhorse"];
      expect([undefined, corePeerRange]).toContain(workhorsePeer);
    }

    const appManifest = JSON.parse(await read("dashboard/app/package.json")) as {
      peerDependencies?: Record<string, string>;
    };
    expect(appManifest.peerDependencies?.["@stablemates/workhorse"]).toBe(corePeerRange);
    expect(await read("typescript/core/src/version.ts")).toContain(
      `WORKHORSE_VERSION = "${releaseVersion}"`,
    );

    const pythonManifest = await read("python/pyproject.toml");
    expect(pythonManifest).toContain(`version = "${releaseVersion}"`);
    expect(pythonManifest).toContain("Development Status :: 5 - Production/Stable");
    expect(pythonManifest).not.toContain("Development Status :: 4 - Beta");
    expect(hasRetiredLabel(pythonManifest)).toBe(false);
    expect(await read("python/uv.lock")).toContain(
      `name = "stablemates-workhorse"\nversion = "${releaseVersion}"`,
    );

    expect(await read("rust/Cargo.toml")).toContain(
      `name = "workhorse"\nversion = "${releaseVersion}"`,
    );
    expect(await read("Cargo.lock")).toContain(`name = "workhorse"\nversion = "${releaseVersion}"`);

    expect(await read("go/version.go")).toContain(`const Version = "${releaseVersion}"`);
    expect(await read("ruby/lib/stablemates/workhorse/version.rb")).toContain(
      `VERSION = "${releaseVersion}"`,
    );
    expect(await read("ruby/Gemfile.lock")).toContain(`stablemates-workhorse (${releaseVersion})`);
  });

  it("dates each release entry with the schema version and runtime requirements", async () => {
    const manifest = JSON.parse(await read("support.json")) as SupportManifest;
    const rustMinimum = /^rust-version = "([^"]+)"$/m.exec(await read("rust/Cargo.toml"))?.[1];
    expect(rustMinimum).toBeDefined();
    const rubyMinimum = /required_ruby_version = ">= ([^"]+)"$/m.exec(
      await read("ruby/stablemates-workhorse.gemspec"),
    )?.[1];
    expect(rubyMinimum).toBeDefined();
    const floors = [
      [
        "CHANGELOG.md",
        [
          `Node.js **${manifest.support.node.minimum}** or newer`,
          `PostgreSQL **${manifest.support.postgres.minimum}** or newer`,
        ],
      ],
      ["python/CHANGELOG.md", [`Python **${manifest.support.python.minimum}** or newer`]],
      // 0.14.0 shipped with the Go 1.25 floor, 0.15.0 raises it to 1.26 (ADR 0058), and 0.16.0,
      // 0.17.0, and 1.0.0 keep it. The number is written here because a published entry is
      // immutable.
      ["go/CHANGELOG.md", ["Go **1.26** or newer"]],
      [
        "rust/CHANGELOG.md",
        [
          `Rust **${rustMinimum}** or newer`,
          `PostgreSQL **${manifest.support.postgres.minimum}** or newer`,
        ],
      ],
      [
        "ruby/CHANGELOG.md",
        [
          `Ruby **${rubyMinimum}** or newer`,
          `PostgreSQL **${manifest.support.postgres.minimum}** or newer`,
        ],
      ],
    ] as const;

    for (const [relativePath, requirements] of floors) {
      const changelog = await read(relativePath);
      const entry = prose(changelogEntry(changelog, releaseVersion, releaseDate));
      // An entry states the schema version that release refuses to run below, which is the
      // compatibility gate's floor rather than the migration baseline. 0.2.1 stated v1 because
      // both were 1 then; 0.3.0 and 0.4.0 state v18, the floor SM-812 derived from the newest
      // statement the SDKs call. 0.5.0 states v43, the floor SM-932 raised it to, and 0.6.0 and
      // 0.6.1 keep it. 0.7.0 states v54, the floor migration 0055 reaches, and 0.7.1 keeps it. 0.8.0
      // states v69, the floor migration 0070 reaches. 0.9.0 states v73, the floor migration 0074
      // reaches. 0.10.0 states v76, the floor migration 0077 reaches, and 0.11.0 and 0.12.0 keep
      // it. 0.14.0 states v99, the floor migration 0100 reaches, and 0.15.0, 0.16.0, 0.17.0, and
      // 1.0.0 keep it. 1.1.0 states v109, the floor migration 0110 reaches. 1.2.0 states v110, the
      // floor migration 0111 reaches. 1.3.0 states v112, the floor migration 0113 reaches.
      // 1.4.0 states v134, the floor migration 0135 reaches. 1.5.0 states v143, the floor migration
      // 0144 reaches. The project published no 0.13.0.
      // The number is written here rather than read from the manifest, because a published entry
      // is immutable and a later release moving the floor must not rewrite it.
      expect(entry).toContain("**schema v143**");
      expect(entry).toContain("from one source commit");
      for (const requirement of requirements) {
        expect(entry).toContain(requirement);
      }
      expect(changelog).not.toMatch(/^## .* — unreleased$/m);
    }
  });

  /**
   * ADR 0054 gives a 0.x reader three statements at the boundary, in the 1.0.0 entry of each
   * changelog and on the compatibility page of the site: the upgrade is the usual migrate and
   * package bump, nothing was removed, and the schema and protocol versions that 1.0.0 accepts.
   */
  it("gives the three boundary statements in each changelog and on the site", async () => {
    const surfaces: { relativePath: string; text: string }[] = [];
    for (const relativePath of [
      "CHANGELOG.md",
      "python/CHANGELOG.md",
      "go/CHANGELOG.md",
      "rust/CHANGELOG.md",
      "ruby/CHANGELOG.md",
      "jvm/CHANGELOG.md",
      "dotnet/CHANGELOG.md",
    ]) {
      const entry = changelogEntry(await read(relativePath), "1.0.0", "2026-11-25");
      surfaces.push({ relativePath, text: prose(entry) });
    }
    const site = await read("site/content/docs/compatibility.mdx");
    const start = site.indexOf("## Know what 1.0.0 promises");
    expect(start).toBeGreaterThan(-1);
    const section = site.slice(start + 3);
    surfaces.push({
      relativePath: "site/content/docs/compatibility.mdx",
      text: prose(section.slice(0, section.search(/^## /m))),
    });

    for (const { relativePath, text } of surfaces) {
      expect({ relativePath, text }).toEqual({
        relativePath,
        text: expect.stringContaining("workhorse schema migrate"),
      });
      expect(text).toContain("1.0.0 removes nothing");
      expect(text).toMatch(/client protocol (?:\*\*)?5/);
      expect(text).toMatch(/schema at version (?:\*\*)?99(?:\*\*)? or higher/);
      expect(text).toContain("twelve surfaces");
    }
  });

  it("names the released version on the site from the package", async () => {
    // SM-734 took the beta mark and the install panel off the landing page. The docs layout's
    // sidebar banner is the surface that still prints the version, and it must interpolate the
    // package constant. The `not.toMatch` below forbids a hand-typed version on either route.
    const docsLayout = await read("site/src/routes/docs.tsx");
    expect(docsLayout).toContain(
      'import { WORKHORSE_VERSION } from "@stablemates/workhorse/version"',
    );
    expect(docsLayout).toContain("v{WORKHORSE_VERSION}");
    expect(docsLayout).not.toMatch(/\d+\.\d+\.\d+/);
    expect(await read("site/src/routes/index.tsx")).not.toMatch(/\d+\.\d+\.\d+/);

    expect(await read("docs/compatibility.md")).toContain(
      `The current release is \`${releaseVersion}\`.`,
    );
    expect(await read("site/content/docs/compatibility.mdx")).toContain(
      `The current release is \`${releaseVersion}\`.`,
    );
  });
});

/** Every README that Git tracks, so a new README is read without a change to a list. */
function trackedReadmes(): string[] {
  return execFileSync("git", ["ls-files", "-z", "README.md", "**/README.md"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  })
    .split("\0")
    .filter((relativePath) => relativePath !== "");
}

describe("the stable line", () => {
  /**
   * ADR 0127 removes the stability notice from the READMEs. The promise stays in
   * `docs/versioning.md`, the changelogs, and the site, so a README neither states it nor keeps the
   * retired label.
   */
  it("keeps the stability notice and the retired label out of every README", async () => {
    const readmes = trackedReadmes();
    expect(readmes).toEqual(
      expect.arrayContaining([
        "README.md",
        ...(await publishedPackages()).map((entry) => `${entry.location}/README.md`),
        "python/README.md",
        "go/README.md",
        "rust/README.md",
        "ruby/README.md",
        "jvm/README.md",
        "dotnet/README.md",
      ]),
    );

    for (const relativePath of readmes) {
      const contents = await read(relativePath);
      expect({ relativePath, retired: hasRetiredLabel(contents) }).toEqual({
        relativePath,
        retired: false,
      });
      expect({ relativePath, notice: hasAnyStabilityNotice(contents) }).toEqual({
        relativePath,
        notice: false,
      });
    }
  });

  /**
   * Migration 0025 is a contract step that 0.5.0 ships, so a database from before 0.5.0 upgrades
   * offline. A README that states the additive promise without that exception lets a team plan a
   * rolling deployment that each old worker fails after. SM-1012 added the exception, and later
   * rewrites of the notice lost it from 16 READMEs (SM-1975), so every tracked README is read.
   * From ADR 0127 no README states the promise, and this check stops a README that states it again.
   */
  it("names the migration 0025 exception in every README that states the promise", async () => {
    const readmes = trackedReadmes();
    expect(readmes).toEqual(expect.arrayContaining(["README.md", "jvm/README.md"]));
    const missing: string[] = [];
    for (const relativePath of readmes) {
      if (!hasReadmeCutoverNotice(await read(relativePath))) missing.push(relativePath);
    }

    expect(missing).toEqual([]);
  });

  it("finds either half of the stability notice on its own", () => {
    expect(hasAnyStabilityNotice(`# P\n\nWorkhorse ${semverNotice}.\n`)).toBe(true);
    expect(
      hasAnyStabilityNotice(`# P\n\n> Migrations are ordered, and ${compatibilityNotice}.\n`),
    ).toBe(true);
    expect(hasAnyStabilityNotice("# P\n\nInstall the package.\n")).toBe(false);
  });

  it("refuses a README notice that drops the exception or its offline steps", () => {
    const promise = `> Migrations are ordered, and ${compatibilityNotice}.`;
    const exception = `> Migration 0025 is the one exception. Upgrade it offline with [these steps](${offlineUpgradeSteps}).`;

    expect(hasReadmeCutoverNotice(`${promise}\n${exception}\n`)).toBe(true);
    expect(hasReadmeCutoverNotice(`${promise}\n`)).toBe(false);
    expect(hasReadmeCutoverNotice(`${promise}\n> Migration 0025 is the one exception.\n`)).toBe(
      false,
    );
    expect(hasReadmeCutoverNotice("A README with no additive promise.\n")).toBe(true);
  });

  /**
   * The packed smoke checks the notice inside each tarball, so it needs the same definition these
   * tests use. It used to restate the sentence, and the two drifted the moment the wording changed:
   * the packed job runs on a schedule rather than on a pull request, so five green pull requests
   * shipped a notice it still rejected. This keeps it a reader of the notice, not a second author.
   */
  it("keeps the packed smoke a reader of the notice rather than a second author of it", async () => {
    const packedSmoke = await read("typescript/core/test/packed-packages.ts");
    expect(packedSmoke).toContain('from "../../../scripts/readme-notice.js"');
    expect(packedSmoke).not.toContain("**Public beta:**");
    expect(prose(packedSmoke)).not.toContain(compatibilityNotice);
  });

  it("retires the label on public surfaces and keeps the compatibility boundary in durable documentation", async () => {
    // These surfaces describe the current line, so none of them names the retired label.
    const currentSurfaces = [
      "README.md",
      "site/content/docs/index.mdx",
      "site/content/docs/limitations.mdx",
      "site/content/pages/about.mdx",
      "site/components/site-footer.tsx",
      "dashboard/app/src/brand.tsx",
      "go/doc.go",
    ];
    for (const relativePath of currentSurfaces) {
      expect({ relativePath, retired: hasRetiredLabel(await read(relativePath)) }).toEqual({
        relativePath,
        retired: false,
      });
    }

    // A changelog keeps its dated 0.x entries, so only its introduction states the current promise.
    const promiseSurfaces = [
      "site/content/docs/index.mdx",
      "CHANGELOG.md",
      "python/CHANGELOG.md",
      "go/CHANGELOG.md",
      "rust/CHANGELOG.md",
      "jvm/CHANGELOG.md",
      "dotnet/CHANGELOG.md",
      "go/doc.go",
    ];
    for (const relativePath of promiseSurfaces) {
      const contents = await read(relativePath);
      const introduction = relativePath.endsWith("CHANGELOG.md")
        ? contents.slice(0, contents.search(/^## /m))
        : contents;
      expect(prose(introduction)).toContain(semverNotice);
    }
    const compatibilitySurfaces = [
      "site/content/docs/index.mdx",
      "CHANGELOG.md",
      "python/CHANGELOG.md",
      "go/CHANGELOG.md",
      "rust/CHANGELOG.md",
    ];
    for (const relativePath of compatibilitySurfaces) {
      expect(prose(await read(relativePath))).toContain(compatibilityNotice);
    }
  });

  /**
   * Migration 0025 ships a contract step in the 0.5.0 minor, so a database from before 0.5.0 cannot
   * roll across it. Each reference document that states the additive promise names that exception
   * and says where the offline steps are.
   */
  it("names the migration 0025 offline cutover in the reference documents", async () => {
    const surfaces = ["SECURITY.md", "docs/compatibility.md", "docs/features.md"];
    const upgradeSteps = /#050--2026-09-28|#upgrade-a-04x-database-offline|#the-fast-tier-cutover/;

    for (const relativePath of surfaces) {
      const contents = await read(relativePath);
      expect(prose(contents)).toMatch(/offline/);
      expect(contents).toMatch(upgradeSteps);
      expect({ relativePath, exception: hasCutoverException(contents) }).toEqual({
        relativePath,
        exception: true,
      });
    }

    // The protocol guarantee promises a mixed fleet on its own, so it carries its own exception.
    const compatibility = await read("docs/compatibility.md");
    const guarantee = compatibility.slice(
      compatibility.indexOf(
        "- **The runtime declares a floor; the database declares the ceiling.**",
      ),
      compatibility.indexOf("- **Installation is clean-database only;"),
    );
    expect(prose(guarantee)).toContain("a mixed fleet mid-deploy is supported");
    expect(prose(guarantee)).toMatch(/Migration 0025 is the one exception/);
    expect(prose(guarantee)).toMatch(/offline/);
    expect(guarantee).toContain("#the-fast-tier-cutover");

    const amendedBy = /^- \*\*Amended by:\*\*.*?(?=^- \*\*|^#)/ms;
    for (const decision of [
      "docs/decisions/0053-start-migrations-at-0-1-0-and-keep-them-additive.md",
      "docs/decisions/0057-retain-superseded-functions-and-contract-on-the-operators-schedule.md",
    ]) {
      expect((await read(decision)).match(amendedBy)?.[0]).toContain(
        "[ADR 0077](0077-add-a-fast-task-tier-that-records-one-outcome-row-per-task.md)",
      );
    }
  });

  it("keeps the published beta versions dated and attributed in each changelog", async () => {
    const entries = [
      ["CHANGELOG.md", betaNpmVersion, npmSourceCommit],
      ["python/CHANGELOG.md", betaPythonVersion, pythonSourceCommit],
      ["go/CHANGELOG.md", betaGoVersion, goSourceCommit],
    ] as const;

    for (const [relativePath, version, sourceCommit] of entries) {
      const entry = changelogEntry(await read(relativePath), version, betaPublicationDate);
      expect(entry).toContain(sourceCommit);
    }
  });

  it("builds the site with the supported Go toolchain line", async () => {
    expect(await read("Dockerfile.site")).toMatch(
      /^FROM golang:1\.26(?:\.[0-9]+)?-alpine@sha256:[0-9a-f]{64} AS go$/m,
    );
  });

  it("records the standing release train and its stop conditions", async () => {
    const releasing = await read("docs/releasing.md");
    const pythonPosition = releasing.indexOf("Publish Python first");
    const npmPosition = releasing.indexOf("Publish npm second");
    const goPosition = releasing.indexOf("Publish Go last");

    expect(pythonPosition).toBeGreaterThan(-1);
    expect(npmPosition).toBeGreaterThan(pythonPosition);
    expect(goPosition).toBeGreaterThan(npmPosition);
    expect(releasing).toContain("Any failure stops the release train");
    expect(releasing).toContain("A published version is never reused");
    expect(releasing).toContain("Test registries are not part of the rehearsal");

    // The train is the standing process, so it names no version and no commit. The beta's three
    // source commits live in the changelog entries that date them.
    const trainSection = prose(
      releasing.slice(releasing.indexOf("## Release train"), releasing.indexOf("## npm packages")),
    );
    expect(trainSection).toContain("from one source commit");
    expect(trainSection).toContain("every tag names the candidate commit");
    expect(trainSection).not.toMatch(/\d+\.\d+\.\d+/);
    expect(trainSection).not.toMatch(/\b[0-9a-f]{40}\b/);
  });

  it("publishes a security policy that names the reporting channel and the supported line", async () => {
    const policy = prose(await read("SECURITY.md"));
    // `SECURITY.md` owns every phrase below. Each check pins a commitment the policy makes, not the
    // sentence that makes it. Both sentences this case used to quote were reworded by a deliberate
    // editorial pass that kept every commitment intact, and the case failed for wording alone.
    expect(policy).toContain("https://github.com/stablemates/workhorse/security/advisories/new");
    expect(policy).toMatch(/[Aa]cknowledge(?:ment)?[^.]*within five business days/);
    expect(policy).toContain("highest published minor of the current major of each affected line");
    expect(policy).toContain("An older minor does not receive a fix");
    expect(policy).toContain("A published version is never re-tagged or replaced");
    expect(policy).toContain(
      "deprecate the npm release, yank the PyPI release, retract the Go version, yank the crates.io version, or yank the RubyGems version",
    );

    expect(await read("README.md")).toContain("[Security policy](SECURITY.md)");
    expect(await read("docs/compatibility.md")).toContain("[`SECURITY.md`](../SECURITY.md)");
  });
});
