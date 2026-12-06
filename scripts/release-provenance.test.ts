import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";

// The OpenSSF Scorecard Signed-Releases check reads only the assets of a GitHub release. So the
// github-release job attests the provenance of schema.sql and attaches the Sigstore bundle to the
// same release (SM-2099). These tests fail when a change removes the attestation, or attaches
// schema.sql without its bundle. The release script runs here with a stand-in `gh` that records
// each file that the script attaches, for a new release and for a release that already exists.

const repository = path.resolve(import.meta.dirname, "..");

interface Step {
  readonly id?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly with?: Record<string, unknown>;
  readonly env?: Record<string, unknown>;
}

interface Job {
  readonly permissions?: Record<string, string>;
  readonly steps: readonly Step[];
}

const releaseSource = await readFile(
  path.join(repository, ".github/workflows/release.yml"),
  "utf8",
);

/** The github-release job of a workflow. */
function releaseJob(source: string): Job | undefined {
  return (parse(source) as { jobs?: Record<string, Job> }).jobs?.["github-release"];
}

/** The step of a job that creates the GitHub release. */
function releaseStep(job: Job): Step | undefined {
  return job.steps.find((step) => step.run?.includes("gh release create"));
}

/** Each problem with the attestation step and the permissions of the github-release job. */
function attestationProblems(source: string): string[] {
  const job = releaseJob(source);
  if (!job) return ["no github-release job"];
  const problems: string[] = [];
  for (const permission of ["attestations", "id-token"])
    if (job.permissions?.[permission] !== "write")
      problems.push(`github-release needs ${permission}: write`);

  const attestIndex = job.steps.findIndex((step) =>
    step.uses?.startsWith("actions/attest-build-provenance@"),
  );
  const attest = job.steps[attestIndex];
  if (!attest) return [...problems, "github-release does not attest schema.sql"];
  if (attest.with?.["subject-path"] !== "sql/schema.sql")
    problems.push("the attestation subject is not sql/schema.sql");
  if (!attest.id) problems.push("the attestation step has no id");

  const release = releaseStep(job);
  if (!release) return [...problems, "github-release does not create the release"];
  if (job.steps.indexOf(release) < attestIndex)
    problems.push("the release step runs before the attestation");
  if (release.env?.["BUNDLE_PATH"] !== `\${{ steps.${attest.id ?? "?"}.outputs.bundle-path }}`)
    problems.push("the release step does not read the attestation bundle as BUNDLE_PATH");
  return problems;
}

/**
 * Each `--jq` filter of the release step, with what the stand-in prints for it. The stand-in refuses
 * any other filter, so a changed filter in the workflow fails these tests.
 */
const filters = {
  uploaded: '.assets[] | select(.state == "uploaded" and .size > 0) | .name',
  draft: ".isDraft",
  author: ".author.login",
  others: '.assets[].name | select(. != "schema.sql" and . != "schema.sql.sigstore.json")',
} as const;

/**
 * A gh stand-in, in Node.js, so the test needs no jq. `release view` succeeds only when
 * RELEASE_EXISTS is 1. With `--jq`, it applies the matching filter of `filters` in JavaScript to
 * ASSETS, DRAFT and AUTHOR. It fails a request whose filter is FAIL_FILTER, as GitHub can fail one
 * request. `release upload` fails when UPLOAD_FAILS is 1, as GitHub does for a new asset on an
 * immutable release. `release edit` records its arguments. Each other call records its files.
 */
const fakeGh = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const [command = "", action = "", ...rest] = process.argv.slice(2);
if (command === "release" && action === "view") {
  if (process.env.RELEASE_EXISTS !== "1") process.exit(1);
  const jqAt = rest.indexOf("--jq");
  if (jqAt === -1) process.exit(0);
  const filter = rest[jqAt + 1];
  if (filter === process.env.FAIL_FILTER) process.exit(1);
  const assets = JSON.parse(process.env.ASSETS || "[]");
  const named = ["schema.sql", "schema.sql.sigstore.json"];
  const lines = {
    [${JSON.stringify(filters.uploaded)}]: assets
      .filter((asset) => asset.state === "uploaded" && asset.size > 0)
      .map((asset) => asset.name),
    [${JSON.stringify(filters.draft)}]: [process.env.DRAFT === "1" ? "true" : "false"],
    [${JSON.stringify(filters.author)}]: [process.env.AUTHOR],
    [${JSON.stringify(filters.others)}]: assets
      .map((asset) => asset.name)
      .filter((name) => !named.includes(name)),
  }[filter];
  if (!lines) {
    process.stderr.write("unexpected --jq filter: " + filter + "\\n");
    process.exit(2);
  }
  for (const line of lines) process.stdout.write(line + "\\n");
  process.exit(0);
}
if (command === "release" && action === "upload" && process.env.UPLOAD_FAILS === "1") process.exit(1);
if (command === "release" && action === "edit") {
  fs.appendFileSync(process.env.GH_LOG, "release edit " + rest.join(" ") + "\\n");
  process.exit(0);
}
for (const argument of rest)
  if (fs.existsSync(argument) && fs.statSync(argument).isFile())
    fs.appendFileSync(
      process.env.GH_LOG,
      command + " " + action + " " + path.basename(argument) + "\\t" + fs.readFileSync(argument, "utf8") + "\\n",
    );
