/**
 * Package the one published Rust crate and build a clean consumer from that archive.
 *
 * ADR 0074 publishes exactly one crate from `rust/`. The check finds it as the only workspace
 * member that Cargo may publish, so an interim member marked `publish = false` does not count.
 * `cargo package` verifies the archive by compiling its unpacked contents. The consumer lives in a
 * temporary directory outside the workspace. It depends on the crate by registry version, and a
 * `[patch.crates-io]` entry points that version at the unpacked archive. The consumer therefore
 * sees only the files crates.io would serve, never the checkout.
 *
 * The archive must stay under crates.io's 10 MB upload limit. A consumer that enables no feature
 * must resolve no HTTP crate, because only the `dashboard` feature serves HTTP.
 *
 * The consumer builds with no features and with every declared feature. When a test database is
 * configured, it enqueues one task into a scratch database and the check reads that row back.
 *
 * `--allow-dirty` lets a local run package uncommitted changes. CI refuses it.
 *
 * Usage: tsx scripts/with-env.ts tsx scripts/check-rust-release.ts [--allow-dirty]
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { verifyRelease } from "./verify-release.js";
import { withReleaseScratchDatabase } from "./release-scratch-database.js";

const root = path.resolve(import.meta.dirname, "..");
const consumerSource = path.join(root, "rust", "release-consumer", "main.rs");
const consumerBinary = "workhorse-release-consumer";
const consumerQueue = "release-consumer";
const consumerTaskType = "release.consumer";

/** Metadata fields a crates.io page needs; `cargo package` only warns when they are absent. */
const requiredMetadata = [
  "description",
  "license",
  "repository",
  "readme",
  "keywords",
  "rust_version",
] as const;

/** crates.io refuses a larger `.crate` upload. */
const maximumArchiveBytes = 10 * 1024 * 1024;

/** Crates only the `dashboard` feature may bring into a consumer's build. */
const httpCrates = ["http", "http-body", "http-body-util", "tower-service"] as const;

interface CargoPackage {
  id: string;
  name: string;
  version: string;
  manifest_path: string;
  publish: string[] | null;
  features: Record<string, string[]>;
  source: string | null;
  description?: string | null;
  license?: string | null;
  repository?: string | null;
  readme?: string | null;
  keywords?: string[];
  rust_version?: string | null;
}

interface CargoMetadata {
  packages: CargoPackage[];
  workspace_members: string[];
  target_directory: string;
}

function run(
  command: string,
  args: readonly string[],
  options: { cwd?: string; capture?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd ?? root,
      env: options.env ?? process.env,
      stdio: ["ignore", options.capture ? "pipe" : "inherit", "inherit"],
    });
    let output = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (output += chunk));
    child.once("error", reject);
    child.once("close", (code, signal) =>
      code === 0
        ? resolve(output)
        : reject(new Error(`${command} ${args.join(" ")} exited with ${signal ?? String(code)}`)),
    );
  });
}

const cargo = (args: readonly string[], options?: { cwd?: string; capture?: boolean }) =>
  run("cargo", args, options);

async function metadata(manifestPath: string, noDeps: boolean): Promise<CargoMetadata> {
  const args = ["metadata", "--format-version", "1", "--manifest-path", manifestPath];
  if (noDeps) args.push("--no-deps");
  return JSON.parse(await cargo(args, { capture: true })) as CargoMetadata;
}

/** The single workspace member Cargo may publish; `publish = false` reads as an empty list. */
export function publishedCrate(workspace: CargoMetadata): CargoPackage {
  const members = new Set(workspace.workspace_members);
  const publishable = workspace.packages.filter(
    (candidate) =>
      members.has(candidate.id) && (candidate.publish === null || candidate.publish.length > 0),
  );
  if (publishable.length !== 1) {
    const names = publishable.map((candidate) => candidate.name).join(", ") || "none";
    throw new Error(`ADR 0074 publishes exactly one Rust crate; the workspace publishes ${names}`);
  }
  const crate = publishable[0]!;
  const expected = path.join(root, "rust", "Cargo.toml");
  if (path.resolve(crate.manifest_path) !== expected) {
    throw new Error(`The published crate must be rooted at rust/, not ${crate.manifest_path}`);
  }
  const missing = requiredMetadata.filter((field) => {
    const value = crate[field];
    return value === undefined || value === null || value.length === 0;
  });
  if (missing.length > 0) {
    throw new Error(`rust/Cargo.toml lacks publishable metadata: ${missing.join(", ")}`);
  }
  return crate;
}

