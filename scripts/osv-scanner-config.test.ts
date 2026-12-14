import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import { goFrameworkModules } from "./go-frameworks.js";
import { pythonFrameworkProjects } from "./python-frameworks.js";
import { rubyFrameworkLockfiles } from "./ruby-frameworks.js";

// `osv-scanner.toml` tells OSV-Scanner, and so the OpenSSF Scorecard Vulnerabilities check, which
// advisories to ignore (SM-2096). An entry without a date hides an advisory for ever, and an entry
// that disagrees with an acceptance of a `*:vuln` gate gives two answers to one question. This
// test keeps each entry dated, explained, and in agreement with the gate that covers it.

const repository = path.resolve(import.meta.dirname, "..");

interface IgnoredVuln {
  readonly id?: unknown;
  readonly effectiveUntil?: unknown;
  readonly ignoreUntil?: unknown;
  readonly reason?: unknown;
}

interface Acceptance {
  readonly advisory: string;
  readonly reviewBy: string;
}

const config = parseToml(await readFile(path.join(repository, "osv-scanner.toml"), "utf8")) as {
  IgnoredVulns?: IgnoredVuln[];
};
const entries = config.IgnoredVulns ?? [];
const rustAcceptances = (
  JSON.parse(
    await readFile(path.join(repository, "scripts/rust-advisory-acceptances.json"), "utf8"),
  ) as { acceptances: Acceptance[] }
).acceptances;

/** The `effectiveUntil` date of an entry as `YYYY-MM-DD`, or undefined. */
function until(entry: IgnoredVuln): string | undefined {
  const value = entry.effectiveUntil;
  // smol-toml reads a bare TOML date as a `TomlDate`, whose ISO form is the date alone.
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return undefined;
}

describe("osv-scanner.toml", () => {
  it("excludes vulnerabilities only in framework projects that CI audits separately", async () => {
    const rubyLocks = await rubyFrameworkLockfiles(path.join(repository, "ruby"));
    const projects = [
      ...goFrameworkModules,
      ...pythonFrameworkProjects,
      ...rubyLocks.map((lock) => `ruby/${path.posix.dirname(lock)}`),
      "typescript/frameworks",
    ];
    const files = execFileSync(
      "git",
      [
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
        "osv-scanner.toml",
        "*/osv-scanner.toml",
      ],
      { cwd: repository, encoding: "utf8" },
    )
      .split("\0")
      .filter(Boolean);
    expect(files.toSorted()).toEqual(
      ["osv-scanner.toml", ...projects.map((project) => `${project}/osv-scanner.toml`)].toSorted(),
    );
    expect(config).not.toHaveProperty("PackageOverrides");
    for (const project of projects) {
      const file = path.join(repository, project, "osv-scanner.toml");
      expect(parseToml(await readFile(file, "utf8"))).toEqual({
        PackageOverrides: [
          { vulnerability: { ignore: true }, reason: expect.stringMatching(/pnpm \w+:vuln/) },
        ],
      });
    }
  });

  it("has entries", () => {
    expect(entries.length).toBeGreaterThan(0);
  });

  it.each(entries.map((entry) => [String(entry.id), entry]))(
    "%s has an id, a reason, and an effectiveUntil date",
    (_id, entry) => {
      expect(entry.id).toMatch(/^(RUSTSEC-\d{4}-\d{4}|GHSA(-[0-9a-z]{4}){3}|CVE-\d{4}-\d+)$/);
      expect(typeof entry.reason === "string" && entry.reason.length > 40).toBe(true);
      // OSV-Scanner 2.7 deprecates `ignoreUntil`. Keep one key name.
      expect(entry.ignoreUntil).toBeUndefined();
      expect(until(entry)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    },
  );

  it("names each advisory one time", () => {
    const ids = entries.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("gives an advisory that the Rust gate accepts the same review date", () => {
    const shared = entries.flatMap((entry) => {
      const acceptance = rustAcceptances.find(({ advisory }) => advisory === entry.id);
      return acceptance === undefined ? [] : [[until(entry), acceptance.reviewBy]];
    });
    expect(shared.length).toBeGreaterThan(0);
    for (const [date, reviewBy] of shared) expect(date).toBe(reviewBy);
  });
});