`;

/** The state of the GitHub release before the script runs. */
interface Release {
  readonly exists: boolean;
  /** The names of the complete assets that the release already has. */
  readonly attached?: readonly string[];
  /** The names of the empty assets that a failed upload left in the `starter` state. */
  readonly broken?: readonly string[];
  readonly uploadFails?: boolean;
  /** Whether the release is a draft that an earlier run did not publish. */
  readonly draft?: boolean;
  /** The login that made the release. The default is the workflow token. */
  readonly author?: string;
  /** The `--jq` filter whose request fails. */
  readonly failFilter?: string;
}

let sandbox = "";

beforeAll(async () => {
  sandbox = await mkdtemp(path.join(tmpdir(), "release-provenance-"));
  await mkdir(path.join(sandbox, "bin"));
  await mkdir(path.join(sandbox, "sql"));
  await mkdir(path.join(sandbox, "runner temp"));
  await writeFile(path.join(sandbox, "bin/gh"), fakeGh);
  await chmod(path.join(sandbox, "bin/gh"), 0o755);
  await writeFile(path.join(sandbox, "sql/schema.sql"), "create table schema_sql();");
  await writeFile(path.join(sandbox, "attestation.jsonl"), '{"bundle":1}');
});

afterAll(async () => {
  if (sandbox) await rm(sandbox, { recursive: true, force: true });
});

/**
 * Runs a release script. `files` holds each file that it attaches, as `command name<TAB>content`.
 */
async function runRelease(
  script: string,
  release: Release,
): Promise<{ files: string[]; status: number | null; output: string }> {
  const log = path.join(sandbox, "gh.log");
  await writeFile(log, "");
  const result = spawnSync("bash", ["-c", script], {
    cwd: sandbox,
    encoding: "utf8",
    env: {
      PATH: `${path.join(sandbox, "bin")}:${process.env["PATH"] ?? ""}`,
      GH_LOG: log,
      RELEASE_EXISTS: release.exists ? "1" : "0",
      ASSETS: JSON.stringify([
        ...(release.attached ?? []).map((name) => ({ name, state: "uploaded", size: 10 })),
        ...(release.broken ?? []).map((name) => ({ name, state: "starter", size: 0 })),
      ]),
      UPLOAD_FAILS: release.uploadFails ? "1" : "0",
      DRAFT: release.draft ? "1" : "0",
      AUTHOR: release.author ?? "github-actions[bot]",
      FAIL_FILTER: release.failFilter ?? "",
      GITHUB_REF_NAME: "v9.9.9",
      GITHUB_REPOSITORY: "stablemates/workhorse",
      RUNNER_TEMP: path.join(sandbox, "runner temp"),
      BUNDLE_PATH: path.join(sandbox, "attestation.jsonl"),
    },
  });
  return {
    files: (await readFile(log, "utf8")).split("\n").filter(Boolean),
    status: result.status,
    output: `${result.stdout}${result.stderr}`,
  };
}

const releaseScript = releaseStep(releaseJob(releaseSource)!)?.run ?? "";

/** The two lines that `runRelease` records when a command attaches both files. */
function both(command: string): string[] {
  return [
    `${command} schema.sql\tcreate table schema_sql();`,
    `${command} schema.sql.sigstore.json\t{"bundle":1}`,
  ];
}

describe("the release provenance", () => {
  it("attests schema.sql in the github-release job before the release step", () => {
    expect(attestationProblems(releaseSource)).toEqual([]);
  });

  it("reports a release job that does not attest schema.sql", () => {
    const source = [
      "jobs:",
      "  github-release:",
      "    permissions:",
      "      contents: write",
      "    steps:",
      "      - run: gh release create v1 sql/schema.sql",
    ].join("\n");
    expect(attestationProblems(source)).toEqual([
      "github-release needs attestations: write",
      "github-release needs id-token: write",
      "github-release does not attest schema.sql",
    ]);
  });

  it("reports an attestation of the wrong file, after the release step", () => {
    const source = [
      "jobs:",
      "  github-release:",
      "    permissions:",
      "      attestations: write",
      "      id-token: write",
      "    steps:",
      "      - run: gh release create v1 sql/schema.sql",
      "      - id: attest",
      "        uses: actions/attest-build-provenance@0000000000000000000000000000000000000000",
      "        with:",
      "          subject-path: sql/other.sql",
    ].join("\n");
    expect(attestationProblems(source)).toEqual([
      "the attestation subject is not sql/schema.sql",
      "the release step runs before the attestation",
      "the release step does not read the attestation bundle as BUNDLE_PATH",
    ]);
  });

  it("attaches schema.sql and its bundle to a new release", async () => {
    const run = await runRelease(releaseScript, { exists: false });
    expect(run.status).toBe(0);
    expect(run.files).toEqual(both("release create"));
  });

  it.each([[[]], [["schema.sql"]], [["schema.sql.sigstore.json"]]])(
    "uploads both files again to a release that has only %j",
    async (attached) => {
      const run = await runRelease(releaseScript, { exists: true, attached });
      expect(run.status).toBe(0);
      expect(run.files).toEqual(both("release upload"));
    },
  );

  it.each([
    [
      "an empty asset from a failed upload",
      { attached: ["schema.sql"], broken: ["schema.sql.sigstore.json"] },
    ],
    ["names that match only as patterns", { attached: ["schemaXsql", "schemaXsqlXsigstoreXjson"] }],
  ])("uploads both files again to a release with %s", async (_name, assets) => {
    const run = await runRelease(releaseScript, { exists: true, ...assets });
    expect(run.status).toBe(0);
    expect(run.files).toEqual(both("release upload"));
  });

  // An immutable release refuses each new asset, so a rerun must not upload to a complete release.
  it("changes nothing on a release that already has both files", async () => {
    const run = await runRelease(releaseScript, {
      exists: true,
      attached: ["schema.sql", "schema.sql.sigstore.json"],
      uploadFails: true,
    });
    expect(run.status).toBe(0);
    expect(run.files).toEqual([]);
    expect(run.output).toContain(
      "Release v9.9.9 already has schema.sql and schema.sql.sigstore.json.",
    );
  });

  it("fails with a message when a file is missing and the upload fails", async () => {
    const run = await runRelease(releaseScript, {
      exists: true,
      attached: ["schema.sql"],
      uploadFails: true,
    });
    expect(run.status).toBe(1);
    expect(run.output).toContain(
      "::error::Release v9.9.9 does not have schema.sql and its attestation",
    );
  });

  // A run that stops inside `gh release create` leaves a draft that nobody can see.
  // The files of the draft can come from another commit, for example after a maintainer moved the
  // tag. So the rerun replaces them with the files of this run before it publishes the draft.
  it("replaces the files of a complete draft, and then publishes it", async () => {
    const run = await runRelease(releaseScript, {
      exists: true,
      draft: true,
      attached: ["schema.sql", "schema.sql.sigstore.json"],
    });
    expect(run.status).toBe(0);
    expect(run.files).toEqual([...both("release upload"), "release edit v9.9.9 --draft=false"]);
  });

  it("uploads both files to a draft that misses one, and then publishes it", async () => {
    const run = await runRelease(releaseScript, {
      exists: true,
      draft: true,
      attached: ["schema.sql"],
    });
    expect(run.status).toBe(0);
    expect(run.files).toEqual([...both("release upload"), "release edit v9.9.9 --draft=false"]);
  });

  it("does not publish a draft when the upload fails", async () => {
    const run = await runRelease(releaseScript, { exists: true, draft: true, uploadFails: true });
    expect(run.status).toBe(1);
    expect(run.files).toEqual([]);
  });

  it.each([
    ["a maintainer made", { author: "a-maintainer", attached: ["schema.sql"] }],
    ["has other files", { attached: ["schema.sql", "notes.txt"] }],
  ])("stops, and changes nothing, for a draft that %s", async (_name, release) => {
    const run = await runRelease(releaseScript, { exists: true, draft: true, ...release });
    expect(run.status).toBe(1);
    expect(run.files).toEqual([]);
    expect(run.output).toContain("A maintainer must publish or delete it.");
  });

  // The step reads `uploaded` only for a published release, and the other values for a draft.
  it.each(Object.entries(filters))("stops when the %s request fails", async (name, failFilter) => {
    const run = await runRelease(releaseScript, {
      exists: true,
      draft: name !== "uploaded",
      attached: ["schema.sql", "schema.sql.sigstore.json"],
      failFilter,
    });
    expect(run.status).not.toBe(0);
    expect(run.files).toEqual([]);
  });

  it("detects a script that drops one of the two files", async () => {
    const withoutBundle = releaseScript.replace(
      'assets=(sql/schema.sql "$RUNNER_TEMP/schema.sql.sigstore.json")',
      "assets=(sql/schema.sql)",
    );
    const withoutSchema = releaseScript.replace("assets=(sql/schema.sql ", "assets=(");
    expect(withoutBundle).not.toBe(releaseScript);
    expect(withoutSchema).not.toBe(releaseScript);
    expect((await runRelease(withoutBundle, { exists: false })).files).toEqual([
      "release create schema.sql\tcreate table schema_sql();",
    ]);
    expect((await runRelease(withoutSchema, { exists: true })).files).toEqual([
      'release upload schema.sql.sigstore.json\t{"bundle":1}',
    ]);
  });
});
