import { Client } from "pg";

/** Local database roles used by repository tooling. */
export type LocalDatabasePurpose =
  | "dev_primary"
  | "dev_secondary"
  | "test"
  | "bench"
  | "test_packed";

const POSTGRES_IDENTIFIER_LIMIT = 63;

interface LocalDatabaseDefinition {
  /** Environment override dedicated to this database role. */
  environmentVariable: string;
  /** Required database-name suffix, used to prevent destructive cross-purpose commands. */
  suffix: string;
  /** Zero-configuration URL matching the local role documented in the README. */
  defaultUrl: string;
}

const localDatabaseDefinitions: Record<LocalDatabasePurpose, LocalDatabaseDefinition> = {
  dev_primary: {
    environmentVariable: "DATABASE_URL_PRIMARY",
    suffix: "_dev_primary",
    defaultUrl: "postgres://workhorse:workhorse@localhost:5432/workhorse_dev_primary",
  },
  dev_secondary: {
    environmentVariable: "DATABASE_URL_SECONDARY",
    suffix: "_dev_secondary",
    defaultUrl: "postgres://workhorse:workhorse@localhost:5432/workhorse_dev_secondary",
  },
  test: {
    environmentVariable: "DATABASE_URL_TEST",
    suffix: "_test",
    defaultUrl: "postgres://workhorse:workhorse@localhost:5432/workhorse_test",
  },
  bench: {
    environmentVariable: "DATABASE_URL_BENCH",
    suffix: "_bench",
    defaultUrl: "postgres://workhorse:workhorse@localhost:5432/workhorse_bench",
  },
  test_packed: {
    environmentVariable: "DATABASE_URL_TEST_PACKED",
    suffix: "_test_packed",
    defaultUrl: "postgres://workhorse:workhorse@localhost:5432/workhorse_test_packed",
  },
};

export const localDatabasePurposes: readonly LocalDatabasePurpose[] = [
  "dev_primary",
  "dev_secondary",
  "test",
  "bench",
  "test_packed",
];

/** Name the environment override dedicated to a role, so tooling never hardcodes the string. */
export function localDatabaseEnvironmentVariable(purpose: LocalDatabasePurpose): string {
  return localDatabaseDefinitions[purpose].environmentVariable;
}

/** Resolve a repository-tooling URL without allowing one purpose to inherit another's URL. */
export function localDatabaseUrl(
  purpose: LocalDatabasePurpose,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const definition = localDatabaseDefinitions[purpose];
  return environment[definition.environmentVariable] ?? definition.defaultUrl;
}

/** Decode the database component once so guards and status messages agree on its name. */
export function databaseName(databaseUrl: string): string {
  const name = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  if (!name) throw new Error("Database URL must include a database name");
  return name;
}

const LOCAL_RESET_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * Resolve the effective PostgreSQL host for a connection string using `node-postgres`'s own
 * connection-string parser (`pg.Client`), falling back to `PGHOST` then `"localhost"`.
 */
export function resolveEffectiveDatabaseHost(
  databaseUrl: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const target = new URL(databaseUrl);
  const queryHosts = target.searchParams.getAll("host").filter((value) => value.length > 0);
  if (queryHosts.length > 1) {
    throw new Error("Refusing to reset a multi-host database URL");
  }
  const hasExplicitHost = queryHosts.length > 0 || target.hostname.length > 0;
  const rawHost =
    (hasExplicitHost ? new Client({ connectionString: databaseUrl }).host : undefined) ||
    environment.PGHOST ||
    "localhost";
  if (rawHost.includes(",")) {
    throw new Error("Refusing to reset a multi-host database URL");
  }
  return rawHost.startsWith("[") && rawHost.endsWith("]")
    ? rawHost.slice(1, -1).toLowerCase()
    : rawHost.toLowerCase();
}

/** Refuse destructive database resets against non-loopback hosts unless explicitly opted in. */
export function assertLocalResetHost(
  databaseUrl: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const host = resolveEffectiveDatabaseHost(databaseUrl, environment);
  if (!LOCAL_RESET_HOSTS.has(host) && environment.WORKHORSE_ALLOW_REMOTE_RESET !== "1") {
    throw new Error("Refusing to reset a remote database without WORKHORSE_ALLOW_REMOTE_RESET=1");
  }
  return host;
}

