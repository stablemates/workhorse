# Database schema lifecycle

## Current policy

Schema version 6 is the migration baseline and schema version 148 is current. `sql/schema/current.sql` is the tracked source and
`sql/schema.sql` is a build artifact for published packages. `sql/releases/` holds the frozen
clean-install artifact of every supported published release: `0006.sql` is 0.2.0, `0009.sql` is
0.2.1, `0023.sql` is 0.3.0, `0024.sql` is 0.4.0, `0043.sql` is 0.5.0, `0052.sql` is 0.6.0, `0064.sql` is 0.7.0, `0071.sql` is 0.8.0, `0073.sql` is 0.9.0, `0086.sql` is 0.10.0, `0089.sql` is 0.11.0, `0091.sql` is 0.12.0, `0104.sql` is 0.14.0, `0105.sql` is 0.15.0, `0106.sql` is 0.16.0, 0.17.0, and 1.0.0, `0109.sql` is 1.1.0, `0111.sql` is 1.2.0, `0112.sql` is 1.3.0, `0137.sql` is 1.4.0, `0138.sql` is 1.4.1, `0139.sql` is 1.4.2, and `0144.sql` is 1.5.0.
`sql/migrations/` holds the ordered steps that carry a baseline installation forward to the current
version; each new schema version adds one more step there.

**The migration chain begins at 0.2.0** ([ADR 0073](decisions/0073-prune-the-migration-chain-to-the-0-2-0-baseline.md),
amending [ADR 0053](decisions/0053-start-migrations-at-0-1-0-and-keep-them-additive.md)). The chain
began at 0.1.0, and 0.1.x produced no production install, so this project carries no database
forward from it. A database this project has agreed to carry forward exists from 0.2.0, so a schema
change is an upgrade rather than a reinstall. `sql/schema/current.sql` is no longer edited in place:
a change adds a migration step and applies the same change to the tracked source.

