# ADR 0128: Drive the schema runners of the SDKs from a pre-rendered schema plan

- **Status:** Accepted
- **Date:** 2026-12-07
- **Related:** [ADR 0053](0053-start-migrations-at-0-1-0-and-keep-them-additive.md),
  [ADR 0054](0054-define-what-1-0-0-promises.md),
  [ADR 0057](0057-retain-superseded-functions-and-contract-on-the-operators-schedule.md),
  [ADR 0073](0073-prune-the-migration-chain-to-the-0-2-0-baseline.md)

## Context

Only the Node.js CLI can install or migrate the Workhorse schema: `workhorse schema install` and
`workhorse schema migrate`. Thus a team that uses only the Python, Go, or Rust SDK must also install
Node.js in its deployment pipeline.

The TypeScript runner applies many guards. It refuses a PostgreSQL major below the floor. It
refuses to install over a schema that is not clean. It refuses a schema below the baseline or newer
than the runtime. It wraps each step in a script that takes the advisory lock, checks the start
version, and bounds table locks with `lock_timeout`. It stops before a contract step. It runs a
non-transactional step one statement at a time. After a failed step, it accepts the result of a
peer migrator. Each refusal has an exact sentence.

A port of these guards to each language gives four copies of the same logic and the same SQL. Each
copy can drift from the others, and each change to a guard needs four changes.

## Options

1. **Port the runner to each SDK.** This gives four implementations of the guards and of the SQL
   rendering. We reject it, because the copies drift.
2. **Publish the CLI as a single-file binary.** A Node.js single executable needs one binary for
   each operating system and processor, and each binary is large. It is still a separate tool to
   install, and an application cannot call it as a library. We reject it.
3. **Publish the CLI only as a container image.** Some deployments cannot run a container in the
   pipeline, for example some platform build steps. An image is also not a library call. We reject
   it.
4. **Pre-render the plan, and give each SDK a thin runner.** We accept this option.

## Decision

**TypeScript keeps the only implementation of the guards and of the SQL rendering.**
`pnpm sql-catalogues:generate` renders `sql/schema-plan.json` from the functions that
`migrateSchema` and `installSchema` use. `renderSchemaMigrationQueries` gives the queries of each
step, and `renderCleanSchema` gives the install script. The plan also holds the read queries, the
constants, and the sentence templates of `typescript/core/src/schema-messages.ts`.

**Each SDK embeds a copy of the plan, byte for byte.** The copies are
`python/src/workhorse/schema-plan.json`, `go/schema/schema-plan.json`, and
`rust/schema/schema-plan.json`. The Python wheel, the Go module, and the Rust crate each include
their copy. `pnpm sql-catalogues:check` fails when the plan or a copy is stale.

**A runner sends the rendered queries and applies fixed rules.** The rules are the same for each
step. `protocol/README.md` states them, and they are:

1. Use one dedicated connection for the run, from the first read to the report. The connection
   is in autocommit mode and not inside a transaction of the caller, because the scripts control
   their own transactions and `CREATE INDEX CONCURRENTLY` cannot run in a transaction block.
2. Send each query of a step on its own, as one simple query, in order, with no parameters. A
   prepared statement or the extended query protocol cannot send a script of more than one
   statement. Before a transactional script, replace the lock timeout placeholder with the lock
   timeout in milliseconds.
3. If a query fails, send the abort query, then read the schema version. If the version is at or
   above the target of the step, a peer migrator applied the step, and the run continues.
4. Otherwise the step failed. The sentence depends on the execution of the step and on SQLSTATE
   `55P03`.
5. Stop before a contract step, and report it.

A failed non-transactional step needs no recovery rule in the runner. Its statements are
idempotent, so the rerun sends them again from the start. A step that can leave an invalid index
checks for it in its own SQL, as migration 0102 does, and its error names the `DROP INDEX` statement.

**`protocol/v1/schema-runner.json` is the conformance fixture of every runner.** It holds install,
migration, refusal, race, lock timeout, and recovery scenarios, with the exact sentence of each
outcome. It also holds refusals of a server below the PostgreSQL floor and the failures of a version
read. A floor scenario uses a fixture plan whose support query gives an old version, so a harness
of another SDK needs no hook in its driver and no change to the database. The support query of the
schema plan calls `pg_catalog.current_setting`, so a `search_path` cannot hide the floor check. The
TypeScript test runs each scenario twice. The first run uses `installSchema` and
`migrateSchema`. The second run uses a reference runner that reads only the plan.

**`workhorse schema contract` stays in the Node.js CLI.** A contract step is a rare and deliberate
act of the operator. Its gate lists the live workers on each retiring protocol and asks for a
confirmation. The plan holds each contract step, so a runner can stop before it. A runner never
applies one.

**The plan is a generated and checked artifact, but it is not a governed surface.** Each package
embeds the plan of its own release, so no reader uses a plan from another release. `formatVersion`
lets a runner refuse a plan whose format it does not know, before it sends a query. Each runner must
give the same outcome and the same sentence as the TypeScript runner. This is a parity requirement
that the conformance fixture checks, not a SemVer promise. The human-readable output of the CLI is
not governed ([versioning](../versioning.md)), and the sentences are not governed either. A later
decision can add the plan to [the governed surfaces](../versioning.md#governed-surfaces). A later
decision cannot easily remove a promise.

**The plan holds every step from the baseline, as plain JSON.** A database at the baseline must
migrate through each step, so no step can be omitted. The plan is about 5.1 MB, and about 0.93 MB
with gzip. Plain JSON keeps a change readable in a diff, and a runner needs no decompression
library. The package archives compress the file. A runner can keep the plan out of a binary that
does not migrate, for example with a Go package or a Rust feature of its own.

**The lock timeout is a placeholder.** A caller of `migrateSchema` can set `lockTimeoutMs`, so the
plan cannot hold one value. Each transactional script holds the token
`__WORKHORSE_LOCK_TIMEOUT_MS__` exactly once. The plan gives the default, 5000 ms.

## Consequences

A schema change still changes `SCHEMA_MIGRATIONS`, `sql/migrations/`, and
`sql/schema/current.sql`. `pnpm sql-catalogues:generate` then writes the plan and its copies. The
four files are identical, so Git stores one object for each version of them.

Each runner sends the sentences of the TypeScript runner. One of them names `installSchema`, which
is a TypeScript function. A change to that sentence is a separate decision, because it changes the
TypeScript error text too.

Until the Python, Go, and Rust runners ship, a user of those SDKs still uses the Node.js CLI.
`docs/schema-lifecycle.md` and `docs/compatibility.md` change when the runners ship.

The output of a connection that a native command cannot open follows the rules in [Connection
failure output of the schema
commands](../../protocol/README.md#connection-failure-output-of-the-schema-commands).