/**
 * Protect destructive tooling from crossing database roles. A custom URL is allowed, but its
 * database name must retain the role suffix so intent remains visible to operators and scripts.
 */
export function assertLocalDatabasePurpose(
  databaseUrl: string,
  purpose: LocalDatabasePurpose,
): void {
  const name = databaseName(databaseUrl);
  const suffix = localDatabaseDefinitions[purpose].suffix;
  if (!new RegExp(`${suffix}(?:_[a-z0-9][a-z0-9_]*)?$`).test(name)) {
    throw new Error(
      `Refusing to use database ${JSON.stringify(name)} for ${purpose}: its name must end in ${suffix} or ${suffix}_<worktree>`,
    );
  }
}

/** Add a stable, PostgreSQL-safe worktree suffix while preserving the purpose safety marker. */
export function worktreeDatabaseUrl(
  databaseUrl: string,
  purpose: LocalDatabasePurpose,
  worktreeId: string,
): string {
  assertLocalDatabasePurpose(databaseUrl, purpose);

  const url = new URL(databaseUrl);
  const baseName = databaseName(databaseUrl);
  const purposeSuffix = localDatabaseDefinitions[purpose].suffix;
  const basePrefix = baseName.slice(0, -purposeSuffix.length);
  const suffix = worktreeDatabaseSuffix(purpose, worktreeId);
  const availablePrefixLength = POSTGRES_IDENTIFIER_LIMIT - suffix.length;
  const prefix = basePrefix.slice(0, availablePrefixLength).replace(/_+$/, "") || "workhorse";

  url.pathname = `/${prefix}${suffix}`;
  return url.toString();
}

/**
 * The name ending every database owned by one linked worktree carries: the purpose marker, then
 * the worktree slug and a hash of its id. Two worktrees can never produce the same suffix.
 */
function worktreeDatabaseSuffix(purpose: LocalDatabasePurpose, worktreeId: string): string {
  const purposeSuffix = localDatabaseDefinitions[purpose].suffix;
  const worktreeSlug = normalizeIdentifier(worktreeId) || "worktree";
  return `${purposeSuffix}_${worktreeSlug.slice(0, 24)}_${worktreeDatabaseHash(worktreeId)}`;
}

/** Whether a URL names a database that belongs to this worktree rather than to another checkout. */
export function isWorktreeDatabaseUrl(
  databaseUrl: string,
  purpose: LocalDatabasePurpose,
  worktreeId: string,
): boolean {
  let name: string;
  try {
    name = databaseName(databaseUrl);
  } catch {
    return false;
  }
  return name.endsWith(worktreeDatabaseSuffix(purpose, worktreeId));
}

/**
 * A deterministic test database URL carrying the purpose marker but no per-process digest, for
 * fixtures that configure resources — a pooler's static pool name — ahead of the run.
 */
export function namedTestDatabaseUrl(databaseUrl: string, suffix: string): string {
  assertLocalDatabasePurpose(databaseUrl, "test");
  const sourceName = databaseName(databaseUrl);
  const url = new URL(databaseUrl);
  url.pathname = `/${sourceName.slice(0, POSTGRES_IDENTIFIER_LIMIT - 2 - suffix.length)}_${suffix}`;
  return url.toString();
}

/**
 * The empty scratch database a pooling lane installs the schema into. Fixed like the pooling
 * database so a pooler with a static routing table can carry it; the pool name equals the name.
 */
export function poolingScratchName(poolingName: string): string {
  return `${poolingName.slice(0, POSTGRES_IDENTIFIER_LIMIT - 7)}_schema`;
}

export function isLocalDatabasePurpose(value: string): value is LocalDatabasePurpose {
  return (localDatabasePurposes as readonly string[]).includes(value);
}

function normalizeIdentifier(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** FNV-1a over the worktree id; the registry's drop guard checks for the same digest. */
export function worktreeDatabaseHash(value: string): string {
  // FNV-1a is deterministic, dependency-free, and sufficient to avoid collisions between slugs.
  let hash = 0x811c9dc5;
  for (const character of value) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}