**Inside a major line, a migration only adds.** It may add a function, a view, a column, a table, or
an index. It may not rename, drop, or change the meaning of anything a supported release reads or
writes. A function is superseded by adding the next `_vN` beside it and retaining the old one; the
old one is removed at the next major release, never before. Every function already carries a
suffix, so every one of them can be superseded this way. Migration 0025 is the one exception; see
[The fast-tier cutover](#the-fast-tier-cutover). A migration can also replace the body of an
existing `_vN` function and keep its suffix when the change stays compatible; see
[When a function body change keeps its suffix](#when-a-function-body-change-keeps-its-suffix).

That rule is what makes a rolling deployment safe. A pipeline migrates the database before any
process from the new release starts, and every still-running process keeps working, because the
schema only grew.

Migration 0052 asks one more step of an installation that runs cold exporters. Stop every exporter
and let each finish its object and manifest uploads before the migration runs. Keep cold export
enabled, so retention keeps waiting for the export. Restart the exporters once the migration has
committed. The migration repairs the export ledger, but it cannot stop an upload already in flight;
see [the cold export guide](guides/335-cold-export.md#a-day-is-a-utc-day). An installation that never
enabled cold export needs no extra step.

Migration 0096 asks the same step. It fences each segment that is exporting, so the export of that
day starts again after its snapshot frontier. The fence cannot stop an upload already in flight.
Such an upload can write an earlier read of the day over the newer object
([ADR 0121](decisions/0121-export-a-cold-day-after-its-snapshot-frontier.md)).

Every schema change ships as an ordered, immutable step:

1. Add `sql/migrations/<NNNN>-<slug>.sql`. Its first line declares the step's kind, for example
   `-- workhorse-migration: {"kind":"additive"}`; a contract step writes
   `-- workhorse-migration: {"kind":"contract","retiresProtocolVersions":[<vN>]}`. The rest of the
   file is only the schema change body. A step that must run outside a transaction adds
   `"execution":"nontransactional"` to the same declaration; see
   [Non-transactional steps](#non-transactional-steps). The runtime supplies the transaction, the
   advisory lock, the starting-version validation, and the version bookkeeping. A body that
   contains a top-level `BEGIN`, `COMMIT`, `ROLLBACK`, `START TRANSACTION`, statement-ending `END` or
   `ABORT`, or `PREPARE TRANSACTION` is rejected before execution.
2. Apply the same change to `sql/schema/current.sql`, increment `WORKHORSE_SCHEMA_VERSION`, and add
   the step to `SCHEMA_MIGRATIONS` in `typescript/core/src/schema.ts` with its description and
   kind. The file's declaration and the entry must agree, and the runner refuses a step whose two
   declarations disagree. Clean
   installation inserts one `workhorse.schema_migration` row per lineage version from the baseline
   up, and a migrating database appends one row per step it applies, so both paths record every
   version from the baseline to the current one. A database installed before the chain was pruned
   also carries the rows below the baseline that it really applied.
   Check each new routing field, admission rule and durable record against the
   [checkpoint fork rules](decisions/0145-fork-from-one-verified-checkpoint.md). A new version
   disables new forks until a migration updates the exact version check in
   `preview_checkpoint_fork_v1`. Test both installation paths before you enable forks again.
3. Advance the compatibility manifest (`protocol/v1/manifest.json`,
   `protocol/v1/compatibility.json`) with the same schema version, then run
   `pnpm sql-catalogues:generate`. It writes the client bounds into every SDK's generated statement
   catalogue. It also writes the [schema plan](../sql/README.md) and its package copies, which hold
   the rendered queries of the new step. The package build generates its clean-install artifact
   from the tracked source.
4. When a version has shipped in a published release, freeze its clean-install artifact as
   `sql/releases/<NNNN>.sql`. Released artifacts and released migrations are never edited, and a
   released migration never renames a function or reinterprets its `_vN` suffix. Record the digests
   of the newly released files in `sql/released-digests.json`, as
   [the release process](releasing.md#release-train) states.

`typescript/core/test/schema-migrations.test.ts` iterates
whatever it contains, so the released-artifact check starts running by itself when the first
artifact lands. That test installs each released artifact, populates it, migrates it with
`migrateSchema`, and requires the `pg_dump --schema-only` result to match a clean installation of
the current artifact exactly. It also verifies the framework contract on a small synthetic fixture
chain: bookkeeping rows, gap rejection, transaction-control rejection, and atomic rollback of a
failing step.

A schema dump speaks for shape, not for rows, so the suite proves data survival separately.
`typescript/core/test/support/populated-schema.ts` seeds each artifact before it is migrated,
through the released schema's own SQL functions wherever one exists. The seed holds a task in every
state the schema can carry, a task set whose history spans more than one partition, a schedule with
its fired occurrence, a checkpoint and a wait, audit records, and a concurrency and a rate limit
policy. The test reads every seeded row back after the migration and compares whole rows by value,
because a count would pass a migration that rewrote a column. Rows are projected to the columns the
released artifact had, so an additive migration leaves the comparison alone.

The demo deployment remains the recurring rehearsal on real data, migrating from its pipeline
against a database it writes to continuously (`typescript/demo/DEPLOYMENT.md`). The suite is the
cheap, reproducible counterpart to it.

`installSchema(database)` is explicit. It installs a clean database and accepts an already-installed
schema only when it exactly matches the current canonical version. It is not an upgrade mechanism.
Framework mounts call `assertSchemaCompatible(database)` and never create, seed, or alter database
objects. A refusal throws `SchemaCompatibilityError`. Catch that type when a caller must act on the
verdict rather than log it: its `code` names the refusal in the vocabulary Python's
`ProtocolCompatibilityError` and Go's `CompatibilityError` share, and `installedVersion` and
`expectedVersion` name the two versions that disagree. A database the check cannot read at all
throws a plain error instead, because an unreachable database says nothing about versions.

`migrateSchema(database)` is the explicit upgrade API. It rejects an uninstalled schema, versions
below the baseline, versions newer than the runtime, mixed version rows, and gaps in the ordered
plan. `workhorse schema migrate` exposes the same step from the CLI. An already-current schema is
left unchanged. The current baseline needs no incremental migration.

### Native schema runners

From Workhorse 1.2.0, the Python, Go, and Rust SDKs install and migrate the schema without Node.js.
With 1.1.0 and earlier, Python, Go, and Rust use the Node.js CLI. Each SDK has the
`workhorse-schema install` and `workhorse-schema migrate` commands and a library call. Each runner
sends the queries of the schema plan that its package holds. Thus it applies the same guards and
gives the same sentences as `installSchema` and `migrateSchema`
([ADR 0128](decisions/0128-drive-sdk-schema-runners-from-a-pre-rendered-schema-plan.md)). Step 3 of
the procedure above writes the plan and its copies. `protocol/README.md` states the procedure of a
runner, and `protocol/v1/schema-runner.json` checks each runner against it.

| SDK    | Command                                                                                | Library call                                                       |
| ------ | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Python | `workhorse-schema install`, `workhorse-schema migrate`                                 | `install_schema`, `migrate_schema` in `workhorse.schema`           |
| Go     | `go run github.com/stablemates/workhorse/go/cmd/workhorse-schema install` or `migrate` | `schema.Install`, `schema.Migrate`                                 |
| Rust   | `workhorse-schema install`, `workhorse-schema migrate`, with the `cli` feature         | `workhorse::schema::install_url`, `workhorse::schema::migrate_url` |

A native runner stops before a contract step and reports it, as `workhorse schema migrate` does.
`workhorse schema contract` and `workhorse schema status` exist only in the Node.js CLI. Thus a
deployment that gates on `workhorse schema status --json`, or that applies a contract step, still
runs the Node.js CLI for that command. In this page, `workhorse schema migrate` also means the
`workhorse-schema migrate` command of each native runner.

### When a function body change keeps its suffix

Most migrations replace the body of an existing `_vN` function with `CREATE OR REPLACE FUNCTION`.
A client calls the function by its name and suffix, so the body change reaches every client at the
commit. This rule tells you when the change can keep the suffix, and when it needs a successor
([ADR 0109](decisions/0109-keep-a-function-suffix-when-a-body-change-stays-compatible.md)).

A migration can replace the body of a `_vN` function and keep the suffix when all of these stay
compatible:

1. The function name, and the types, defaults, and order of its arguments.
2. The result columns, their types, and their order.
3. Each behavior that the documentation, a protocol fixture, or `docs/compatibility.md` states as a
   guarantee. A client that follows the documentation of an earlier release keeps working. For
   a result row order, a fixture assertion alone does not make a client guarantee.

These changes are compatible:

- A correction of a defect.
- A performance change.
- A new input that the function accepts, when the earlier body rejected it. Migration 0075 is an
  example: `enqueue_throttle_v1` now accepts throttle on a fast-tier queue.
- A new row in a result.

A result row order is a client guarantee only if the documentation tells clients that they can
rely on it. A change to a guaranteed order breaks condition 3, so it must use a successor. A
protocol fixture can pin an order that no document offers to clients as a guarantee. If no SDK
reads the rows by position, that order can change with the body. The same migration must then
update the fixture and the documentation that describes the order. Migration 0079 is an example:
it changes the order of the maintenance phases and updates the fixture and the documentation.

A change that breaks one of the three conditions needs a successor. These changes need one:

- A different result for an input, when the documentation states the earlier result.
- A rejection of an input that the documentation states the function accepts.
- A new meaning for a stored value that a supported release reads or writes.

Add the successor as `<name>_v<N+1>` beside the function. Keep the earlier function until a
contract step retires its protocol version
([ADR 0057](decisions/0057-retain-superseded-functions-and-contract-on-the-operators-schedule.md)).
The header comment of a migration must state why its body changes stay compatible.

## Migration execution contract

`applySchemaMigrationPlan` wraps every step in one transactional script:

1. `BEGIN`, then `pg_advisory_xact_lock(hashtext('workhorse:schema-migration'))`, so concurrent
   migrators serialize.
2. A guard that requires exactly one `workhorse.schema_version` row equal to the step's starting
   version, raising otherwise. The guard runs after the lock, so a competing migrator that
   committed first fails this check rather than reapplying the step.
3. The migration body, under `SET LOCAL lock_timeout` of `SCHEMA_MIGRATION_LOCK_TIMEOUT_MS`
   (5 seconds). The timeout bounds how long the body waits to acquire a table lock. It does not
   bound how long the body holds one; see
   [Backfills and constraints on large tables](#backfills-and-constraints-on-large-tables).
4. Bookkeeping: advance `workhorse.schema_version`, refresh its `installed_at`, and insert the
   step's row into `workhorse.schema_migration`.
5. `COMMIT`. Any error rolls the entire step back; the schema is either at the starting version or
   at the target version, never between.

When a step fails because a concurrent migrator already committed the same step, the plan runner
re-reads the version and continues; that outcome is indistinguishable from its own success. Any
other failure surfaces as `Workhorse migration <file> failed and was rolled back`. The error keeps
the PostgreSQL error as its `cause`, and `workhorse schema migrate` prints that cause after the first
line; see [Backup, rollback, and failed-migration recovery](#backup-rollback-and-failed-migration-recovery).

### Non-transactional steps

A few PostgreSQL statements refuse to run inside a transaction block. One is `CREATE INDEX CONCURRENTLY`.
An ordinary `CREATE INDEX` holds `SHARE` on its table until the
step commits, so every write to that table waits for the whole build, while the concurrent form
takes `SHARE UPDATE EXCLUSIVE` and lets writes through.

A step opts into that by declaring `execution` in both places its kind is declared:

```
-- workhorse-migration: {"kind":"additive","execution":"nontransactional"}
```

and `execution: "nontransactional"` on its `SCHEMA_MIGRATIONS` entry. The runner refuses a step
whose two declarations disagree, exactly as it does for `kind`. Omitting `execution` means
`transactional`. Every step before this option existed was transactional, and a step should stay
transactional unless a statement in it cannot be.

Migration 0138 sends a `DO` statement outside a transaction. The `COMMIT` inside its quoted body
ends each batch of up to 5,000 outcomes. It is not a top-level transaction command.
If the step stops, the version stays at 136. A retry skips outcomes that already have a queue name.

Migration 0140 waits up to 5 seconds for the lock to add two nullable columns to `task_group`.
The statement sets this limit even if you configure a different lock timeout in the runner.
The error message can show the configured timeout instead of the 5-second limit.
It releases the lock before it builds `task_group_callback_retry_idx` concurrently. It checks for
an invalid index before and after the build. If the step stops, the version stays at 138. A rerun
keeps the columns, a valid index and any retry schedule that a group already has.

Such a step buys availability with atomicity, and the resume semantics follow from that:

1. The starting-version guard runs first, so a database at the wrong version is never touched. It
   cannot be held across the body, because the body runs outside the transaction that would hold
   it.
2. The runner sends each statement of the body on its own, outside an explicit transaction.
   The runner does not set `lock_timeout` for the body. A statement can set its own local limit.
3. Bookkeeping runs last, in its own transaction, behind the advisory lock and behind a repeat of
   the guard. A peer migrator that got there first wins the step; this one fails the guard, and the
   runner accepts that outcome as the peer's success.

So a failure part-way leaves the earlier statements applied while the schema stays at the starting
version, and the rerun reapplies the body from the beginning. **Every statement in a
non-transactional body must therefore be idempotent**: write `CREATE INDEX CONCURRENTLY IF NOT
EXISTS` rather than `CREATE INDEX CONCURRENTLY`. The runner reports this shape distinctly, as
`failed part-way and rolled nothing back`, so it is never mistaken for an atomic rollback.

One leftover needs an operator's hand. A failed `CREATE INDEX CONCURRENTLY` leaves an invalid
index behind, and `IF NOT EXISTS` on the rerun sees that name taken and skips the build, so the
index stays invalid forever. Before rerunning a failed non-transactional step, list them and drop
what it left:

```sql
SELECT indexrelid::regclass AS index
FROM pg_index
WHERE NOT indisvalid AND indrelid::regclass::text LIKE 'workhorse.%';
```

```sql
DROP INDEX CONCURRENTLY IF EXISTS workhorse.<index>;
```

Migration 0102 first checks for that leftover, and a new concurrent build should do the same. A
`DO` block raises an error if an index of the same name exists and is not valid, and the error text
names the `DROP INDEX CONCURRENTLY` statement. Thus a rerun cannot record the step while the index
is invalid. `workhorse schema migrate` prints that error text on its `Cause:` line. Migration 0070
has no such check.

`workhorse schema status` finds each invalid index. It reports each index in the `workhorse` schema
that PostgreSQL marks not valid or not ready. The text output gives two lines for each index, and
`--json` gives an entry in `schema.invalidIndexes`. Each entry gives the `DROP INDEX CONCURRENTLY`
statement and the migration step that builds the index again. If the schema is past that step,
`workhorse schema migrate` does not run it again: run the `CREATE INDEX CONCURRENTLY IF NOT EXISTS`
statement of that step yourself. On a healthy database the list is empty and the text output has no
line for it.

An invalid index does not change the exit code of `workhorse schema status`, because this runtime
does not refuse the schema. A deployment gate that must stop on an invalid index reads
`schema.invalidIndexes`. A concurrent build that still runs also shows as not valid, so drop an
index only when no build of it runs.

### Backfills and constraints on large tables

An `ALTER TABLE` that adds a column or a constraint takes `ACCESS EXCLUSIVE` on its table. That
lock blocks every read and write of the table, and PostgreSQL holds it until the step commits.
Anything else the same step does to that table therefore runs while claims and completions wait.
Three kinds of statement make that wait proportional to the table's size:

- **An inline `CHECK` on `ADD COLUMN`.** PostgreSQL scans every row to verify it.
- **A backfill `UPDATE`.** It rewrites every row it matches.
- **`VALIDATE CONSTRAINT`.** It scans every row. It needs only `SHARE UPDATE EXCLUSIVE` on its
  own, but in the same transaction as the `ALTER` it inherits the stronger lock. Adding the
  constraint `NOT VALID` and validating it in one step therefore gains nothing.

An `ALTER TABLE` can also do the scan itself, while it holds its own `ACCESS EXCLUSIVE` lock. Three
more statements make the lock time proportional to the table's size:

- **`ALTER COLUMN ... SET NOT NULL`.** PostgreSQL scans every row to verify the condition. It skips
  the scan only when a validated `CHECK (column IS NOT NULL)` already proves it.
- **`ALTER COLUMN ... TYPE`.** PostgreSQL rewrites every row of the table, unless the old type and
  the new type have the same binary form.
- **`ADD COLUMN ... DEFAULT` with a volatile default**, such as `clock_timestamp()` or
  `gen_random_uuid()`. PostgreSQL rewrites the table to store a value in each row.

`lock_timeout` does not help here. It bounds only the wait to acquire the lock, not the time the
step holds it once acquired.

A step that adds a column to a table the worker writes on every claim follows this pattern instead.
Each numbered item is its own migration step, so each commits and releases its locks before the
next begins:

1. **Add the shape.** `ADD COLUMN` with a constant default and no inline `CHECK`, then
   `ADD CONSTRAINT ... NOT VALID`. PostgreSQL 11 and later store a constant default without
   rewriting the table, and a `NOT VALID` constraint checks only rows written after it exists. The
   step holds `ACCESS EXCLUSIVE` for a time its table size does not set.
   The default must satisfy the new constraint, because workers from the previous release keep
   inserting rows that omit the column until step 2 replaces their functions.
2. **Backfill.** Replace the functions that write the table so that they maintain the new column,
   then run the backfill `UPDATE` in the same step. The backfill takes row locks only, so writers
   to other rows proceed. Putting both in one step leaves no window where a writer skips the
   column after the backfill has passed its row.
3. **Validate.** `ALTER TABLE ... VALIDATE CONSTRAINT` alone. It takes `SHARE UPDATE EXCLUSIVE`,
   which lets reads and writes through while it scans.

Step 1 still queues behind any long transaction on the table, and every later statement on the
table queues behind step 1. The 5-second `lock_timeout` bounds that stall. When it expires, the
step rolls back and the deployment reruns it.

To make an existing column `NOT NULL`, use the same split. Each numbered item is its own step:

1. `ALTER TABLE ... ADD CONSTRAINT <name> CHECK (<column> IS NOT NULL) NOT VALID`.
2. `ALTER TABLE ... VALIDATE CONSTRAINT <name>`. The scan takes `SHARE UPDATE EXCLUSIVE`, so reads
   and writes continue.
3. `ALTER TABLE ... ALTER COLUMN <column> SET NOT NULL`, then `DROP CONSTRAINT <name>`. The
   validated check proves the condition, so PostgreSQL does not scan the table.

A large backfill can also run as bounded batches in a non-transactional step, so that no single
transaction holds many row locks. Each batch must then be idempotent; see
[Non-transactional steps](#non-transactional-steps).

`typescript/core/test/schema-migration-statements.test.ts` rejects a transactional step that does
one of these:

- It adds a column with an inline `CHECK`.
- It updates, deletes from, or validates a constraint on a table that it altered.
- It uses `SET NOT NULL`, `ALTER COLUMN ... TYPE`, or `ADD COLUMN` with a default that is not a
  constant, on a table that an earlier step or the baseline created.

A step can use the statements of the last item on a table that the same step creates, because that
table has no rows. The test also accepts `SET NOT NULL` when an earlier step validated a
`CHECK (column IS NOT NULL)` on that column outside a `DO` block. That check and its column must
still exist with the same names when the `SET NOT NULL` runs. It accepts a literal, a cast of a
literal, and `now()` as a constant default. The test also reads the `DO` blocks of the step for the
statements of the last item. The shipped steps that it exempts are listed in the test with their
reason.

On a dedicated PostgreSQL 18 container, a step that added, backfilled, and validated a column on
`task_runtime` in one transaction stalled single-row updates for 1–2 seconds at 2,000,000 rows. The
split pattern kept them under 20 ms at the same size, apart from host noise that also appeared with
no migration running.

### Shipped migrations that block writes

An ordinary `CREATE INDEX` holds `SHARE` on its table until the step commits. While the index
builds, every insert, update, and delete on that table waits. Reads continue. The build time
increases with the number of rows in the table, and the 5-second `lock_timeout` does not bound it.

**Migration 0061 blocks writes to `workhorse.fast_task_outcome`.** The step
`0061-bound-the-scan-cost-of-fast-dead-letters-statistics-and-repeated-ticks.sql` takes the schema
from version 59 to version 60. It builds `fast_task_outcome_failed_finished_idx` without
`CONCURRENTLY`. A database runs this step when it migrates from schema version 25 through 59 to
0.7.0 or later, for example from 0.5.x or 0.6.x. While the step runs, a fast-tier task cannot
finish: a completion, a final failure, or a cancellation waits, because each writes an outcome
row. If no queue used the fast tier, the table is empty and the build is short. A database below
schema version 25 needs no preparation, because migration 0025 creates the table empty.

To keep fast-tier writes running, build the index concurrently before the upgrade:

1. Read the schema version with `SELECT version FROM workhorse.schema_version;`. Continue only if it
   is from 25 through 59.
2. Build the index outside a transaction, with the definition that migration 0061 uses:

   ```sql
   CREATE INDEX CONCURRENTLY IF NOT EXISTS fast_task_outcome_failed_finished_idx
     ON workhorse.fast_task_outcome (finished_at DESC, task_id DESC) WHERE state = 'failed';
   ```

   Use the definition exactly as shown. `IF NOT EXISTS` compares only the name, so migration 0061
   keeps an index with a different definition, and the schema then differs from a clean
   installation.

3. Make sure that the index is valid. The query must return `true`:

   ```sql
   SELECT indisvalid FROM pg_index
   WHERE indexrelid = 'workhorse.fast_task_outcome_failed_finished_idx'::regclass;
   ```

   If it returns `false`, the build failed. Remove the index with
   `DROP INDEX CONCURRENTLY IF EXISTS workhorse.fast_task_outcome_failed_finished_idx;`, then do
   step 2 again. Migration 0061 does not repair an invalid index, because `IF NOT EXISTS` skips it.

4. Run `workhorse schema migrate`. Migration 0061 finds the index and skips the build.

The processes of the earlier release keep working while the index exists. The index adds a small
cost to each failed fast-tier outcome that they write.

**A new step must not block writes with an index build.** A step that builds an index on a table
that an earlier step created uses `CREATE INDEX CONCURRENTLY IF NOT EXISTS` in a non-transactional
step; see [Non-transactional steps](#non-transactional-steps). A step can build an index without
`CONCURRENTLY` only on a table that the same step creates. PostgreSQL cannot build an index
concurrently on a partitioned table, so such a change needs its own rollout plan.

`typescript/core/test/schema-migration-statements.test.ts` rejects a step that does one of these on
a table that an earlier step or the baseline created. The test also reads the `DO` blocks of the
step, because a `DO` block cannot build an index concurrently.

- It builds an index without `CONCURRENTLY`.
- It adds a `PRIMARY KEY`, `UNIQUE`, or `EXCLUDE` constraint without `USING INDEX`.
- It runs `REINDEX` without `CONCURRENTLY`.

The test names migration 0061 as its one exemption, with the reason. Two earlier steps,
`0003-named-budgets.sql` and `0006-bounded-dashboard-reads.sql`, also built indexes without
`CONCURRENTLY`. Both start below the 0.2.0 baseline, so pruning the chain removed them
([ADR 0073](decisions/0073-prune-the-migration-chain-to-the-0-2-0-baseline.md)).

### Shipped migrations that repair names

**Migration 0085 renames a history partition that has the name of the wrong day.** Before that
step, a history partition name converted its date with the session `TimeZone`. Only a calendar day
that the session time zone skipped can produce a wrong name, for example 2011-12-30 in
`Pacific/Apia` or `Pacific/Fakaofo`. A partition of that day then got the name of the next day.
Before the repair, `retire_history_day_v1` for the next day dropped that partition, which holds the
rows of the wrong day.

The step reads the bounds of each child of `attempt_history` and `task_event` in the `workhorse`
schema. It renames only a child whose bounds cover exactly one UTC day and whose name is not the
name of that day. If the correct name is taken, the step raises a NOTICE that names both tables
and changes nothing.

The step takes `ACCESS SHARE` on each child while it reads the bounds. Each rename takes
`ACCESS EXCLUSIVE` on that one child. The 5-second `lock_timeout` of the migration body bounds both
waits. If a long transaction holds a child, the step fails and rolls back. The next
`workhorse schema migrate` tries it again. A database without such a name requests no
`ACCESS EXCLUSIVE` lock.

`workhorse.schema_migration` records the installed migration history. `workhorse.protocol_version`
independently records which SQL protocol versions the installed schema serves, so a protocol
revision is never inferred from a schema version. That table is also the compatibility ceiling: the
compatibility check of a client refuses an installed schema that no longer lists the protocol it
speaks, and a major release narrows the list when it removes a superseded function. A client
applies no ceiling of its own, because it cannot know at build time which later release will stop serving it. Schema versions and SQL function versions remain
separate: a migration may add `claim_v2` while retaining `claim_v1` for the rest of the major line.

## Expand and contract across deployments

This applies from 0.1.0. A change that spans application deployments rolls out in three releases,
so every running process version always finds the schema shape it expects:

1. **Expand.** A migration adds the new column, table, or function alongside the old one. New
   writes populate both shapes where needed. Old application versions keep working untouched.
2. **Migrate.** Application releases move reads, then writes, to the new shape. Backfills run as
   bounded, idempotent statements inside the expand or a follow-up migration, never as unbounded
   rewrites of large relations.
3. **Contract.** A later migration removes the old shape only after no supported application
   version reads or writes it. When the removal narrows `workhorse.protocol_version`, that step
   ships as a contract step the operator runs deliberately, not as part of `workhorse schema
   migrate`; see [Contract steps and the major boundary](#contract-steps-and-the-major-boundary).

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../site/public/diagrams/schema-expand-contract-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../site/public/diagrams/schema-expand-contract-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../site/public/diagrams/schema-expand-contract-dark.png">
  <img src="../site/public/diagrams/schema-expand-contract-light.png" width="960" alt="A change that spans deployments rolls out in three releases">
</picture>

Destructive or long-running changes require a separately rehearsed rollout with a documented
rollback or roll-forward decision before they ship. Dual-write compatibility views remain
rejected; the migration chain is the single authority.

## Backup, rollback, and failed-migration recovery

Take a backup before `migrateSchema` runs: a `pg_dump` of the database, or a provider snapshot or
PITR restore point. The migration framework has no down migrations by design; restoring the backup
is the rollback path, and it discards tasks enqueued after the backup, so stop producers first for a
clean rollback window. The absence of down migrations is the decision, not a gap in one: a reversed
migration cannot restore rows a forward step interpreted, so a restore is the only rollback that
means what it says
([ADR 0057](decisions/0057-retain-superseded-functions-and-contract-on-the-operators-schedule.md)).

Run migrations from a deployment step before any process from the new release starts. Processes
from the previous release keep running against the migrated schema, because inside a major line a
migration only adds. Only the two ends fail closed: `assertSchemaCompatible` and the SQL protocol
compatibility checks refuse a schema below the release's minimum, and refuse one whose
`workhorse.protocol_version` no longer lists the protocol the release speaks.

Verify between the two steps. `workhorse schema status --json` exits 1 when the running build would
refuse the installed schema, and reports `schema.compatible`, `schema.refusal`, and
`schema.refusalCode` for a deployment gate to read. The code is the one
`SchemaCompatibilityError.code` would carry, so a gate and the process that starts after it name
the same refusal. `schema.state` reporting `ahead` is not a failure; it is what a rollout in progress
looks like. Pending contract steps report under `schema.pendingContractSteps`, a separate field, so
a gate never mistakes the operator's own schedule for a pending pipeline migration.

A migration fails in two shapes, and they recover differently. Tell them apart before acting: ask
whether the migrating command reported an error, or whether the process running it died.

**The command reported an error.** The step rolled back atomically, so recovery is diagnose and
rerun:

1. Read the error. The first line names the failed step, also when PostgreSQL ended the session
   under the step. The lines after it give the cause that
   PostgreSQL reported: the `Cause:` line has the error text and the SQLSTATE, and the `Detail:`
   and `Hint:` lines show when PostgreSQL gives them. For some SQLSTATEs the command withholds a
   field, as the list after these steps states. The schema is still at the step's starting
   version; nothing partial persists.
2. Fix the environmental cause — privileges, disk, locks held by long transactions.
3. Rerun `migrateSchema`, `workhorse schema migrate`, or the `workhorse-schema migrate` command
   of your SDK. The plan revalidates and reapplies the failed step from its recorded starting
   version.

The command always shows the SQLSTATE. It shows the error text, DETAIL, and HINT that PostgreSQL
returns, apart from a field where PostgreSQL itself copies stored data:

- If the SQLSTATE starts with 22 (data exception), the command withholds the error text, DETAIL,
  and HINT, because they can quote the input value.
- If the SQLSTATE starts with 23 (integrity constraint violation), the command withholds DETAIL and
  HINT, because DETAIL quotes the failing row or the key value.

The withheld field shows as `withheld, because it can quote the values of a row or an input`. The
`workhorse-schema migrate` command of Python, Go, and Rust withholds the same fields. The
PostgreSQL server log keeps the full error. The command adds no connection URL, no connection
parameter, and no environment value to the output. A trigger or a function that an operator added
to a Workhorse table can put stored data into the error text of another SQLSTATE, and the command
then shows that data.

**The process running the migration died.** A killed client does not cancel its migration. The
PostgreSQL backend runs the step's script to `COMMIT` on its own, and only reports the outcome to a
client still there to read it. So the schema may have advanced, and no error was printed to anyone.
Never infer from a dead process that the step did not commit.

That backend also keeps the advisory lock until its current statement finishes and it next writes to
the closed connection. Until then it is a migrator holding the lock with nobody driving it, and a
rerun waits behind it without a deadline, printing nothing. The wait is unbounded by design: the
runner disables `lock_timeout` around the advisory lock so a genuine peer migrator is never cut off,
and the lock timeout in the migration contract above bounds table locks inside the body instead.

Recover by ending the abandoned backends, then reading the version:

1. List the backends holding or waiting on the lock. An interrupted rerun is itself a migrator, so
   expect more than one:

   ```sql
   SELECT a.pid, a.state, l.granted, now() - a.xact_start AS age
   FROM pg_stat_activity a
   JOIN pg_locks l ON l.pid = a.pid
   WHERE l.locktype = 'advisory' AND a.datname = current_database();
   ```

2. End every one whose client is gone, with `pg_terminate_backend(pid)`. Terminating only the holder
   hands the lock to a queued backend, which then commits its own step unattended.
3. Read `workhorse.schema_version`. It says whether any of those backends committed.
4. Rerun `workhorse schema migrate` from that version. An already-current schema is left unchanged,
   so the rerun is safe whichever answer step 3 gave.

`workhorse schema status` answers whether this build accepts the installed schema. It does not
answer whether a migration finished. While a step is uncommitted, the command reads the
pre-migration version, reports it as current and compatible, and exits 0, because an uncommitted
transaction is invisible to it. Do not gate on it to decide that a migration which lost its process
completed; read `workhorse.schema_version` once the lock is free.

An uncommitted `ALTER TABLE` also holds `ACCESS EXCLUSIVE` on its table, so reads of that table
block for as long as the abandoned backend lives. `workhorse.schema_version` and
`workhorse.protocol_version` stay readable throughout, which is why they are what to read during an
incident.

If a migration cannot succeed because the released step itself is defective, do not edit it. Ship a
new release whose next migration corrects the result, or restore the backup and hold the old
release. Rerunning an unchanged defective step fails the same way and changes nothing, so the rerun
in the first procedure above is safe but not a fix. `workhorse schema status` reports the installed
schema version, the installed protocol versions, and PostgreSQL support at any point in this process.

## Supported upgrade window

A client accepts an installed schema at or above its own minimum and applies no upper bound of its
own, because the additive rule guarantees that a newer schema still carries every function an older
release calls.

The objects that the release calls give a lower bound for that minimum.
`scripts/sql-schema-floor.ts` reads `sql/releases/` and `sql/migrations/` in schema-version order for the version that introduced each `workhorse.`
function, table, and view. It dates a migration by the version its `SCHEMA_MIGRATIONS` step reaches
rather than by its file number, because some file numbers are reserved. It then reads every name the three generated statement catalogues and the
three dashboard read models write into SQL. `scripts/sql-schema-floor.test.ts` requires
`protocol/v1/manifest.json`'s `schema.minimumVersion` to cover the newest of those introductions. It
also requires the floor to stay at or below `schema.installedVersion`, so a release always accepts
its own clean installation.

The floor also covers changes in behavior that the release requires. For example, version 118
identifies the source of a redrive refusal and checks the task type in a dry run. The compatibility
check refuses an earlier schema before the call. Because the pipeline migrates before any process from the new release starts, that
refusal never reaches a rolling deployment.

The documentation states the current schema version in a few sentences. `scripts/doc-schema-versions.test.ts`
holds them to the code. It requires the last `SCHEMA_MIGRATIONS` step to name the highest file in
`sql/migrations/` and to reach `WORKHORSE_SCHEMA_VERSION`. Then it requires these sentences to
state the same numbers:

- In `docs/features.md`, the schema version and SQL protocol of the snapshot and of the Versioned
  SQL API row.
- In the upgrade section of the newest release in `docs/upgrading.md`, the last migration, the
  target schema version, the last row of the migration table, and the new schema floor.

Thus a migration that changes the schema version fails the test until it updates these sentences.

The bound closes only when the installed schema stops serving the client's protocol,
which is one deliberate step and not a version number: a major release still adds, and the operator
narrows the schema later with `workhorse schema contract`. Until that step runs, a client from the
previous major keeps working against a schema in the new major line.

`workhorse.protocol_version` is where the installed schema states that bound, and
`assertSchemaCompatible`, `AssertSchemaCompatible`, and `assert_compatible` read it in the same
statement that reads the schema version.

**1.0.0 is not that boundary** ([ADR 0054](decisions/0054-define-what-1-0-0-promises.md)). It removes
no superseded function and narrows `workhorse.protocol_version` by nothing, so a 0.x client keeps
working against a 1.0.0 schema and the upgrade is an ordinary rolling deployment. Removals
accumulated during 0.x wait for the first contract step of the 2.x line, except the removals
[migration 0025](#the-fast-tier-cutover) made. A breaking change to this
surface is a narrowing of `workhorse.protocol_version`, not a schema-version bump.

A superseded function is retained until a major release has shipped that supersedes it **and**
twelve months have passed since the release that shipped its successor, whichever is later
([ADR 0057](decisions/0057-retain-superseded-functions-and-contract-on-the-operators-schedule.md)).
Retention is not support: keeping the old function beside the new one costs schema size and nothing
else, so it is promised on a date rather than on a release number. `SECURITY.md` states which
released versions receive fixes, and `docs/compatibility.md` records the range each release supports.

A database at or above the baseline may lag arbitrarily far behind. Every step from the baseline
upward stays in `sql/migrations/` and in `SCHEMA_MIGRATIONS`, so such a database migrates forward
with `workhorse schema migrate` — up to the first contract step, where the run stops and reports the
step it stopped before. Crossing that step takes one `workhorse schema contract` run, after which
`migrate` continues. An operator never skips a step: the runner applies every intervening step in
order.

**A database below the baseline is stranded, and that is deliberate.** The chain was pruned to the
0.2.0 baseline because 0.1.x had no production install
([ADR 0073](decisions/0073-prune-the-migration-chain-to-the-0-2-0-baseline.md)). `migrateSchema`
refuses a schema below the baseline and names Workhorse 0.2.1, which is the last release carrying
the dropped steps: migrate to the baseline with that release, then upgrade. A 0.1.4-shaped database
cannot take even that route and is reinstalled, which is what 0.1.5 already required of it.
Pruning is not the standing rule. It was available here because the line had no production install,
which is decided by evidence rather than by age, and a published version that anyone runs stays in
the chain.

## The 1.0.0 boundary

There is no schema freeze ([ADR 0055](decisions/0055-the-1-0-0-schema-boundary-adds-no-migration.md)).
The schema grows additively through 0.x, across 1.0.0, and through 1.x. In-place editing of
`sql/schema/current.sql` already stopped, at 0.1.0.

**1.0.0 adds no migration step.** Its `WORKHORSE_SCHEMA_VERSION` equals the last 0.x minor's,
`sql/migrations/` gains no file, and no new artifact is frozen under `sql/releases/`. The last 0.x
minor carries the final schema change before the boundary, and the release train for 1.0.0 opens
once that release ships. A schema change proposed after the train opens belongs to 1.1.0. A defect
found during the train is fixed by publishing another 0.x minor, never by adding a migration inside
1.0.0.

So the upgrade from the last 0.x to 1.0.0 is the ordinary one:

1. Run `workhorse schema migrate` from the deployment pipeline. It is a no-op at this boundary and
   is still run, because a procedure that special-cases one release teaches the wrong procedure for
   the releases after it. `migrateSchema` leaves an already-current schema unchanged.
2. Roll the fleet onto the 1.0.0 packages.

There is no swap-only upgrade path and no separate migration guide. The three statements a 0.x
reader is given at the boundary are in the 1.0.0 changelog entry and on the site's compatibility
page ([ADR 0054](decisions/0054-define-what-1-0-0-promises.md)).

Two mechanisms hold the rule. The release checklist compares the 1.0.0 candidate against the last
0.x minor and requires an unchanged schema version, no added migration, and no added released
artifact. `typescript/core/test/schema-migrations.test.ts` requires every frozen artifact to migrate
to a schema byte-identical to a clean installation, which is what catches drift in any release, not
only this one. No baseline digest is pinned.

## The fast-tier cutover

Migration `0025-add-a-fast-task-tier.sql` adds the fast tier and SQL protocol version 5. It is also
a contract step, although it ships in a minor release. Its first line declares
`{"kind":"contract","retiresProtocolVersions":[1,2,3,4]}`.

The step narrows `workhorse.protocol_version` from versions 1 through 4 to exactly 5. It drops
`fire_due_schedules_v1` and `sync_schedule_definitions_v1`, which protocol 2 superseded with their
`_v2` forms. It retains no shim, so a client built for protocol 4 fails its compatibility check at
startup instead of calling a missing function. `MINIMUM_PROTOCOL_VERSION` and `PROTOCOL_VERSION` are
both 5. Migration 0025 set `schema.minimumVersion` in `protocol/v1/manifest.json` to 25; later
migrations raised it, and 0.5.0 requires 43.

[ADR 0077](decisions/0077-add-a-fast-task-tier-that-records-one-outcome-row-per-task.md) §6 allows
this for one release. It amends
[ADR 0057](decisions/0057-retain-superseded-functions-and-contract-on-the-operators-schedule.md) in
timing only: the step ships without the major boundary and without the twelve-month retention
window. The exception rests on the premise of
[ADR 0073](decisions/0073-prune-the-migration-chain-to-the-0-2-0-baseline.md) that the Workhorse
demo is the only installed instance, so one offline cutover replaces a rolling one. From the next
release, ADR 0053 and ADR 0057 apply unchanged.

The cutover is offline:

1. Stop every worker and every producer.
2. Run `workhorse schema migrate`. It applies nothing past schema version 24 and reports the pending
   contract step.
3. Run `workhorse schema contract --yes`, which applies migration 0025 and stops at schema
   version 25.
4. Run `workhorse schema migrate` again. It applies the additive steps after 0025 and reaches the
   release's schema version, 43 for 0.5.0.
5. Start the new release.

Every queue starts full-tier, so live tasks stay where they are and no history needs a backfill.
Nothing changes until an operator moves an empty queue to the fast tier.

## Contract steps and the major boundary

A major release adds; it does not remove. Its migrations are additive like every other migration,
and it keeps serving every protocol its predecessor served, so a major upgrade is an ordinary
rolling deployment and a fleet on the previous major keeps running while the new one rolls out.

Removal is a **contract step**: a separate migration, shipped by the new major line, that drops
superseded functions and narrows `workhorse.protocol_version`. Its `SCHEMA_MIGRATIONS` entry and
the file's first line both declare `kind: "contract"` and name the retiring protocol versions, and
`workhorse schema migrate` stops before it and reports the step rather than applying it. Migration
0025 is the one contract step shipped outside a major line; see
[The fast-tier cutover](#the-fast-tier-cutover).

The operator applies it with `workhorse schema contract --yes`, once their own fleet is entirely on
the new major. The command applies exactly one pending contract step under the same advisory lock,
starting-version guard, and atomic rollback as every other step. Before `--yes` it applies nothing:
it reports the step, names every worker on a retiring protocol that heartbeated inside its lease —
including workers whose SDK predates the reporting columns and names no protocol — and states that
producers never register, so the registry is evidence and never proof that no caller remains. When
the pending step is additive instead, it says to run `workhorse schema migrate`.

The evidence is three nullable `workhorse.worker_registry` columns carried by the schema baseline:
`client_protocol_version`, `sdk_language`, and `sdk_version`. Each SDK stamps its own values at
registration and on every heartbeat that refreshes the row. `worker_client_protocols_v1()` groups
the workers whose last heartbeat falls inside their own `lease_ms` by the protocol version they
reported, and `workhorse schema status --json` reports it under `fleet`. A client that calls the SQL
protocol directly without reporting the three is counted under a null protocol version, which is the
population a contract step must not assume away. Producers never register, so this is evidence about workers and never an inventory
of every process using the database.

Two consequences follow. `workhorse.protocol_version` is operator state rather than release state,
so two databases at the same schema version may serve different protocol sets; the compatibility
check is unaffected because it reads that table instead of inferring a bound from the schema
version. And a clean install of a major line installs the contracted shape while a database migrated
into it keeps the retained functions until it contracts. The dump-equality guarantee that
`typescript/core/test/schema-migrations.test.ts` enforces is therefore scoped to inside a major line;
it catches drift in every release up to the first contract step, and that step is what will need it
restated.

`dashboard_*_v1` views are schema objects under the same rules. A migration may add a column to a
shipped view and may not remove one, retype one, or change what one means; a new shape is
`dashboard_*_v2` beside it, retained and contracted on the same schedule. A core upgrade therefore
never requires a dashboard release inside a major line.

## Application data

Application data is outside this lifecycle. Representative tasks, schedules, audit records, and
other seed or reset behavior live in `typescript/demo/` and are not shipped as core migrations.
The demo recreates its purpose-guarded database in development and preserves it in the production
shape.
