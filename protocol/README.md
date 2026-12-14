# SQL protocol conformance fixtures

`v1/manifest.json` identifies the fixture format, SQL protocol, compatible schema, supported client
range, required capabilities, and TypeScript contract sources. A client must read compatibility
metadata and refuse mutations before it executes a fixture when either version is outside the
declared range.

`v1/governed-surface.json` records the SQL surface a supported release reads: every governed
function with its argument and result types, every governed view and table with its governed
columns, and the internal helpers listed beside them. `scripts/generate-sql-catalogues.ts` derives
it from `v1/manifest.json`, the three dashboard backends, and the published `dashboard_*_v1` views,
then classifies a change against it. The generator adds to the file and never drops from it, so
`pnpm sql-catalogues:check` fails a removed or retyped entry by name and passes an addition. See
[What SemVer governs](../docs/versioning.md#the-governed-sql-surface) for the membership rule.

`v1/scenarios.json` is an ordered list of raw PostgreSQL calls. Each step supplies SQL, positional
parameters, canonical result rows, optional captured values, and optional structured error fields.
A structured error pins `code`, `message`, and optionally `detail` and `hint`. SQLSTATE `P1001` to
`P1010`, apart from `P1004`, carry their fields as a JSON object in DETAIL, and DETAIL stays
authoritative. From schema version 77, each also sets HINT to the same JSON text, because Npgsql
hides DETAIL by default. A runner parses an expected `hint` as JSON and matches it as it matches
`detail`.
`P1019` identifies a claim without a matching handler version. It rolls back the statement
and has no structured fields. Match the code itself, not a range. This protocol assigns no
meaning to `P1011` through `P1018`.
Objects containing only `$ref` reuse a captured value. Objects containing only `$type` accept a
dynamic PostgreSQL value of `uuid`, `timestamp`, `integer`, or `string` while all surrounding JSON
remains exact.
All seven SDKs execute every scenario: TypeScript, Python, Go, Rust, Ruby, the JVM, and .NET. The
dashboard conformance tests do not read this file. They read `dashboard/v1/conformance.json`.

`v1/compatibility.json` is the language-neutral refusal table. Each case gives an installed schema
version, a client protocol version, the protocol versions the schema serves, and whether the client
must accept the schema. All seven SDKs execute every case.

`v1/interpreter.json` tests the independent fixture interpreters without involving PostgreSQL. It
pins matcher acceptance and rejection, normalized values, reuse of captured values, and structured
error matching. All seven SDKs execute every interpreter fixture.

The scenarios also pin database-owned maintenance orchestration. The `retention-maintenance`
scenario calls `run_maintenance_v1` and verifies the ordered slow phase list. Every SDK executes it,
so a worker SDK cannot claim retention participation while depending on another language's process.

The Rust and Ruby runners record a fixture that needs PostgreSQL as skipped when
`DATABASE_URL_TEST` is not set. The other runners need the database. The Rust, Ruby, JVM, and .NET
runners each keep an `expected-unsupported.json` list of the fixtures they cannot pass yet, each
with the Issue that owns the gap. All four lists are empty now.

`v1/runtime.json` defines behavior that every language worker supplies above the SQL protocol. Its
fixtures pin batch ordering and settlement as well as durable-wait suspension, slot release,
single-logical-attempt replay, and checkpoint reuse when a handler restarts. They also pin
cooperative cancellation, deadline and execution-timeout settlement against the database clock,
lease-loss fencing, serialized worker-level heartbeat batches, and graceful drain without further claims.
Its refused-completion fixture pins what a worker does when PostgreSQL refuses a completion write.
A due deadline or attempt timeout fails the task before the run returns, and a cancellation request
cancels it. A moved fence leaves the task active for lease recovery.
Its poll-cadence fixture pins the empty-claim backoff step, and every language holds its worker at
the end of each empty claim so the step in force at the enqueue is the fixture's, not the runner's.
Its subscription-recovery fixture holds the `LISTEN` of a worker that can listen. It checks that
the worker polls at the polling-only base until the subscription is live, and at the notification
base after that. Then it ends the live listener session and checks that the worker claims at once
and polls at the polling-only base again.

Its release-wait fixture runs a listening worker with one slot that has no handler for its one
ready task, with a 1,000 ms poll interval. Each runner reads the gaps between the `released`
events, which PostgreSQL stamps in the release statement. A gap of at least 800 ms is a release
wait. Between two waits, the worker releases the task twice: the claim after the first release gets
the same task back and ends the release run
([ADR 0126](../docs/decisions/0126-claim-past-the-tasks-that-no-handler-serves-before-the-release-wait.md)).
Every worker starts its release wait when its claim returns, and then releases the task on a
handler thread or task. So a release that starts late makes the next gap shorter than the wait.

Its release-run fixture enqueues 11 tasks that the worker cannot run, and then one that it can run.
The worker with one slot releases each of the 11 tasks once before the handled task succeeds. It
waits only after its 10th released-only claim, so the gap before the 11th release is a release wait.

The shortest wait is 900 ms, and both fixtures require at least 800 ms. The margin is for this
measurement. With a live subscription and no registry cap, the focused poll-wait cases of each SDK
check that the wait is at least 0.9 times the poll interval
([ADR 0112](../docs/decisions/0112-define-the-poll-wait-order-and-the-worker-interval-range.md)).

Its budget-admission fixture pins that `max_active` holds across queues. A claim is parked on its
queue's token-bucket row after it samples its ready rows. A budgeted task then commits on that
queue, and a claim of the same budget on another queue stays open until the parked claim either
returns or waits for the budget's lock.

The `receiveSignal` operation of a `durable-script` uses `name` as the mailbox and `key` as
both the receive ID and the result field. When a fixture sets `handlerVersion`, use it for
the root task at enqueue and register the same version on the worker in each phase.
The inbox fixture sends before and during a wait.
It checks that replay preserves the first two assignments, including a JSON null. A second
fixture changes the mailbox for a stored receive ID. The first attempt must fail without retry.
A third fixture receives on a task without a version. It must fail on the first attempt and
leave no inbox row.

All seven SDKs execute every runtime fixture through their own worker, with two deliberate
exceptions. The Python async worker runs only the fixture kinds in `ASYNC_RUNTIME_FIXTURE_KINDS`,
and the Python sync worker runs every kind. Rust runs the `trace-propagation` fixture only with the
`opentelemetry` feature, which `pnpm rust:integration` turns on.

Every claim call requires read committed isolation. Admission counts active leases after it takes
its locks, so a transaction snapshot from before the lock wait could miss a concurrent lease.
`claim_v1`, `claim_many_v1`, and `complete_many_and_claim_v1` therefore raise SQLSTATE `0A000`
under repeatable read or serializable. A client issues each claim as its own statement at the
session's read committed default, or in a transaction that runs at read committed.

`v1/requests.json` maps public enqueue inputs to the exact JSON request sent to PostgreSQL. All
seven SDKs execute these mappings through their public queue clients, so serialization changes fail
alongside SQL projection, cast, argument-order, and arity changes.

`v1/schedules.json` maps recurring schedule definitions to the exact desired-state JSON sent to
PostgreSQL. All seven SDKs execute every mapping through their public queue clients, so their
defaults and field names cannot drift apart.

`manifest.fixtureCoverage` lists every fixture identifier from `requests.json`, `schedules.json`,
and `interpreter.json`. TypeScript, Python, and Go compare that declaration with both the file
contents and the identifiers their runners executed, so adding or skipping a fixture fails
conformance. The Rust, Ruby, JVM, and .NET runners do not read `fixtureCoverage`. They compare each
fixture of every category file with the fixtures they ran and with their `expected-unsupported.json`
list. A fixture that did not run fails, and so does a listed fixture that passes.

`v1/cron.md` defines the cron dialect, IANA wall-clock rules, and schedule catch-up policies.
`v1/cron-occurrences.json` executes that contract through PostgreSQL, including sparse dates,
macros, special day fields, hashed offsets, and daylight-saving transitions. TypeScript, Rust, Ruby,
the JVM, and .NET run this fixture against `cron_occurrences_v1`. Python and Go deliberately do not
read it, because every worker calls `fire_due_schedules_v2`, which delegates occurrence calculation
to that same function.

`v1/failures.json` pins the JSON error envelope a worker passes to `fail_v2`. It fixes the field
set, the exact values local redaction writes, and the name each language records for an error that
names nothing. All seven SDKs execute every fixture through their own envelope builders, so an
operator who groups dead letters by name reads one field rather than seven dialects of it. Each SDK
replaces a NUL character and an unpaired surrogate with U+FFFD before it sends the envelope, because
PostgreSQL `jsonb` stores neither. A fixture message can be an array of parts, so a lone surrogate
does not need a JSON escape that a strict parser refuses.
The envelope carries `name`, `message`, and a `stack` that is null when the error supplies none. A
redacted envelope carries only `name` and `message`, which is what `redact_error_details_v1`
writes, so a worker that redacts locally cannot produce a different shape from PostgreSQL.

`envelope.limits` gives the UTF-8 byte limit of `name`, `message`, and `stack`. After the
replacement, each SDK cuts a longer field at a code point boundary and adds `truncated: true`, as
`bound_error_envelope_v1` does in `fail_v2`. A message part `{"repeat": text, "count": n}` is the
text n times, so a fixture can give a long message, and an expected message can use the same parts.
The fixtures put a two-byte, a three-byte, and a four-byte character at the limit of the message.

`v1/contracts.json` makes the restricted JSON Schema profile executable. All seven SDKs compile
every accepted document and reject the same remote references, dynamic applicators, unevaluated
applicators, and custom keywords before validating the shared instances. An instance can give its
value as JSON text in `json`, so each runner reads it through its own value path.
`minLength` and `maxLength` count Unicode code points. Thus a string with one character outside the
Basic Multilingual Plane has length 1 in every SDK, also when JSON text gives it as a surrogate pair.

An instance with `needs` set to `exactFraction`, `exactInteger`, or `exactBigInteger` runs only in
the SDKs that can hold that kind of number exactly (ADR 0039). Go, the JVM, and .NET run every
instance. Python and Ruby skip `exactFraction`. Rust skips `exactFraction` and `exactBigInteger`.
TypeScript skips all three kinds.

`v1/checkpoint-fingerprints.json` holds the vectors of the checkpoint input fingerprint (ADR
0098). The fingerprint is the SHA-256 digest of the RFC 8785 text of an input. Each vector has an
input as JSON text and one outcome: the canonical text and its digest, or a refusal. The vectors
cover key order by UTF-16 code units, escapes, the escape of U+FFFD, control characters, number
forms, exponent limits, the 2^53 - 1 integer limit, and lone surrogates.

A refusal names its class: `loneSurrogate`, `nonFinite`, or `unsafeNumber`. An SDK can refuse an
input when its JSON decoder reads the text or when it computes the fingerprint.

Some `unsafeNumber` vectors also have `roundedDigest`. The exact value of such a number is more
than 2^53 - 1 in magnitude, but its nearest double is not, as with `9007199254740991.25`. ADR 0098
applies the limit to the value that the SDK gets, and a decoded double cannot show the rounding.
Thus the outcome depends on how the test decodes the input, and each test states its mode in code:

- Go and .NET keep the exact number text, as a `json.RawMessage` and a `JsonDocument` token. They
  refuse the vector.
- TypeScript, Python, Ruby, Rust, and the JVM decode each number to a double first. They give
  `roundedDigest`, the digest of that double. The JVM SDK refuses a `BigDecimal` above the limit,
  and a separate JVM test covers that path.

The unit tests of all seven SDKs read this file directly, and no SDK keeps a copy of the vectors.
The Rust, Ruby, JVM, and .NET conformance runners list the file as metadata, because they do not
execute it.

The TypeScript verifier lives in `scripts/verify-sql-protocol.ts`. It checks compatibility before
calling versioned PostgreSQL functions, so another language can implement the same small
interpreter without inheriting TypeScript behavior. The TypeScript suite separately runs the
runtime fixture through `Worker`. Run `pnpm test:protocol` to verify both fixture kinds against a
clean install and the SQL scenarios against a database migrated from the supported baseline.

PostgreSQL owns accepted JSON values, lifecycle transitions, idempotency, retries, waits, fencing,
and structured database errors. A language runtime owns local validation, handler dispatch,
concurrency, heartbeats, polling or notifications, cancellation delivery, telemetry, and graceful
shutdown.

## Standard output log format

`log-format/` holds the vectors of the standard output log format. Each of the seven SDKs writes
its worker log records in this format
([ADR 0131](../docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).
The vectors do not depend on the SQL protocol, so they are not in `v1/`.
[`log-format/README.md`](log-format/README.md) states how the unit test of each SDK reads them.
`pnpm test:log-format` runs one probe program for each SDK against PostgreSQL, and compares its
lines with `log-format/gate-expected.json`.

## Schema plan and schema runner fixture

The schema plan, `sql/schema-plan.json`, holds what a schema runner needs to install and migrate
the schema without the Node.js CLI ([ADR 0128](../docs/decisions/0128-drive-sdk-schema-runners-from-a-pre-rendered-schema-plan.md)).
`pnpm sql-catalogues:generate` renders it from the functions of the TypeScript runner, and writes
the same bytes to `python/src/workhorse/schema-plan.json`, `go/schema/schema-plan.json`, and
`rust/schema/schema-plan.json`. Do not edit these files.

| Field                                                                        | Content                                                                                                                                                                        |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `formatVersion`                                                              | `1`. A runner refuses a plan with another value before it sends a query.                                                                                                       |
| `baselineVersion`, `currentVersion`                                          | The oldest version that the chain migrates, and the version that a clean installation gives.                                                                                   |
| `lastReleaseBelowBaseline`                                                   | The release that the below-baseline refusal names, or `null`.                                                                                                                  |
| `postgres.minimumMajor`, `postgres.supportQuery`                             | The PostgreSQL floor, and the query that gives `number` (`server_version_num`) and `version`, both as text. The major is `number` / 10000, rounded down.                       |
| `reads.schemaVersion`, `reads.compatibilityState`, `reads.installationProbe` | Each read as `{ statement, sql }`: the name of the statement in `v1/manifest.json`, and its SQL.                                                                               |
| `install.script`                                                             | The clean-install script. It holds its own `BEGIN` and `COMMIT`.                                                                                                               |
| `migrate.lockTimeout`                                                        | `placeholder`, the token in each transactional script, and `defaultMs`, the lock timeout when the caller sets none.                                                            |
| `migrate.abortQuery`                                                         | The query that ends the transaction of a failed step (`ROLLBACK`).                                                                                                             |
| `migrate.lockNotAvailableSqlstate`                                           | `55P03`. A failed step with this SQLSTATE adds the `stepLockTimeout` sentence.                                                                                                 |
| `migrate.missingSchemaSqlstates`                                             | The SQLSTATEs that make a failed version read `migrateNotInstalled`.                                                                                                           |
| `migrate.advisoryLock`                                                       | The name of the advisory lock that each script takes. A runner does not take it itself.                                                                                        |
| `messages`                                                                   | The sentence templates. `{name}` is a value that the runner puts in.                                                                                                           |
| `steps`                                                                      | Each step in chain order: `fromVersion`, `toVersion`, `file`, `description`, `kind`, `execution`, `retiresProtocolVersions`, `queries`, and on a contract step `contractStop`. |

A runner uses one dedicated connection for one run, from the first read to the report. The
connection must be in autocommit mode, and it must not be inside a transaction of the caller. The
scripts control their own transactions. Migration 0102 sends `CREATE INDEX CONCURRENTLY`, and
PostgreSQL refuses it inside a transaction block with SQLSTATE `25001`. A driver that starts a
transaction implicitly, for example psycopg without autocommit, makes the run fail.

A runner sends each query as one simple query, with no parameters, because a script holds more
than one statement. A prepared statement or the extended query protocol cannot send more than one
statement. These calls are correct: pgx `Exec` with no arguments, tokio-postgres `batch_execute` or
`simple_query`, and psycopg `execute` with autocommit and no parameters.

A runner fills a template of `messages` with the values that the template names. It replaces each
`{name}` with the text of the value:

- An integer is its decimal digits, with no separator or leading zero, for example `109`. A
  negative integer has a `-` before its digits, for example `-1`. A positive integer has no sign.
- A string is its characters, with no quotes.
- A null value is the four letters `null`. Do not use the text of the language for a null value,
  for example `None` in Python or `<nil>` in Go.

No other type of value occurs. The values are:

| Value                                                           | Content                                                                                                                                    |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `minimumPostgresMajor`, `serverVersion`                         | `postgres.minimumMajor`, and the `version` column of `postgres.supportQuery`.                                                              |
| `currentVersion`, `baselineVersion`, `lastReleaseBelowBaseline` | The values of the plan of the run.                                                                                                         |
| `installedVersion`                                              | The version that the run read before the first step.                                                                                       |
| `version`                                                       | The version for which the loop finds no step.                                                                                              |
| `beforeVersion`, `finishedVersion`                              | The version before the first step, and the version after the last read. `finishedVersion` is null when the read gives not exactly one row. |
| `file`, `toVersion`, `contractStop`                             | The fields of the step.                                                                                                                    |
| `lockTimeoutMs`                                                 | The lock timeout of the run, in milliseconds.                                                                                              |
| `formatVersion`, `supportedFormatVersion`                       | The `formatVersion` of the plan as JSON text, and the format that the runner reads.                                                        |

A run uses the schema plan. A test run can also name a plan of the conformance fixture. A fixture
plan can hold `formatVersion`, `baselineVersion`, `currentVersion`, `lastReleaseBelowBaseline`,
`steps`, and `postgres`, and it holds no other field. The run takes each of these fields that the
fixture plan holds from the fixture plan, and each other field from the schema plan. The runner
makes this plan of the run first, and then it checks the format of that plan. In a fixture plan,
`postgres.supportQuery` has only `sql`.

Before the runner sends a query, it compares `formatVersion` of the plan of the run with the format
that it reads, `1`. If they are not equal, it refuses with `planFormatUnsupported`. The runner holds its own copy of
this template, because it cannot trust the messages of an unknown format. A test of the runner
checks that its copy equals `messages.planFormatUnsupported` of the plan that it embeds.

To install the schema:

1. Check `formatVersion`.
2. Send `postgres.supportQuery`. Parse `number` as an integer. If `number` / 10000, rounded down, is
   below `minimumMajor`, refuse with `unsupportedPostgres`.
3. Send `reads.installationProbe`. If `schema_exists` is true and `version_table_exists` is false,
   refuse with `installUnversioned`.
4. If `schema_exists` is true, send `reads.schemaVersion`. Refuse with `installNotClean` if the read
   gives zero rows or more than one row, if the one row is not `currentVersion`, or if
   `legacy_relation_exists` is true.
5. Send `install.script` as one query, and report `installed`. If the script fails, send
   `migrate.abortQuery` and ignore its result, because the script started a transaction. Then fail
   with the error of the driver, unchanged.

To migrate the schema:

1. Do steps 1 and 2 of the installation.
2. Send `reads.schemaVersion`. If it fails with a SQLSTATE in `missingSchemaSqlstates`, refuse with
   `migrateNotInstalled`. If it fails with another error, refuse with `migrateVersionUnreadable`.
   Both refusals keep the error of the driver as the cause.
3. If the read gives zero rows or more than one row, refuse with `migrateVersionAmbiguous`.
4. If the version is below `baselineVersion`, refuse with `belowBaseline`. When
   `lastReleaseBelowBaseline` is not `null`, add `belowBaselineRoute` directly after it.
5. If the version is above `currentVersion`, refuse with `newerThanRuntime`.
6. Keep the version as `beforeVersion`. Then do this loop while the version is below
   `currentVersion`:
   1. Find the step whose `fromVersion` is the version. If there is none, refuse with
      `noStepStarts`.
   2. If the step is a contract step, keep it as the stop, and end the loop.
   3. Send each query of the step in order. In each query, replace `migrate.lockTimeout.placeholder`
      with the lock timeout first.
   4. If a query fails, send no more queries of the step. Send `migrate.abortQuery`, and ignore its
      result. Then send `reads.schemaVersion`. If the read gives one row at or above `toVersion`,
      a peer migrator applied the step, so continue at substep 5. Otherwise, or if the read fails,
      fail with `stepFailedPartWay` for a `nontransactional` step or `stepRolledBack` for a
      `transactional` step. If the SQLSTATE of the failed query is
      `migrate.lockNotAvailableSqlstate`, add `stepLockTimeout` directly after it. Keep the error of
      the failed query as the cause.
   5. Send `reads.schemaVersion`. If the query fails, fail with the error of the driver, unchanged.
      Do not wrap it in a sentence of `messages`. If the read gives zero rows or more than one row,
      fail with `stepFinishedShort`, and `finishedVersion` is null. If the one row is below
      `toVersion`, fail with `stepFinishedShort`. Otherwise the version is this row, and the loop
      starts again.
7. Report the run. If the loop ended at a stop, report `stoppedWithoutStep` when the version is
   still `beforeVersion`, else `migratedThenStopped`. Both use the `contractStop` of the step. If
   there is no stop, report `alreadyCurrent` when `beforeVersion` is `currentVersion`, else
   `migrated`.

A schema that is already current makes no loop pass. Thus the run looks for no step, and it
reports `alreadyCurrent`.

A failed non-transactional step has no other recovery. Its statements are idempotent, so the rerun
sends them again from the start. A step that can leave an invalid index checks for it in its own
SQL, and its error names the `DROP INDEX CONCURRENTLY` statement that the operator runs.

`v1/schema-runner.json` is the conformance fixture of each runner. `plans` holds the fixture plans.
`scenarios` lists each scenario as ordered `actions`. Before each scenario, the harness sends each
statement of `scenarioReset` in order. Then the database has no `workhorse` schema. The harness
uses a database that no other test uses, because each scenario drops the `workhorse` schema.

| Action           | What the harness does                                                                                                                                                                                                                                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `run`            | Calls the runner under test on a new connection: `install` or `migrate`, with the plan of `plans` that `plan` names, and `lockTimeoutMs`. Compares `report` or `error` exactly. `causeContains` is a part of the driver error. With `driverError`, expects the error of the driver itself, and compares its SQLSTATE and primary message exactly. |
| `sql`            | Sends the SQL on its own connection. Compares `rows` exactly, or expects an error that contains `errorContains`.                                                                                                                                                                                                                                  |
| `installRelease` | Sends the released clean-install file as one query.                                                                                                                                                                                                                                                                                               |
| `applyStep`      | Sends the queries of the schema plan step that starts at this version, as `workhorse schema contract --yes` does.                                                                                                                                                                                                                                 |
| `hold`           | Opens a session with this name, and sends each statement. The session stays open.                                                                                                                                                                                                                                                                 |
| `release`        | Sends `ROLLBACK` in the session, and closes it.                                                                                                                                                                                                                                                                                                   |
| `concurrently`   | Starts each run on its own connection. When `advisoryWaitersQuery` gives at least `waiters`, or when a run ends first, releases the session. Then waits for each run, also after a failure.                                                                                                                                                       |
| `expectVersion`  | Sends `reads.schemaVersion`, and expects exactly one row with this version.                                                                                                                                                                                                                                                                       |

Two scenarios name the fixture plan `future-format`, whose `formatVersion` is `2`. The runner must
refuse it with `planFormatUnsupported` before it sends a query. The support query of this plan
advances the sequence `public.schema_runner_premature_query` and then fails with a division by
zero. Thus a runner that sends the support query before it checks the format gives another error,
and the sequence shows the query. The scenarios detect only the support query. If a runner sends
`reads.installationProbe` or `reads.schemaVersion` before the check, the database does not change,
and the runner then gives the same refusal.

Three scenarios refuse a server below the PostgreSQL floor. Their runs name the fixture plan
`old-server`, whose `postgres.supportQuery` gives a constant version below `minimumMajor`. Its
columns are text, as the columns of the schema plan query are. Thus the harness needs no hook in
the driver and no change to the database. The `postgres.supportQuery` of the schema plan calls
`pg_catalog.current_setting`, so a `search_path` cannot hide the floor check.

The scenarios also check the order of the procedure. For example, the install refusal of an old
server runs on a database with an unversioned `workhorse` schema. A runner that sends
`reads.installationProbe` before it checks the server gives `installUnversioned`, and fails the
scenario.

`typescript/core/test/schema-runner-conformance.test.ts` runs each scenario through two runners:
`installSchema` and `migrateSchema`, and a reference runner that reads only the schema plan.
`installSchema` and `migrateSchema` read no plan. Thus, for a fixture plan that holds `postgres`,
the test sends its support query in place of the support query of the TypeScript runner. A fixture
plan cannot change the format of a runner that reads no plan. Thus the test runs a scenario whose
fixture plan holds `formatVersion` only through the reference runner.
`python/tests/test_schema_runner_conformance.py` runs each scenario through the Python runner.
`go/schema/conformance_internal_test.go` runs each scenario through the Go runner.
`rust/tests/crate_private/schema_runner.rs` runs each scenario through the Rust runner.

The scenarios cannot show that a runner sends no query before the format check. Thus each native
runner must also have a test with a recording connection. The connection records each query that
the runner sends, and fails the test on a query. The test gives the runner a plan in another format,
and it expects the refusal and no query, on install and on migrate. In Python, this test is
`test_a_plan_in_another_format_is_refused_before_any_query` in `python/tests/test_schema_runner.py`.
In Go, this test is `TestAPlanInAnotherFormatIsRefusedBeforeAnyQuery` in
`go/schema/plan_internal_test.go`. In Rust, it is `a_plan_in_another_format_is_refused_before_any_query`
in `rust/src/schema.rs`.

## Connection failure output of the schema commands

Four commands install and migrate the schema. They are `workhorse schema install` and
`workhorse schema migrate` of the Node.js CLI, and `workhorse-schema install` and
`workhorse-schema migrate` of the Python, Go, and Rust SDKs. An operator reads their output in a
terminal or a CI log, and a database URL can hold a password. Thus the output of a failed connection
must not show text that can hold a secret. This section gives the rules for the three native
commands. It also lists the known differences, so that a review does not report them again. The
native commands need Workhorse 1.2.0 or later.

### Rules for each native command

1. The command never prints the database URL or a part of it. The parts are the user name, the
   password, the database name, a host name, a socket path, and an IPv6 zone. A malformed URL can
   put the password into any part of the URL.
2. If the connection does not open, the command prints one fixed sentence. The sentence holds no
   text of the driver and no text that the server sent. A server or a proxy can quote the password
   in a startup error.
3. The sentence ends with the source of the URL, for example
   `The database URL came from $DATABASE_URL.` The source is the `--database-url` option,
   `$WORKHORSE_DATABASE_URL`, or `$DATABASE_URL`.
4. An address in a sentence is the numeric IP address and the port, for example `127.0.0.1:5432` or
   `fe80::1:5432`. It has no brackets and no zone.
5. After the connection opens, the command keeps the text of PostgreSQL, as the Node.js CLI does.
   For a failed step, the `Error:` line names the step. The `Cause:`, `Detail:`, and `Hint:` lines
   give the message, the SQLSTATE, DETAIL, and HINT. If the SQLSTATE starts with `22` or `23`, the
   command withholds some fields. [Backup, rollback, and failed-migration
   recovery](../docs/schema-lifecycle.md#backup-rollback-and-failed-migration-recovery) names them.
6. After the connection opens, a server can end the session with a SQLSTATE of class `08` or `28`,
   or with `3D000`. Then the command gives
   `PostgreSQL refused the connection: <message> (<SQLSTATE>).` The message is the text of the
   server.
7. After the connection opens, a socket error never prints the text of the operating system,
   because that text can name the address with its zone. The accepted differences give the output
   of each command.
8. Each failure exits with code 1.

The fixed sentences of a connection that does not open are these:

| Failure                                      | Sentence                                                                             |
| -------------------------------------------- | ------------------------------------------------------------------------------------ |
| The server refuses the TCP connection        | `Could not reach PostgreSQL at <address> (ECONNREFUSED).` The address can be absent. |
| The host name does not exist                 | `Could not reach PostgreSQL (ENOTFOUND).`                                            |
| `connect_timeout` ends the last attempt      | `Could not reach PostgreSQL (ETIMEDOUT).`                                            |
| Another socket error with a Node.js name     | `Could not reach PostgreSQL (<code>).`, for example `EHOSTUNREACH`                   |
| Startup refusal `28P01`                      | `PostgreSQL refused the connection: password authentication failed (28P01).`         |
| Startup refusal `3D000`                      | `PostgreSQL refused the connection: the database does not exist (3D000).`            |
| Startup refusal `28000`                      | See the accepted differences.                                                        |
| Startup refusal `57P03`, or another SQLSTATE | See the accepted differences.                                                        |
| The URL does not parse                       | See the accepted differences.                                                        |
| A TLS failure, or a root file that is absent | See the accepted differences.                                                        |

With `sslnegotiation=direct`, the Go and Rust commands refuse a server that does not select the
`postgresql` ALPN protocol. The sentence is `With sslnegotiation=direct, the server must select the
postgresql ALPN protocol in the TLS handshake. The server did not select it.` In Python, libpq makes
the check, and the command gives a fixed sentence without the text of libpq.

With `sslnegotiation=direct`, the Go and Rust commands also refuse a `sslmode` that can connect
without TLS over TCP. The sentence is
`With sslnegotiation=direct, sslmode must be require, verify-ca or verify-full.` Go refuses a URL
that still has a TCP attempt without TLS after pgx reads it. pgx changes `prefer` to `require`, and
`sslrootcert=system` makes each mode `verify-full`. For a TCP host or a
`hostaddr`, Rust refuses `disable` and `prefer` before it connects. Rust refuses `allow` in each
URL. Over a Unix socket, each native command uses no TLS, as libpq does. For a URL with only Unix
sockets, libpq still refuses such a `sslmode` with direct TLS for each host, and the Python command
gives its fallback sentence. The Go and Rust commands connect over the socket without TLS.
[TLS of the schema commands](../docs/compatibility.md#tls-of-the-schema-commands) compares the TLS
options of each command.

The tests of these rules are `python/tests/test_schema_runner.py`,
`go/schema/connection_internal_test.go`, `go/cmd/workhorse-schema/main_test.go`,
`rust/tests/schema_cli.rs`, and the unit tests in `rust/src/schema.rs`.

### Accepted differences

Each SDK gets its connection from a different driver. The drivers report a failure in different
shapes, so the sentences are not all the same. These differences are accepted. A review must not
report them as defects. A new difference needs a row here.

| Case                                    | Python                                                                                                                                  | Go                                                                                                                                  | Rust                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup refusal `28000`                 | `the role does not exist (28000).` or `no pg_hba.conf entry allows the connection (28000).`, from the text of libpq. Else the fallback. | The same two sentences, from the server message.                                                                                    | `the role is not authorized to connect (28000).` for each `28000`.                                                                                                                                                                                                                                                              |
| Startup refusal `57P03`                 | The fallback, `Could not connect to PostgreSQL.`                                                                                        | The fallback.                                                                                                                       | `the server does not accept connections now (57P03).`                                                                                                                                                                                                                                                                           |
| Another startup SQLSTATE                | The fallback.                                                                                                                           | The fallback.                                                                                                                       | `PostgreSQL refused the connection.`                                                                                                                                                                                                                                                                                            |
| Another startup failure                 | The fallback.                                                                                                                           | The fallback.                                                                                                                       | `Could not open a connection to PostgreSQL.`                                                                                                                                                                                                                                                                                    |
| The URL does not parse                  | `Could not connect to PostgreSQL: the database URL is not valid.`                                                                       | The same sentence.                                                                                                                  | `The database URL is not a valid PostgreSQL connection string.`                                                                                                                                                                                                                                                                 |
| The Unix socket does not exist          | `Could not reach PostgreSQL (ENOENT).`                                                                                                  | The same sentence.                                                                                                                  | `Could not reach PostgreSQL.`, with no code.                                                                                                                                                                                                                                                                                    |
| The address in a socket sentence        | Only for `ECONNREFUSED`.                                                                                                                | At startup, only for `ECONNREFUSED`. After the connection opens, for each socket code with a TCP address, for example `ECONNRESET`. | At startup, for each socket code apart from `ENOTFOUND`, when the URL has one `hostaddr` or one host that is an IP. A `hostaddr` address shows also when `host` is a DNS name. The deadline of `connect_timeout` gives `(ETIMEDOUT)` with no address. After the connection opens, only when the URL has one host that is an IP. |
| A temporary DNS failure                 | `(ENOTFOUND)`, because psycopg looks up the host itself and gives the same lookup error for each failed lookup.                         | `Could not reach PostgreSQL (EAI_AGAIN).`                                                                                           | `(ENOTFOUND)`, because the runner reads each failed lookup as `ENOTFOUND`.                                                                                                                                                                                                                                                      |
| The certificate check fails             | The fallback.                                                                                                                           | The fallback.                                                                                                                       | A sentence for each cause: the host name, the chain to a root certificate, or another certificate fault.                                                                                                                                                                                                                        |
| Another TLS handshake failure           | The fallback.                                                                                                                           | The fallback.                                                                                                                       | `The TLS handshake with PostgreSQL failed.` With `require` or a stronger mode, the sentence adds `With sslmode=<mode>, the server must accept TLS.`                                                                                                                                                                             |
| The `sslrootcert` file is absent or bad | The fallback.                                                                                                                           | The sentence of a URL that does not parse, because pgx reads the file.                                                              | `The runner cannot read a PEM root certificate from the sslrootcert file of the database URL.`                                                                                                                                                                                                                                  |
| A TLS option that the runner refuses    | The fallback, or the sentence of a URL that does not parse.                                                                             | The sentence of a URL that does not parse.                                                                                          | A sentence for the option, for example for `sslmode=allow` or for `sslrootcert=system` without `verify-full`.                                                                                                                                                                                                                   |
| Each host of the URL refuses the TCP    | The last host, because psycopg puts the error of the last attempt first.                                                                | The first host.                                                                                                                     | No address.                                                                                                                                                                                                                                                                                                                     |
| A refusal such as `28P01` on one host   | psycopg tries the next host.                                                                                                            | pgx stops at `28P01`, `3D000`, and `42501`.                                                                                         | The runner tries the next host and the next address.                                                                                                                                                                                                                                                                            |
| A reset after the connection opens      | The first line of the libpq message.                                                                                                    | `Could not reach PostgreSQL at <address> (ECONNRESET).`                                                                             | `connection closed`, because tokio-postgres keeps the socket error in its task.                                                                                                                                                                                                                                                 |
| A PostgreSQL error outside a step       | `Error: <message>`                                                                                                                      | `Error: <message>`                                                                                                                  | `error: <message>`, as the error of the Node.js driver.                                                                                                                                                                                                                                                                         |

Python selects the sentence of a startup refusal from the message of libpq, because psycopg gives no
SQLSTATE for a failed connection attempt. Thus a proxy that sends `28P01` with other text gets the
fallback in Python and the `28P01` sentence in Go and Rust.

### The Node.js CLI

Since PR #1391, the Node.js CLI uses the rules of the native commands for a connection attempt that
fails. This includes a new connection that a migration step needs. For such an attempt, the CLI
prints no text of the URL and no startup text of the server. It prints only a numeric address that
it checked. These differences remain:

- For `28000`, `57P03`, and another startup SQLSTATE, the Node.js CLI gives the sentences of Rust.
  For a URL that does not parse, it gives the sentence of Python and Go.
- It names the address of the socket for each socket code apart from `ENOTFOUND` and `EAI_AGAIN`.
  It gives `EAI_AGAIN` for a temporary DNS failure.
- For an `sslrootcert` file that it cannot read, it gives
  `Could not connect to PostgreSQL: could not read a file that the database URL names (<code>).`
- For a certificate that does not name the host, it gives
  `The TLS certificate of PostgreSQL does not name the host of the database URL (ERR_TLS_CERT_ALTNAME_INVALID).`
  Another failure of a connection attempt gives
  `Could not connect to PostgreSQL: the connection attempt failed.`
- After the connection opens, a top-level error with `28P01`, `28000`, `3D000`, or `57P03` gets
  the fixed reason. For another SQLSTATE of class `08`, the CLI keeps the first line of the server
  text. The `Cause:` line of a failed migration step can keep the server message, as rule 5 states.
- Since PR #1403, the CLI replaces each whole database URL that the command uses with
  `[database URL]`. This applies to the text that it prints after a failure: the `Error:` line, the
  stack, the `Cause:` lines, and the status line of the TUI. A password alone in the text stays. For
  a failed migration step, the CLI does not change the stack, and it replaces URLs in the `Cause:`
  output.
- It reads one host only, and it does not read `connect_timeout`.

## Durable-script fixtures

A `durable-script` fixture runs a handler through its handler context to a terminal state, and it
checks the stored rows after each part. The handler runs the operations of `script` in order. Each
operation that has a `key` puts its value under that key in the result of the handler.

An optional `joinName` on `runChild` or `runChildren` selects an ordered named join. Without it,
the runner uses the earlier method. A `runChild` operation or a member of `runChildren` can set
`budget` and `budgetCost`. `durable-named-child-joins` uses `calculate` in three joins with costs
2, 3 and 4. The fixture checks the cost on each task and in its stored request fingerprint.
`handlerVersion` selects the parent route. `childHandlerVersion` registers the child worker.
Only an explicit `handlerVersion` on a named member selects its route. The first and third
members use that route. The second has no version on the task or in the fingerprint.
The first and third members set `cancelWithParent` to true. The second sets it to false.
The fixture checks the policy on each edge and verifies that only true appears in the request.
SDK A accepts an integer under `v1`, changes the contract and starts a set under `v2`.
SDK B replays both joins and runs a third set with `allSuccess: true`. This option selects
`runChildrenAllIn` and returns results by name. Each lookup uses the join name and the child
name together. Three more scripts check that a return to an earlier join and a mix of named
and unnamed calls in either order each fail without a retry.

| Operation                | What the handler does                                                          |
| ------------------------ | ------------------------------------------------------------------------------ |
| `checkpoint`             | Saves `value` under `name`, with `input` if the operation has one.             |
| `sleep`                  | Starts the timer `name` for `durationMs`.                                      |
| `sleepUntil`             | Starts the timer `name` until the time in the payload field `wakeAtField`.     |
| `waitForSignal`          | Waits for the signal `name`.                                                   |
| `waitForHuman`           | Waits for the human decision `name` with `context`.                            |
| `runChild`               | Runs the child `name` on `childQueue`, with the times in the payload fields.   |
| `runChildren`            | Runs the children as one set and gives `{ status, result }` for each name.     |
| `catchSuspension`        | Runs `step` and catches each error. After a catch, it returns `{ key: true }`. |
| `overlappingCheckpoints` | Starts a second checkpoint call with one name while the first one runs.        |

The `checkpoint` operation can also specify `permit: { budget, cost }`. The default cost is 1.
`checkpointOperations` counts only calls that enter the operation. A checkpoint never increases
`returnedSuspendingCalls`, even when it specifies a permit.

The two `durable-checkpoint-fork` fixtures use SQL to claim the source, save a checkpoint,
fail the source and fork it. The worker claims the new task with the same handler version.
If the input matches, the handler returns the copied result. If the input changes, the worker
fails the task on the first attempt. Neither case runs the operation or charges the permit budget.
The `observe` query uses the source ID to find the new task in `task_checkpoint_fork`.

The child handler returns `{ "echo": payload }`. For `overlappingCheckpoints`, the operation of a
call returns `{ "operation": n }`, and `n` counts the operations. The first operation waits for a
second operation for at most `overlapWindowMs`, and the second call starts after the first
operation starts. If the second call does not join the call in flight and reads the checkpoint
before the window ends, it runs the operation again, and the fixture sees `n = 2`. A second call
that reads after the window ends gets the stored value, so the window limits what the fixture can
see. No SDK has a hook at the join, so the fixture cannot make the overlap certain. A correct SDK
passes also when the window ends.

The runner then runs the steps in order. `$1` in each statement is the task ID.

| Step      | What the runner does                                                                |
| --------- | ----------------------------------------------------------------------------------- |
| `run`     | Runs the worker that `worker` names (default `task`) until a claim finds no task.   |
| `sql`     | Runs the statement, for example to deliver a signal or to move a timer to the past. |
| `expect`  | Compares the JSON of the `observe` query, and the counters that the step names.     |
| `handOff` | Ends the first phase of a cross-SDK run. The counters start again at zero.          |

A `run` step does not count claims, because `runOnce` can claim more than one task in some SDKs.
The children go to `childQueue`, so a run of the task worker ends when the parent task suspends.
The `child` worker claims from `childQueue`. A `runChildren` child with `secondQueue: true` goes to
`secondChildQueue`, and the `secondChild` worker claims it. Thus one child of a set can end while
the other child waits, and that does not depend on how many tasks `runOnce` claims.
The counters are `handlerRuns`, `checkpointOperations`, `caughtSuspensions`, `completedScripts`,
and `returnedSuspendingCalls`. A run that suspends must stop at the suspending call, so that call
does not return and the run does not reach the end of the script:

- `completedScripts` counts the handler runs that reach the end of the script.
- `returnedSuspendingCalls` counts the `sleep`, `sleepUntil`, `waitForSignal`, `waitForHuman`,
  `runChild`, and `runChildren` calls that return. A runner counts a `runChildren` call before it
  reads the outcomes, so a call that returns a wrong value still counts.

PostgreSQL refuses each write of an attempt after the attempt suspends, and it records nothing for
the refusal. Thus no fixture can see a worker that sends a completion after a caught suspension.
A worker test of each of the seven SDKs checks that the case writes exactly one
`workhorse.handler.signal_swallowed` warning with `workhorse.handler.outcome = suspended` (SM-2016).
The .NET record names that value `HandlerOutcome`.
A fixture cannot hold this rule, because a runner does not read the log records of its worker.

An `expect` step can give `errorNames`, the error name of each SDK. Before the comparison, the
runner puts the name of its SDK into `errorName` of the expected value. Thus one fixture can check
the failure envelope of each SDK.

Five fixtures run the child limit refusals through real child calls (SM-2025, SM-2028). Each
refusal ends the task at attempt 1 with the limit error of the SDK:

| Fixture                                                         | The handler                                                  |
| --------------------------------------------------------------- | ------------------------------------------------------------ |
| `durable-second-child-set-ends-the-task`                        | Joins a child set, then asks for a set with another name     |
| `durable-same-child-set-twice-joins-it-twice`                   | Joins a child set, then asks for the same set, and completes |
| `durable-second-single-child-ends-the-task`                     | Joins a child, then asks for a child with another name       |
| `durable-child-set-of-more-than-100-children-ends-the-task`     | Asks for a set of 101 children                               |
| `durable-child-join-larger-than-the-result-limit-ends-the-task` | Joins a set whose results are larger than `result_max_bytes` |

Each expected result is the rule that the architecture pages state:

- A signal wait and a human wait suspend the attempt, and the replay returns the stored value
  ([Durable signal suspension](../docs/architecture/lifecycle.md#durable-signal-suspension) and
  [Human decision suspension](../docs/architecture/lifecycle.md#human-decision-suspension)).
- A `runChild` join and a `runChildren` join block the parent until each child ends. The replay
  returns the result of each child.
- A handler that catches the suspension and returns still suspends the task
  ([Worker suspension](../docs/architecture/lifecycle.md#worker-suspension)).
- Overlapping checkpoint calls with one name run the operation one time and share its value
  ([`task_checkpoint`](../docs/architecture/data-model.md#handler-behavior)).
- A child limit refusal and a child join that is too large end the task with no retry
  ([Durable replay conflicts](../docs/architecture/schema-and-protocol.md#durable-replay-conflicts)).

### Cross-SDK replay

A fixture with a `handOff` step can run in two SDKs. SDK A runs the steps before `handOff`, so it
runs the task to its first suspension. SDK B runs the steps after it, so it replays the task to the
end. `scripts/cross-sdk-replay.ts` creates the database, runs the two phases, and then reads the
rows of the last `expect` step again. A runner skips its phase entry point when the harness did not
start it, so the harness does not trust the exit status alone.

Each runner has one entry point for its phases. It reads `WORKHORSE_CROSS_SDK_PHASE` (`suspend` or
`replay`), `WORKHORSE_CROSS_SDK_FIXTURE`, and `WORKHORSE_CROSS_SDK_DATABASE_URL`.

| SDK        | Entry point                                                                                |
| ---------- | ------------------------------------------------------------------------------------------ |
| TypeScript | `runDurableScriptPhase` in `typescript/core/test/support/durable-script.ts`                |
| Python     | `test_cross_sdk_durable_script_phase` in `python/tests/test_worker_runtime_conformance.py` |
| Go         | `TestCrossSDKDurableScriptPhase` in `go/durable_script_conformance_test.go`                |
| Rust       | `cross_sdk_durable_script_phase` in `rust/tests/protocol_conformance.rs`                   |
| Ruby       | The cross-SDK example in `ruby/spec/conformance/protocol_conformance_spec.rb`              |
| JVM        | `CrossSdkPhaseTest` in `jvm/workhorse/src/test/java/run/workhorse/conformance/`            |
| .NET       | `CrossSdkPhaseTests` in `dotnet/tests/Workhorse.Tests/Conformance/`                        |

Run `pnpm test:cross-sdk` for the pairs of `CROSS_SDK_PAIRS`: TypeScript to Go and Go to
TypeScript. The Go CI job runs them. Add `--pair <a>:<b>` to run another pair, with the SDK names
`typescript`, `python`, `go`, `rust`, `ruby`, `java`, and `csharp`. A pair needs the toolchain of
each SDK.

In `durable-script-replays-a-checkpoint-permit-in-another-sdk`, SDK A spends two tokens, saves one
checkpoint and suspends at the second. The fixture supplies one token before SDK B replays the task.
SDK B must read the first checkpoint without a charge and use the token for the second.

Three other cross-SDK fixtures run one script with the same payload. They differ in the rows that SDK A
stores before `handOff`, which SDK B then replays:

| Fixture                                                         | SDK A stores before `handOff`                    |
| --------------------------------------------------------------- | ------------------------------------------------ |
| `durable-script-replays-in-another-sdk`                         | The checkpoint and the timer                     |
| `durable-script-replays-a-pending-child-request-in-another-sdk` | Also the child request, and SDK B runs the child |
| `durable-script-replays-a-pending-human-wait-in-another-sdk`    | Also the child result and the pending human wait |

The script gives each value the forms that differ between languages: number forms, key order, text
outside the Basic Multilingual Plane, time zone offsets, and fractional seconds. Its checkpoint
input has a fixed fingerprint, so both SDKs must compute the same digest. Its child `deadline` and
`runAt` have microsecond digits.

The absolute timer of the script has microsecond digits. TypeScript, Ruby, the JVM, and .NET send
a timer target with milliseconds, and Python, Go, and Rust send microseconds. Each SDK calls
`schedule_wait_v2`, which compares the stored target and the sent target at millisecond precision
and stores the target as sent. Thus a pair of a millisecond SDK and a microsecond SDK replays the
target with no conflict, and a different millisecond is still a `WaitConflictError` (SM-1945). The
`payloadSql` of each of the three fixtures holds the setting `'microseconds'`. Rust sends a time
before the year 2000 with digits below the microsecond as the next microsecond. The script does not
use such a time.

## Supported host load

The runtime fixtures set time limits, so a very slow host can fail a fixture without a defect in
Workhorse. If the 1-minute load average of the host is at most 2 for each CPU core, Workhorse
supports the conformance run. On a 32-core host, that limit is a load average of 64. Above the limit,
Workhorse does not support the run, and a failed fixture in it is not evidence of a defect.

A test run in this repository whose result counts as evidence must start below a 1-minute load
average of 60. For example, a run that counts how often a test fails must start below that load.

## Rust integration lane

The Rust integration harness lives in the canonical Cargo workspace rooted at `Cargo.toml`.
`rust/tests/protocol_conformance.rs` executes every fixture kind through the Rust adapters, as the
Go and Python lanes do. The contract fixtures and the runtime kinds that read private worker state
run in the unit tests of the crate (`rust/tests/crate_private`). Fixtures the Rust lane cannot pass yet appear on
`rust/tests/conformance/expected-unsupported.json`, each with the Issue that owns the gap. The runner
fails when an unlisted fixture does not pass, and when a listed fixture passes.

Run `pnpm rust:conformance:check` for generated evidence and `pnpm rust:release-check` for the
pinned-toolchain, crate-package, and clean-project consumer checks.

`fail_v1` reserves the delay override `-1` for terminal failure from schema version 54 onward.
It preserves the current attempt even when retry budget remains. NULL, zero, and every other
value retain their retry semantics. Ownership, cancellation, and expiration checks still run first.
The replay-conflict runtime fixture checks that all SDKs select this override for deterministic
conflicts and for child limit and child result limit errors (SM-2025). It also checks that they
keep the error names, and that a transient error and an occupied signal wait stay retryable.
In its `checkpoint-input` case, the handler saves a checkpoint with one input and then calls the
same checkpoint with another input. Thus each SDK raises its own typed checkpoint input conflict.