/**
 * The consumer manifest. The dependency key `workhorse` fixes the import path whatever the package
 * or library is named, so an SM-882 rename changes only `rust/Cargo.toml`.
 */
export function consumerManifest(
  crate: { name: string; version: string },
  unpacked: string,
  sqlx = false,
) {
  const name = JSON.stringify(crate.name);
  return [
    "[package]",
    `name = "${consumerBinary}"`,
    'version = "0.0.0"',
    'edition = "2021"',
    "publish = false",
    "",
    ...(sqlx ? ["[features]", 'sqlx = ["workhorse/sqlx"]', ""] : []),
    "[[bin]]",
    `name = "${consumerBinary}"`,
    'path = "src/main.rs"',
    "",
    "[dependencies]",
    `workhorse = { package = ${name}, version = "=${crate.version}" }`,
    'serde_json = "1"',
    'tokio = { version = "1", features = ["macros", "rt-multi-thread"] }',
    'tokio-postgres = "0.7"',
    "",
    "[patch.crates-io]",
    `${name} = { path = ${JSON.stringify(unpacked)} }`,
    "",
    // An empty workspace table keeps Cargo from adopting a workspace above the temporary directory.
    "[workspace]",
    "",
  ].join("\n");
}

/** The HTTP crates a `cargo tree --prefix none` listing names. */
export function httpDependencies(tree: string): string[] {
  const names = new Set(tree.split("\n").map((line) => line.trim().split(" ")[0]));
  return httpCrates.filter((name) => names.has(name));
}

/** A scratch name `pnpm db:sweep` recognizes: the source name, a tag, and a ten-digit digest. */
export function scratchDatabaseName(source: string, pid: number): string {
  const digest = createHash("sha256").update(`rust-release:${pid}`).digest("hex");
  return `${source.slice(0, 44)}_rc_${digest.slice(0, 10)}`;
}

function databaseUrl(): string | undefined {
  const url = process.env.DATABASE_URL_TEST ?? process.env.DATABASE_URL_TEST_PACKED;
  if (url) return url;
  if (process.env.CI || process.env.WORKHORSE_REQUIRE_DATABASE === "1") {
    throw new Error("The Rust release check needs DATABASE_URL_TEST or DATABASE_URL_TEST_PACKED");
  }
  return undefined;
}

/**
 * The task ID that the consumer prints. Its worker has no `tracing` subscriber, so the worker also
 * writes its records to standard output as JSON lines (ADR 0131). Each other line must be such a
 * record, and one of them must be the `workhorse.task.execution_finished` record of the task.
 */
export function consumerTaskId(output: string): string {
  const lines = output.split("\n").filter((line) => line !== "");
  const data = lines.filter((line) => !line.startsWith("{"));
  if (data.length !== 1) {
    throw new Error(
      `The consumer printed ${data.length} lines that are not log records: ${output}`,
    );
  }
  const taskId = data[0]!.trim();
  let finished = false;
  for (const line of lines.filter((candidate) => candidate.startsWith("{"))) {
    const record = JSON.parse(line) as {
      eventName?: unknown;
      attributes?: Record<string, unknown>;
      scope?: { name?: unknown };
    };
    if (record.scope?.name !== "workhorse") {
      throw new Error(`The consumer printed a line that is not a Workhorse record: ${line}`);
    }
    finished ||=
      record.eventName === "workhorse.task.execution_finished" &&
      record.attributes?.["workhorse.task.id"] === taskId;
  }
  if (!finished) {
    throw new Error(
      `The consumer's worker wrote no execution record for task ${taskId}: ${output}`,
    );
  }
  return taskId;
}

/**
 * The environment of the consumer run. `consumerTaskId` needs the info record
 * `workhorse.task.execution_finished`, so the run sets `WORKHORSE_LOG_LEVEL=info`. An outer value
 * such as `warn` or an invalid level thus cannot remove that record or stop the worker.
 */
export function consumerEnvironment(outer: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...outer, WORKHORSE_LOG_LEVEL: "info" };
}

async function runTaskThroughConsumer(
  binary: string,
  sourceUrl: string,
  transport = "tokio",
): Promise<void> {
  const source = decodeURIComponent(new URL(sourceUrl).pathname.slice(1));
  const scratch = scratchDatabaseName(source, process.pid);
  await withReleaseScratchDatabase(sourceUrl, scratch, async (scratchUrl, database) => {
    const output = await run(binary, [scratchUrl, transport], {
      capture: true,
      env: consumerEnvironment(process.env),
    });
    const taskId = consumerTaskId(output);
    const { rows } = await database.query<{
      queue_name: string;
      task_type: string;
      state: string | null;
      packaged: boolean | null;
    }>(
      `SELECT task.queue_name, task.task_type, outcome.state,
              (outcome.result -> 'echo' ->> 'packaged')::boolean AS packaged
         FROM workhorse.task task
         LEFT JOIN workhorse.task_outcome outcome ON outcome.task_id = task.id
        WHERE task.id = $1::uuid`,
      [taskId],
    );
    const row = rows[0];
    if (row?.queue_name !== consumerQueue || row.task_type !== consumerTaskType) {
      throw new Error(`The consumer reported task ${taskId}, but no matching row exists`);
    }
    if (row.state !== "succeeded" || row.packaged !== true) {
      throw new Error(`The consumer's worker left task ${taskId} in state ${row.state}`);
    }
    console.log(
      `The packaged crate ${transport} transport enqueued and ran task ${taskId} in ${scratch}`,
    );
  });
}

async function checkRustRelease(argv: readonly string[]): Promise<void> {
  const allowDirty = argv.includes("--allow-dirty");
  if (allowDirty && process.env.CI) throw new Error("CI packages only committed files");
  const url = databaseUrl();

  const workspace = await metadata(path.join(root, "Cargo.toml"), true);
  const crate = publishedCrate(workspace);
  const packageArgs = ["package", "--package", crate.name, "--locked"];
  if (allowDirty) packageArgs.push("--allow-dirty");
  await cargo(packageArgs);

  const archive = path.join(
    workspace.target_directory,
    "package",
    `${crate.name}-${crate.version}.crate`,
  );
  const { size } = await stat(archive);
  if (size > maximumArchiveBytes) {
    throw new Error(
      `${archive} is ${size} bytes; crates.io accepts at most ${maximumArchiveBytes}`,
    );
  }
  console.log(`The packaged crate is ${size} bytes`);
  const temporary = await mkdtemp(path.join(tmpdir(), "workhorse-rust-release-"));
  try {
    await run("tar", ["-xzf", archive, "-C", temporary]);
    const unpacked = path.join(temporary, `${crate.name}-${crate.version}`);

    const consumer = path.join(temporary, "consumer");
    await mkdir(path.join(consumer, "src"), { recursive: true });
    const hasSqlx = "sqlx" in crate.features;
    await writeFile(path.join(consumer, "Cargo.toml"), consumerManifest(crate, unpacked, hasSqlx));
    await copyFile(consumerSource, path.join(consumer, "src", "main.rs"));
    const manifest = path.join(consumer, "Cargo.toml");

    const resolved = (await metadata(manifest, false)).packages.find(
      (candidate) => candidate.name === crate.name,
    );
    if (!resolved || resolved.source !== null || !resolved.manifest_path.startsWith(unpacked)) {
      throw new Error(`The consumer resolved ${crate.name} from outside ${archive}`);
    }

    const tree = await cargo(
      ["tree", "--manifest-path", manifest, "--edges", "normal", "--prefix", "none"],
      { capture: true },
    );
    const leaked = httpDependencies(tree);
    if (leaked.length > 0) {
      throw new Error(`A build without the dashboard feature resolves ${leaked.join(", ")}`);
    }

    // A shared target directory caches the dependencies between runs without sharing sources.
    const target = path.join(workspace.target_directory, "release-consumer");
    const build = ["build", "--manifest-path", manifest, "--target-dir", target];
    const features = Object.keys(crate.features).filter((feature) => feature !== "default");
    const binary = path.join(target, "debug", consumerBinary);
    await cargo(build);
    if (features.length > 0) {
      await cargo([
        ...build,
        "--features",
        [...features.map((feature) => `workhorse/${feature}`), ...(hasSqlx ? ["sqlx"] : [])].join(
          ",",
        ),
      ]);
      if (hasSqlx && url) await runTaskThroughConsumer(binary, url, "sqlx");
      // The all-features build replaced the binary; the database run uses the default build.
      await cargo(build);
    }
    await run(binary, []);

    if (url) await runTaskThroughConsumer(binary, url);
    else console.log("SKIPPED the consumer task: DATABASE_URL_TEST is unset");

    // The post-publish check, run now against the archive crates.io will receive. A check the
    // crate cannot satisfy fails the rehearsal instead of halting the train after the tag.
    await verifyRelease("crate", crate.version, { crate: unpacked });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  await checkRustRelease(process.argv.slice(2));
}
