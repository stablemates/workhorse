# Workhorse architecture: dashboard

This page is part of the [Workhorse architecture reference](../architecture.md). It owns the
`dashboard/v1` wire contract and the dashboard package boundary.

## Dashboard wire contract

`dashboard/v1` is the language-neutral contract an embedded dashboard backend implements (ADR
0029).

### Contract artifacts

`dashboard/v1/manifest.json` declares:

- format 1, contract 1, and read surface 1;
- the oRPC RPC transport envelope;
- the delegated-authentication and same-origin CSRF expectations;
- each procedure's mutation flag.

`dashboard/v1/procedures.json` carries every procedure's URL path, request-input JSON Schema, and
response JSON Schema. Shared wire types live under `$defs`. Its `html` section defines the
application document:

| Key                              | Value                                             |
| -------------------------------- | ------------------------------------------------- |
| `html.runtimeConfigPlaceholder`  | `/*__WORKHORSE_RUNTIME_CONFIG__*/`                |
| `html.browserModulesPlaceholder` | `<!--__WORKHORSE_BROWSER_MODULES__-->`            |
| `html.runtimeConfig`             | the complete `DashboardRuntimeConfig` JSON Schema |

`dashboard/v1/README.md` specifies the envelope, error codes, request handling order, and the
application-serving surfaces.

### Contract versioning

The contract version belongs to these artifacts, not the HTTP path.

- Each SDK release binds one backend to the matching contract and browser bundle. It serves that
  pair at its configured mount path.
- A release that moves to `dashboard/v2` ships its matching pair. Its release notes give operators
  the transition steps.
- Existing installations keep their bound pair until their operators upgrade them.
- The host does not negotiate concurrent contract versions. It therefore sends no `Deprecation` or
  `Sunset` response headers.

### Shared type names

Every `$defs` key carries the `Dashboard` prefix. This rule applies also when the TypeScript symbol
that the key comes from has no prefix. `dashboardDefinitionName` in
`typescript/dashboard-server/spec/response-schemas.ts` applies that rule. The
`names every shared wire type with the Dashboard prefix` test in
`typescript/dashboard-server/test/dashboard-spec.test.ts` pins it to the committed artifact.

The rule prevents a duplicate type in generated bindings. Without the rule, a core type that
reaches a dashboard response gets a second copy. That copy is beside the core type that the same
SDK already exports. The contract keys all of these core types with the prefix:

- `CancelStatus`
- `SignalDeliveryStatus`
- `HumanWaitCompletionStatus`
- `Json`
- `QueueHealthReason`
- `QueueHealthReasonCode`
- `RetentionPolicyImpact`

The prefix names the contract's schema, not the TypeScript symbol. Thus the core type stays the
one source of the shape. `generate-bindings.ts` resolves a procedure input's local `__schema0` to the
shared `DashboardJson`. `z.toJSONSchema` names `__schema0` inside that input document.

### Artifact generation

The committed dashboard artifacts are the authority, and `dashboardRouter` is their generator. The
SQL flow has the opposite ownership. There, `sql/schema/current.sql` is the tracked authority, and
the build generates `sql/schema.sql` from it.

`typescript/dashboard-server/spec/generate.ts` derives the schemas from two sources:

- input schemas from the router's Zod inputs via `z.toJSONSchema`;
- response schemas from the checker-resolved `DashboardV1Responses` in
  `typescript/dashboard-server/spec/responses.ts`.

`pnpm dashboard-spec:generate` rewrites the artifacts. `pnpm dashboard-spec:check` and
`typescript/dashboard-server/test/dashboard-spec.test.ts` fail on any divergence. Thus a router change
that changes the wire contract can merge only with regenerated, reviewed artifacts. The spec
commands run `dashboard-bindings:generate` or `dashboard-bindings:check` after the artifact step.

#### Go and Python bindings

`typescript/dashboard-server/spec/generate-bindings.ts` reads `procedures.json` and emits
`go/dashboard/v1_generated.go` and `python/src/workhorse/dashboard_v1.py`. Those files contain the
request and response types and `DashboardRuntimeConfig`.

| Binding                | Go                                                         | Python                                                                        |
| ---------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `DashboardJson`        | no declaration; Go spells an arbitrary JSON value `any`    | `DashboardJSON`, a recursive union, the only way to type the same value there |
| Validation entry point | `ValidateInput`                                            | `validate_input`                                                              |
| Per-procedure wrapper  | one `Validate<Procedure>Input` per procedure               | one `validate_<procedure>_input` per procedure                                |
| Internal interpreter   | `validateSchema`, using `number` for JSON numeric coercion | `_validate_schema`                                                            |
| Validation error       |                                                            | raises `DashboardInputValidationError`                                        |

#### Runtime configuration schema

The internal `dashboardRuntimeConfigSchema` in `typescript/dashboard-server/src/server/html.ts` is
the source of the exported `DashboardRuntimeConfig` through `z.infer`. `z.toJSONSchema` writes the
same schema to `procedures.json.html.runtimeConfig`. Thus the server type and the versioned schema
cannot differ.

### Conformance fixtures

`dashboard/v1/conformance.json` adds executable HTTP-level conformance fixtures similar to
`protocol/v1/scenarios.json`:

1. SQL seed steps put a newly installed schema in a known state.
2. Golden request/response exchanges cover every procedure, the error envelope, the same-origin
   mutation rejection, the cross-origin read refusal, and read-only `FORBIDDEN` behavior.

`scripts/verify-dashboard-conformance.ts` executes the fixtures and enforces that coverage.
`typescript/dashboard-server/test/conformance.test.ts` binds the TypeScript server as the reference
implementation that must pass them. `pnpm dashboard-conformance:generate` regenerates the golden
`expect` blocks from that server. `dashboard/v1/README.md` specifies the fixture format and the
harness a backend under test must present.

### Cross-origin reads

A host can put a CORS policy in front of a dashboard backend. If that policy allows credentials,
a page on another origin can read the dashboard with the operator's cookies. Thus every backend
refuses a read from another origin (ADR 0029, SM-1675).

A browser sends `Origin` on each cross-origin fetch. A top-level navigation sends no `Origin`. Each
backend applies these rules after authorization and the schema compatibility check:

1. A page, an asset, or the mount redirect with an `Origin` header that does not name the request
   origin answers 403 with `{"error":"A same-origin request is required"}`. An empty or unparsable
   `Origin`, such as `null`, gets the same answer. Two `Origin` headers also get it.
2. A read procedure answers the same 403 for the same `Origin`. This check follows the 405 method
   check and comes before the 413 body check. A mutation keeps the mutation rule, and its body is
   `A same-origin mutation request is required`.
3. A request without `Origin`, or with the request origin, continues.

The TypeScript host with named workspaces also applies rule 1 to the mount redirect and to an
unknown workspace. It answers both before the schema compatibility check, because neither request
names a database.

Each backend reuses the comparison of its mutation check:

| Backend    | Read check                                         | Comparison                   |
| ---------- | -------------------------------------------------- | ---------------------------- |
| TypeScript | `rejectCrossOriginRead` in `same-origin.ts`        | `isSameOrigin`               |
| Python     | `DashboardHost._cross_origin_read`                 | `DashboardHost._same_origin` |
| Go         | `crossOriginRead` in `go/dashboard/host.go`        | `sameOrigin`                 |
| Rust       | `cross_origin_read` in `rust/src/dashboard/mod.rs` | `same_origin`                |
| Ruby       | `Dashboard#cross_origin_read?`                     | `Dashboard#same_origin?`     |
| JVM        | `Dashboard.crossOriginRead`                        | `Dashboard.sameOrigin`       |
| .NET       | `DashboardHost.ReplyAsync` and `RpcAsync`          | `DashboardHost.SameOrigin`   |

Each comparison applies the same rules:

1. `Origin` must be a scheme and an authority. A path, a query, a fragment, or user information
   fails, and so does a trailing `/`.
2. Letter case and the default port of the scheme do not change the host. The Python, Go, Rust,
   Ruby, and JVM comparisons use the host canonicalizer of the allowed hosts check.
3. More than one `Origin` header fails. The Go, Rust, JVM, and .NET comparisons count the headers.
   The TypeScript, Python, and Ruby hosts receive the values joined by a comma, which fails rule 1.

The Go `sameOrigin` parses `Origin` with `url.Parse`. A relative reference such as `null` thus
does not resolve against the request URL.

The conformance scenario `cross-origin-read` holds rule 2 and rule 3 for read procedures. Its
exchanges are `meta-cross-origin`, `tasks-cross-origin`, and `meta-missing-origin`. The unit tests
of each backend hold rule 1, because a conformance exchange posts only an RPC envelope.

A host behind a proxy that ends TLS must give each backend the scheme that the browser used, as the
mutation check already requires. Otherwise a module script or a fetch from the dashboard page
carries an `Origin` that does not match, and the backend refuses it.

### Error answers

An error answer goes to the browser. The message of an exception that a host did not write can
name a file path, a database address, or a user. Thus each of the seven hosts answers with a message
only when the host or the application wrote that message for the browser.

- The refusals of the host keep their status, code, and message. These are the input validation
  errors, the request ID bound, and the fixed refusals such as `NOT_FOUND`
  and `FORBIDDEN`.
- A deliberate RPC error of a procedure keeps its status, code, message, and data. The
  application writes that message. These types carry a message to the browser on purpose:

  | Host       | Deliberate error types                                               |
  | ---------- | -------------------------------------------------------------------- |
  | TypeScript | `ORPCError`                                                          |
  | Python     | none that an application can raise                                   |
  | Go         | `RPCError`                                                           |
  | Rust       | `RpcError`, and `Error::InvalidArgument` in `ProcedureError::Client` |
  | Ruby       | `RpcError`                                                           |
  | JVM        | `DashboardRpcException`                                              |
  | .NET       | `DashboardRpcException`                                              |

  The Rust host answers `Error::InvalidArgument` with 400 `BAD_REQUEST` and its text, as the
  documentation of `ProcedureError` states.

- Each other exception from a procedure answers 500 `INTERNAL_SERVER_ERROR` with the message
  `Internal server error`. This includes a `ValueError` (Python), an `ArgumentError` or a
  `JSON::ParserError` (Ruby), and an `IllegalArgumentException` (JVM) from an application
  procedure. The Python, Ruby, JVM, and .NET hosts log the exception.
- In the Python, Ruby, JVM, and .NET hosts, an argument error from a built-in procedure keeps its
  400 `BAD_REQUEST` answer and its message only when Workhorse code raised it. The host reads the
  frame that raised the error. In Python, that frame must run a `raise` statement, so an error of
  a runtime function such as `int` does not count. In .NET, a throw helper such as
  `ArgumentException.ThrowIfNullOrWhiteSpace` stands for the frame that called it. An argument
  error that a driver or a library raises gets the 500 answer.
- If the reader of the request body fails in the Go or Rust host, the host answers 400
  `BAD_REQUEST` with the fixed message `Malformed request. Ensure the request body is properly
  formatted and the 'Content-Type' header is set correctly.` and logs the error. Each host gives
  that answer for a JSON syntax error or a repeated key. It does not include parser text or the key.
  The size limit keeps its own answer.

If `Authorize` throws in the .NET backend, the backend logs the exception and answers 500 (see
[.NET backend](#net-backend)). In the TypeScript, Python, Ruby, Go, and JVM hosts, an exception
from `authorize` goes to the web framework, and the host writes no answer for it. In Rust,
`authorize` returns an `Authorization` and has no error.

### Request numbers

The browser app writes each request with `JSON.stringify`, and the TypeScript host reads it with
`JSON.parse`. So a request number is an IEEE-754 double for the browser and for the reference host.
Each of the seven hosts reads each number of a request body in the same way
([ADR 0132](../decisions/0132-read-each-request-number-as-json-parse-reads-it-in-each-dashboard-host.md)):

1. A float token, a number token with a fraction or an exponent, reads as the nearest double, with
   ties to even. This applies to each field of the input, also to free JSON such as a signal
   payload. A value of at most half the smallest subnormal double, about `2.47e-324`, reads as 0.
   PostgreSQL stores a negative zero as 0. Each host sends a double to SQL with its shortest
   digits, as `JSON.stringify` writes it, so PostgreSQL stores the same decimal from each host. The
   JVM host corrects `Double.toString`, which writes `4.9E-324` for `5e-324`. The Ruby host writes
   each float with `Float#to_s`, because the json gem writes `9.999999999999999e+22` for `1e23`.
2. A number past the double range is `BAD_REQUEST` in each field of the request body. This includes
   free JSON, a field that the procedure does not declare, and a member of the envelope other than
   `json`, such as `meta`. An integer reads as infinity when its magnitude is at
   least 2^1024 - 2^970, the midpoint between the largest double and 2^1024.
3. A number in a declared `integer` or `number` field reads as its double. The validator checks that
   double, so `2.0` and `1e0` are integers. The host sends an integral double of at most 2^53 in
   magnitude to SQL as an integer, so a SQL function can read the field as an integer. The
   `statsExport` fields `windowDays` and `pairLimit` are the exception (see
   [Statistics export](#statistics-export)).
4. An integer token in free JSON keeps the value of the parser of the host (see
   [Integer semantics](../parity.md#integer-semantics)).

Each host refuses a number past the double range with `request body has a number past the double range`.
A number token can have at most 1,000 characters after an optional minus sign. A longer token gives
`request body has a number longer than 1000 characters`. Each refusal is 400 `BAD_REQUEST` before
input validation and SQL. A read-only host refuses a mutation with 403 before it reads the body.

Each object must have unique keys after the host decodes JSON escapes. For example, `"n"` and
`"\u006e"` are the same key. Two separate objects can use the same key. The key and number checks
apply at each depth, including free JSON and members of the envelope outside `json`.

Each host has its own reader:

| Host       | Reader                                                                                                                                               |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript | `checkRequestTokens` checks keys and lengths before `JSON.parse`. An oRPC interceptor refuses an infinite number.                                    |
| Python     | `json.loads` calls `_read_number` for each token and `_request_object` for each object.                                                              |
| Go         | `readRequestValue` reads each token with `Decoder.Token`. `readNumber` converts each float and checks the range.                                     |
| Rust       | `request::parse` checks keys and lengths before `serde_json` reads the numbers with `float_roundtrip`.                                               |
| Ruby       | The json gem gives each float token as text to `RequestNumbers`. A scan refuses an integer token of more than 309 digits before the json gem parses. |
| JVM        | `Json.parseRequest` with `Double.parseDouble`. A walk refuses a `BigInteger` past the double range.                                                  |
| .NET       | `JsonNode.Parse` keeps the text. The host reads each float token with `double.Parse` and refuses an infinity.                                        |

The json gem of Ruby reads a float token such as `0e2147483648` as infinity, and it rounds a long
token to the wrong double. So the Ruby reader sends a token of at most 20 bytes to `Float` when its
value is from 10^-323 to below 10^308, where `Float` is exact and writes no warning. Near the ends
of that range, it compares the digits with the midpoints of the double range. It reads a longer
token from its first 800 significant digits and rounds the exact value one time. Thus a body of
2 MiB with long number tokens parses in less than 0.1 s. A body of about 300,000 short tokens such
as `1e300` takes about 0.55 s, because the json gem calls the reader for each float token.

### Page cache rule

The dashboard page holds `window.workhorseDashboard`. That runtime configuration names the operator
in `auditActor`. If a shared cache keeps the page, a later visitor can see the actor name of an
earlier operator. The browser can also show the page from its cache after logout (SM-1870).

Thus each backend sends its responses with these `Cache-Control` values:

| Response                                | `Cache-Control`                       |
| --------------------------------------- | ------------------------------------- |
| The dashboard page, `index.html`        | `no-store`                            |
| The TypeScript login page, `login.html` | `no-store`                            |
| An asset under `{basePath}/assets/`     | `public, max-age=31536000, immutable` |

Each asset name contains a content hash, so a cache can keep an asset. Task data does not reach a
cache through the page. An RPC read is a `POST` request, and each RPC request goes through
authorization.

The backends set the page value at these places:

| Backend    | Page response                                        |
| ---------- | ---------------------------------------------------- |
| TypeScript | `serveApplication` in `createDashboardHost`          |
| Python     | `DashboardHost._application`                         |
| Go         | `handler.serveApplication` in `go/dashboard/host.go` |
| Rust       | `Host::application` in `rust/src/dashboard/mod.rs`   |
| Ruby       | `Dashboard#application`                              |
| JVM        | `Dashboard.application`                              |
| .NET       | `DashboardHost.Application`                          |

The HTTP tests of the Python, Go, Rust, Ruby, JVM, and .NET backends assert both values.

### Python backend

`workhorse.dashboard.DashboardHost` is the Python WSGI backend. Its first argument, `connection`,
gives the host its database connections (see [Python connections](#python-connections)). The
constructor also takes these arguments:

- `authorize`, `path`, `environment`, `audit_actor`, `read_only`;
- `browser_modules`, `configured_workers`, `maintenance_loops`, `allowed_hosts`;
- `statement_timeout_ms`, the read bound (see [Read timeouts](#read-timeouts));
- `redact_error_stacks` (see [Error-stack redaction](#error-stack-redaction));
- the optional `enqueue_test` extension.

Each connection must have `autocommit=True`. Thus a WSGI request cannot leave locks or an idle
transaction open.

`DashboardPrincipal.actor` is the authenticated identity. `DashboardResponse` lets the authorization
hook return a complete denial or redirect response. `audit_actor` names the actor only when
`authorize` returns `True`. Its default is `dashboard`.

The host handles a request in this order:

1. A non-empty `allowed_hosts` refuses any other `HTTP_HOST` with 421.
2. `authorize` runs.
3. `assert_sync_compatible` runs (see [Python connections](#python-connections) for when).
4. The host refuses a cross-origin read (see [Cross-origin reads](#cross-origin-reads)). It rejects
   a cross-origin mutation, before decoding input.
5. It validates through `dashboard_v1.validate_input`, and it drops each input key that the schema
   does not declare (see [Undeclared input keys](#undeclared-input-keys)).
6. It overwrites `audit.actor`.
7. It calls the private `workhorse.dashboard._backend.DashboardBackend`.

The backend's `procedures()` implements the database-owned contract procedures through versioned
dashboard views and lifecycle functions. `previewRetentionPolicy` calls
`dashboard_retention_preview_v1`, as every host does. The host supplies `enqueueTest` and
`setSchedulePaused`. The behavior of these two procedures belongs to the embedding runtime.
`python/tests/test_dashboard_conformance.py` executes every scenario and every exchange against
both writable and read-only hosts.

The `dashboard/v1` input schemas use ECMA-262 `pattern`. `dashboard_v1.py` compiles each pattern
through `_ecma_pattern` before `re` reads it:

- Outside a bracket expression, `$` becomes `\Z`. Thus a final line feed does not match.
- It compiles the result with `re.ASCII`. Thus `\d` matches only the ten ASCII digits.

`typescript/dashboard-server/spec/generate-bindings.ts` writes this function with the validator.

### Python connections

The `connection` argument of `DashboardHost` takes one of three values.
`workhorse.dashboard._connections.connection_source` reads it in this order:

| Value                                                       | What the host does                                                                                                                                                           |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A `psycopg_pool.ConnectionPool`                             | It borrows one connection with `pool.connection()` for each procedure and for each compatibility check. It returns the connection on every path, also after an error.        |
| A callable with no `cursor` attribute: a connection factory | It calls the factory when a request first needs a connection, and it keeps that connection. It runs one procedure at a time on it.                                           |
| Any other value: one connection                             | It runs one procedure at a time on that connection. It never replaces the connection. The constructor raises `ValueError` if the connection does not have `autocommit=True`. |

A read uses several statements in one transaction. With a factory or one connection, the host runs
one procedure at a time, so a statement of another request cannot run inside the read transaction.
No other code may use that connection while a request runs. With a pool, the procedures of
different requests run at the same time, each on its own connection. A context variable gives
each procedure the connection that the host lent to it.

`FactoryConnections.lend` calls the factory on the request thread while it holds the lock of the
host. `psycopg.connect` has no default `connect_timeout`, so a factory without one can wait until
the operating system ends the TCP connection attempt, for example after a network failure that drops
packets. Each other request of that host then waits for the lock and keeps its WSGI thread. Thus a
request waits for the factory lock at most `statement_timeout_ms`, 15,000 ms by default. A request
can then wait for one read of another request, because that option also bounds each read.

After the bound, the lend raises `_ConnectionWaitTimeoutError`, and the request fails without a
connection. The host does not send its procedure. The compatibility check before a procedure
answers the fixed `503`, and the lend of the procedure answers `500 INTERNAL_SERVER_ERROR`. The log
records the error in both cases. Only the request that holds the lock calls the factory, so only
one request replaces the connection.

A factory host checks compatibility only for a procedure request. The page, its assets, and the
redirect read no database, so they do not wait for the lock and do not call the factory. The
request that calls the factory still waits until the factory returns. Thus each factory must bound
its connect time, for example with
`partial(psycopg.connect, url, autocommit=True, connect_timeout=5)` for 5 seconds.

With one connection, the wait for the lock has no bound, as before. With a pool, the pool opens
connections in its own threads. A request waits for a connection at most the `timeout` of the pool,
30 seconds by default in `psycopg_pool`, and then fails with `PoolTimeout`.

The host replaces a connection only after a procedure ends:

- With a factory, if the connection is closed, broken, or not idle when the procedure ends, the
  host closes it and forgets it. The next request calls the factory again.
- With a pool, the pool decides. `psycopg_pool` discards a closed or broken connection and opens
  another.
- With one connection, the host keeps the connection. After the connection is lost, each request
  fails until the application makes a new host.

The host never sends a procedure again. The request that finds a lost connection fails with the
answer that any driver error gets: `500 INTERNAL_SERVER_ERROR` from a procedure, or the fixed `503`
answer from the compatibility check (see [Schema compatibility answer](#schema-compatibility-answer)).
Thus a mutation runs at most one time for each request.

The host refuses a factory or pool connection that it cannot use, before a statement runs on it. It
refuses a connection without `autocommit=True`. It also refuses a connection that psycopg does not
report idle, for example after the factory sent `BEGIN`. Otherwise a mutation runs inside that
transaction and answers `200`. Then the host closes the connection, and the change rolls back. The
host makes this check each time it lends a connection, also for a factory connection that it kept
from an earlier request, because the application can change that connection between two requests.
The host closes and forgets a refused factory connection, and a refused pool connection goes back to
the pool. The request fails with the same answers, and the log records the error.

The host examines a factory or pool connection again after a procedure returns normally. If the
procedure left the connection without `autocommit=True`, or psycopg does not report it idle, the
request fails with `500 INTERNAL_SERVER_ERROR`, and the log records the error. An example is a
procedure that sends `BEGIN`, enqueues a task, and returns. The host closes the connection, so the
open transaction ends with no commit. Without this rule, a factory host answers `200` for a task
that then rolls back. `pool.connection()` commits an open transaction when its block ends normally,
so without this rule a pool host commits a transaction that the procedure did not end. The host
forgets the closed factory connection, and the pool replaces the closed pool connection. If the
procedure raises, its error stays the error of the request. The host does not send the procedure
again. One connection keeps its behavior: the host does not examine it after a procedure.

The host checks compatibility as follows:

- With a pool or one connection, the host caches a passing answer for its life. These connections
  reach one database. The other hosts also cache one passing answer. The .NET host also clears its
  answer when a procedure reports a compatibility error, so the next request checks again.
- With a factory, the host checks each new connection before a procedure uses it. It caches the
  passing answer for that connection only, because a factory can give a connection to a different
  database. The host checks in the lend of the procedure too, so a connection that another request
  replaced cannot skip the check.

A failed check caches nothing. The next request checks again, on the same connection if it is
usable. The host replaces a factory connection only when it is closed, broken, or not idle, or when
it does not use `autocommit=True`, not because a check refused it.

The health document cache (see [Human waits](#human-waits)) follows the same
rule. With a factory, a cached document holds only for the connection that read it. After the host
replaces the connection, the next procedure that needs the document reads it again. With a pool or
one connection, the document holds for three seconds, as in the other hosts.

### Procedure document functions

These functions return their complete `dashboard/v1` response documents:

- `workhorse.dashboard_tasks_v1(p_input jsonb)`
- `workhorse.dashboard_queues_v1(p_input jsonb)`
- `workhorse.dashboard_task_counts_v1(p_input jsonb)`
- `workhorse.dashboard_task_facets_v1(p_input jsonb)`
- `workhorse.dashboard_activity_v1(p_input jsonb)`
- `workhorse.dashboard_events_v1(p_input jsonb)`
- `workhorse.dashboard_task_detail_v1(p_input jsonb)`
- `workhorse.dashboard_human_waits_v1(p_input jsonb)`
- `workhorse.dashboard_stats_export_v1(p_input jsonb)`. It returns the statistics export document.
  See [Statistics export](#statistics-export).
- `workhorse.dashboard_retention_preview_v1(p_input jsonb)`. It merges the input `definition` into
  the effective retention policy. An absent setting keeps its effective value, and an explicit null
  disables its category. It returns the `RetentionPolicyImpact` document: each count is capped at
  10,000, and `capped` is true for a count with more eligible rows.

Two functions return one document or SQL `NULL`:

- `workhorse.dashboard_checkpoint_value_v1(p_input jsonb)` returns one complete checkpoint
  document. It returns SQL `NULL` when the task has no checkpoint of that name.
- `workhorse.dashboard_event_detail_v1(p_input jsonb)` returns one complete event-detail document.
  It returns SQL `NULL` when the stable event identity does not exist.

TypeScript, Python, Go, Rust, Ruby, JVM, and .NET hosts validate the wire input. They call the matching
function and decode its single `jsonb` result.

#### Undeclared input keys

Each host drops each input key that the request schema of the procedure does not declare, before
the procedure runs. The TypeScript host does it with its schema parse. The other hosts walk the
generated schema: the first `anyOf` branch that accepts a value owns it, and an object schema with
`additionalProperties`, such as `signalTask.payload`, keeps every key. Each SQL function reads its
input document by key, so an undeclared key, such as `health` in a `system` read, does not reach
SQL. The `reads/system-drops-undeclared-input-key` conformance exchange fixes this behavior. The TypeScript host can add its application-owned
durability summary after `dashboard_tasks_v1` or `dashboard_task_detail_v1` returns.
`DashboardDurabilityProjector` is an in-process callback, not database state.

### Go backend

`dashboard.NewHandler` is the Go `net/http` backend. `HandlerOptions` takes a caller-owned
`workhorse.Executor` plus these options:

- `Authorize`, `Path`, `Environment`, `ReadOnly`;
- `BrowserModules`, `ConfiguredWorkers`, `MaintenanceLoops`, `AllowedHosts`;
- `StatementTimeout`, the read bound (see [Read timeouts](#read-timeouts));
- `RedactErrorStacks` (see [Error-stack redaction](#error-stack-redaction));
- optional `Procedures` extensions.

A non-empty `AllowedHosts` refuses any other `Request.Host` with 421 before `Authorize` runs.
`Principal.Actor` supplies authenticated attribution. `Authorization.Response` can supply a
complete denial or redirect.

The handler preserves the same authorization, compatibility, CSRF, validation, attribution, and
dispatch order as Python. `RPCError` carries defined status, code, message, and data.

`typescript/dashboard-server/test/go-conformance.test.ts` runs the shared fixture verifier against
the Go HTTP backend. `go/dashboard/cmd/conformance` supplies the contract's `enqueueTest` and
`setSchedulePaused` extensions and the writable/read-only deployments.

### JVM backend

`run.workhorse.dashboard.Dashboard` is the JVM backend. It implements
`jakarta.servlet.Filter`. `Dashboard.builder(ConnectionSource connections, DashboardAuthorizer
authorize)` returns a `Dashboard.Builder` with these options and defaults:

| Option              | Default                     |
| ------------------- | --------------------------- |
| `path`              | `"/workhorse"`              |
| `environment`       | `"development"`             |
| `auditActor`        | `"dashboard"`               |
| `readOnly`          | `false`                     |
| `browserModules`    | empty                       |
| `configuredWorkers` | empty                       |
| `maintenanceLoops`  | `{"tickIntervalMs": 1000}`  |
| `allowedHosts`      | empty                       |
| `procedures`        | empty                       |
| `enqueueTest`       | unset, so the procedure 403 |
| `setSchedulePaused` | unset, so the procedure 403 |
| `codec`             | `JsonCodec.standard()`      |
| `statementTimeout`  | `Duration.ofSeconds(15)`    |
| `redactErrorStacks` | `false`                     |

The Kotlin module adds no dashboard API. A Kotlin application uses the Java API.

`DashboardAuthorizer.authorize(HttpServletRequest)` returns a sealed `DashboardAuthorization`:
`principal(actor)`, `allow()`, `deny()`, or `response(status, headers, body)`. `Principal.actor` is
the authenticated identity. `auditActor` names the actor only when `authorize` returns `allow()`.
`deny()` answers 401 with `{"error":"Unauthorized"}`.

`response` lets the authorizer give a
complete denial or redirect, as Ruby's Rack response and Python's `DashboardResponse` do. The filter
sends its status, headers, and body as-is. `response` copies the headers and the body, and throws
`IllegalArgumentException` for a status outside 100 through 599.

If `authorize` throws a
checked exception other than `IOException` or `ServletException`, the filter wraps it in a
`ServletException`.

The filter reads the request path as `getRequestURI()` less `getContextPath()`. `owns(path)` is true
for the base path and for each path under it. The filter passes any other request, and any request
that is not HTTP, to `chain.doFilter`. Thus the host's own servlets still answer it.

The filter handles a request that it owns in this order:

1. A non-empty `allowedHosts` refuses any other `Host` with 421, before `authorize` runs.
2. `authorize` runs. A `deny()` or a `response` ends the request here.
3. The schema compatibility check runs. The filter caches only a passing answer.
4. The filter refuses a cross-origin read with 403 (see [Cross-origin reads](#cross-origin-reads)).
   It rejects a mutation that is not same-origin with 403, before it decodes the input. It then
   rejects a mutation on a read-only host with 403.
5. It reads at most 2 MiB of request body, and answers 413 for a larger body.
   It answers 400 for a body that is not JSON, or for a number token with more than 1,000
   characters after an optional minus sign. The limit also applies to `signalTask.payload` and
   `completeHumanWait.result`. The Go, Ruby, and Python hosts accept a longer number there.
6. It validates the input against the generated `dashboard/v1` schemas. A mutation `audit.requestId`
   of more than 512 UTF-8 bytes answers 400.
7. It overwrites `audit.actor`, and calls the procedure.

Each `allowedHosts` entry is a bare `host[:port]`. `build()` throws `IllegalArgumentException` for
an entry with user information, a path, a query, a fragment, or an empty port. The filter compares
hosts in lowercase, without the default port of the request scheme. The same-origin check compares
the `Origin` scheme and host with `getScheme()` and the `Host` header as exact strings.

Reads and controls go through `Admin`, `Queue`, and the generated `SqlCatalogue` statements. Each
call uses its own connection. A control runs in autocommit, and a read runs in its own read-only
transaction (see [Read timeouts](#read-timeouts)). The jar carries the browser
bundle as resources, and the filter unpacks it once. It serves each asset with `Cache-Control:
public, max-age=31536000, immutable`.

The `dashboard/v1` input schemas use ECMA-262 `pattern`. The filter compiles each pattern through
an internal translator before `java.util.regex` reads it:

- Outside a bracket expression, `^` becomes `\A` and `$` becomes `\z`. Thus a final line terminator
  does not match.
- The translator accepts literals, `\d`, the escaped syntax characters, bracket expressions, groups,
  non-capturing groups, alternation, and quantifiers.
- It refuses every other construct, such as `.`, a lookaround, a backreference, `\s`, `\b`, a
  property escape, or a flag, with `IllegalArgumentException`.

`DashboardConformanceTest` replays every shared fixture exchange against a writable and a read-only
filter in an embedded servlet container.

### .NET backend

`Workhorse.AspNetCore` is the .NET backend. The extension method
`IEndpointRouteBuilder.MapWorkhorseDashboard(string pattern, DashboardOptions options)` maps one
route group under `pattern`, with a catch-all route for the browser application. It returns the
`IEndpointConventionBuilder` of the group. Thus the host can add its own metadata, for example
`RequireAuthorization("operators")` or a rate limiter. `Authorize` still runs for each request.

`pattern` is a literal mount path, such as `/workhorse`, and `/` mounts the dashboard at the root. A
pattern with a route parameter throws `ArgumentException`. A request outside the group goes to the
other endpoints of the host, because endpoint routing matches only the routes of the group. The
backend reads `HttpRequest.PathBase`, so an application under a path base still works.

`DashboardOptions` has these properties and defaults:

| Property            | Default                                            |
| ------------------- | -------------------------------------------------- |
| `DataSource`        | `required`                                         |
| `Authorize`         | `required`                                         |
| `Environment`       | `"development"`                                    |
| `AuditActor`        | `"dashboard"`                                      |
| `ReadOnly`          | `false`                                            |
| `BrowserModules`    | empty                                              |
| `ConfiguredWorkers` | empty                                              |
| `MaintenanceLoops`  | `{"tickIntervalMs": 1000}`                         |
| `AllowedHosts`      | empty                                              |
| `Procedures`        | empty                                              |
| `EnqueueTest`       | unset, so the procedure 403                        |
| `SetSchedulePaused` | unset, so the procedure 403                        |
| `Json`              | `null`, which selects `JsonSerializerDefaults.Web` |
| `StatementTimeout`  | `TimeSpan.FromSeconds(15)`                         |
| `RedactErrorStacks` | `false`                                            |

`Authorize` is a `Func<HttpContext, ValueTask<DashboardAuthorization>>`. `DashboardAuthorization` is
a closed result family with four factory methods: `Principal(actor, claims)`, `Allow()`, `Deny()`,
and `Response(status, headers, body)`. A principal names its own actor. `AuditActor` names the actor
only when `Authorize` returns `Allow()`. `Deny()` answers 401 with `{"error":"Unauthorized"}`.
`Response` sends its status, headers, and body as they are. If `Authorize` throws, the backend logs
the error and answers 500 with `{"error":"Internal Server Error"}`. This includes an
`OperationCanceledException` that the client did not cause. If the client cancels the request, the backend ends the request with no answer and no log.

A `DashboardProcedure` is a delegate over the `JsonElement` input, the actor, and a
`CancellationToken`. `Procedures` adds or replaces procedures by name. A procedure can throw
`DashboardRpcException` with a status, a code, an error message, and optional details. The backend encodes
the result of a host procedure with `Json`.

The backend handles a request under the mount path in this order:

1. A non-empty `AllowedHosts` refuses any other `Host` with 421, before `Authorize` runs.
2. `Authorize` runs. A `Deny()` or a `Response` ends the request here.
3. The schema compatibility check runs. The backend caches only a passing answer.
4. The backend refuses a cross-origin read with 403 (see [Cross-origin reads](#cross-origin-reads)). It rejects a mutation that is not
   same-origin with 403, before it decodes the input, and a mutation on a read-only host with 403.
5. It reads at most 2 MiB of request body, and answers 413 for a larger body. It answers 400 for a
   body that is not JSON, or for a number token with more than 1,000 characters after an optional
   minus sign.
6. It validates the input against the generated `dashboard/v1` schemas. A mutation
   `audit.requestId` of more than 512 UTF-8 bytes answers 400.
7. It overwrites `audit.actor`, and calls the procedure.

Each `AllowedHosts` entry is a bare `host[:port]`. The backend compares hosts in lowercase, without
the default port of the request scheme. The backend is same-origin only, so a CORS policy must not cover the group. The CORS middleware
answers a preflight request before the backend sees it. A host
behind a proxy that ends TLS must apply the forwarded headers middleware first.

Reads and controls go through `Admin`, `Queue`, and the generated `DashboardSqlCatalogue`
statements. `typescript/dashboard-server/spec/generate-bindings.ts` writes the procedure bindings
into `V1.g.cs`. Each call uses its own connection. A control runs in autocommit, and a read runs in
its own read-only transaction (see [Read timeouts](#read-timeouts)). The assembly embeds the browser bundle as resources, and the backend unpacks it once.
It serves each asset with `Cache-Control: public, max-age=31536000, immutable`. The backend is
asynchronous throughout, so it needs no synchronous I/O from Kestrel.

The `dashboard/v1` input schemas use ECMA-262 `pattern`. The backend compiles each pattern through
an internal translator before `System.Text.RegularExpressions` reads it:

- Outside a bracket expression, `^` becomes `\A` and `$` becomes `\z`. Thus a final line terminator
  does not match.
- `\d` becomes `[0-9]` outside a bracket expression, and `0-9` inside one. Thus a non-ASCII digit does not match.
- The translator accepts literals, escapes, bracket expressions, `\d`, `^`, `$`, groups,
  non-capturing groups, alternation, and quantifiers.
- It refuses every other construct, such as `.`, a lookaround, a backreference, `\s`, `\w`, `\b`, a
  property escape, or a flag, with `ArgumentException`.
- It compiles the result with `RegexOptions.NonBacktracking` and `RegexOptions.CultureInvariant`.

`DashboardConformanceTests` replays every shared fixture exchange against a writable and a
read-only backend.

### Presentation policy

ADR 0037 keeps presentation policy out of those backends. The backends return raw inputs:

- `settings.recommendationInputs` returns health reasons, rollup measurements, fallback-partition
  counts, and the measured enqueue rate.
- `system.status.reasons` returns the database verdict inputs without English checks.
- Retry buckets use `upperBoundMs`.
- Worker rows use `lastHeartbeatAt`.
- `activity` returns every group.
- System queue rows retain database order.
- `cron.maintenance` returns the maintenance policy, cadences, and routine state instead of
  fabricated schedule rows.
- Retention categories and storage relations carry identifiers and measurements without labels or
  groups.

`dashboard/app/src/presentation-policy.ts` owns the exact presentation policy:

| Function                                                                   | Behavior                                                                                                                                                                                                                           |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deriveSettingsRecommendations`                                            | Warns about cleanup pressure when the measured daily enqueue rate exceeds 80% of the daily deletion ceiling. Derives the retention, rollup, and fallback-partition recommendations.                                                |
| `healthCheckMessages`, `retentionCategoryLabels`, `presentStorageRelation` | Map reason, retention-category, and relation identifiers to English wording and storage groups.                                                                                                                                    |
| `retryBucketLabel`                                                         | Maps upper bounds of 60,000, 300,000, 900,000, and 3,600,000 milliseconds to `1m`, `5m`, `15m`, and `1h`. Every other bound is `later`.                                                                                            |
| `workerStatus`                                                             | See the status rules below.                                                                                                                                                                                                        |
| `sortQueuesByRisk`                                                         | Orders descending by `oldestReadyMs + ready * 1,000 + dueSoon * 100`, then by queue name.                                                                                                                                          |
| `activityChartModel`                                                       | Keeps at most 10 legend series. When more exist, it keeps the nine highest-count groups and combines the rest into one `Other` series. Keys each series `series-<position>`, never by its group name.                              |
| `presentSchedules`                                                         | Adds the `workhorse:tick`, `workhorse:history-partitions`, `workhorse:history-retention`, and `workhorse:terminal-storage` rows. Derives their descriptions and maintenance state from the raw policy, cadence, and routine state. |

`workerStatus` checks these conditions in order:

1. `active` when `activeTasks` is positive.
2. `idle` when a registered worker's heartbeat is at most 30,000 milliseconds old.
3. `recent` when `lastSeenAt` is at most 300,000 milliseconds old.
4. `offline` otherwise.

## Dashboard package boundary

Core owns the dashboard's relational read contract.

### Version 1 views

The version 1 views expose these exact columns:

| View                               | Columns                                                                                                                                                                                                                                                                                                       |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dashboard_attempt_history_v1`     | `attempt_id`, `task_id`, `attempt`, `fence_token`, `worker_id`, `outcome`, `started_at`, `claimed_at`, `finished_at`, `error`, `occurred_at`                                                                                                                                                                  |
| `dashboard_concurrency_policy_v1`  | `namespace`, `queue_name`, `max_active`, `max_active_per_key`, `updated_at`                                                                                                                                                                                                                                   |
| `dashboard_human_wait_v1`          | `task_id`, `queue_name`, `task_type`, `token_name`, `context`, `attempt`, `created_at`, `completed_at`, `completed_by`, `deadline_at`                                                                                                                                                                         |
| `dashboard_task_checkpoint_v1`     | `task_id`, `checkpoint_name`, `checkpoint_value`, `attempt`, `fence_token`, `worker_id`, `created_at`                                                                                                                                                                                                         |
| `dashboard_task_child_v1`          | `parent_task_id`, `child_task_id`, `child_name`, `created_at`, `joined_at`                                                                                                                                                                                                                                    |
| `dashboard_task_redrive_v1`        | `source_task_id`, `target_task_id`, `request_id_preview`, `request_id_digest`, `request_id_length`, `requested_by`, `reason`, `source_state`, `target_initial_state`, `requested_at`                                                                                                                          |
| `dashboard_task_event_v1`          | `event_id`, `task_id`, `attempt`, `event_type`, `details`, `occurred_at`                                                                                                                                                                                                                                      |
| `dashboard_task_outcome_v1`        | `task_id`, `state`, `current_attempt`, `run_at`, `error`, `finished_at`, `updated_at`                                                                                                                                                                                                                         |
| `dashboard_task_progress_v1`       | `task_id`, `progress_value`, `revision`, `attempt`, `fence_token`, `worker_id`, `created_at`, `updated_at`                                                                                                                                                                                                    |
| `dashboard_task_query_v1`          | `task_id`, `queue_name`, `task_type`, `created_at`                                                                                                                                                                                                                                                            |
| `dashboard_task_runtime_v1`        | `task_id`, `queue_name`, `state`, `current_attempt`, `fence_token`, `run_at`, `ready_at`, `worker_id`, `acquired_at`, `heartbeat_at`, `expires_at`, `attempt_timeout_at`, `wait_name`, `attempt_started_at`, `cancel_requested_at`, `cancel_requested_by`, `cancel_reason`, `error`, `updated_at`, `priority` |
| `dashboard_task_v1`                | `id`, `queue_name`, `task_type`, `concurrency_key`, `payload`, `payload_redact_keys`, `result_redact_keys`, `tags`, `max_attempts`, `retry_policy`, `deadline_at`, `execution_timeout_ms`, `created_at`, `priority`, `budget_name`, `budget_cost`                                                             |
| `dashboard_task_wait_v1`           | `task_id`, `wait_name`, `mode`, `duration_ms`, `requested_wake_at`, `wake_at`, `attempt`, `fence_token`, `worker_id`, `created_at`                                                                                                                                                                            |
| `dashboard_maintenance_policy_v1`  | `singleton`, `timezone`, `partition_preparation_interval_ms`, `terminal_cleanup_interval_ms`, `history_retention_local_time`, `statistics_rollup_interval_ms`, `statistics_group_limit`, `statistics_recompute_buckets`, `updated_at`                                                                         |
| `dashboard_maintenance_run_v1`     | `run_id`, `routine_name`, `started_at`, `completed_at`, `outcome`, `rows_affected`, `phases`                                                                                                                                                                                                                  |
| `dashboard_maintenance_state_v1`   | `routine_name`, `last_started_at`, `last_completed_at`, `last_completed_local_date`, `terminal_cleanup_backlog_since`                                                                                                                                                                                         |
| `dashboard_queue_control_v1`       | `queue_name`, `paused`, `tier`, `record_attempts`, `record_claims`                                                                                                                                                                                                                                            |
| `dashboard_rate_limit_policy_v1`   | `queue_name`                                                                                                                                                                                                                                                                                                  |
| `dashboard_retention_policy_v1`    | `singleton`, `task_event_retention_days`, `attempt_history_retention_days`                                                                                                                                                                                                                                    |
| `dashboard_schedule_definition_v1` | `namespace`, `schedule_name`, `cron_expression`, `timezone`, `queue_name`, `task_type`, `configured_enabled`, `paused`, `paused_by`, `paused_reason`, `paused_at`, `revision`, `updated_at`, `priority`, `catchup_policy`, `last_skipped_at`, `last_skipped_count`, `last_skipped_through`                    |
| `dashboard_schedule_occurrence_v1` | `namespace`, `schedule_name`, `occurrence_at`, `fired_at`                                                                                                                                                                                                                                                     |
| `dashboard_signal_wait_v1`         | `task_id`, `queue_name`, `task_type`, `signal_name`, `attempt`, `created_at`, `deadline_at`                                                                                                                                                                                                                   |
| `dashboard_worker_registry_v1`     | `worker_id`, `hostname`, `pid`, `queue_name`, `concurrency`, `lease_ms`, `heartbeat_ms`, `poll_ms`, `maintenance_interval_ms`, `maintenance_routine_poll_ms`, `registry_interval_ms`, `active_slots`, `draining`, `paused`, `started_at`, `last_heartbeat_at`, `queue_names`, `schedule_namespaces`           |

Three views carry extra rules:

- `dashboard_task_outcome_v1`: `result` is absent. Read it through `dashboard_task_result_v1`.
- `dashboard_task_query_v1`: the routing projection has an index on `queue_name` and an index on
  `task_type`.
  A facet list therefore seeks one row per distinct value. A task list filtered by queue or task
  type prunes on the same indexes.
- `dashboard_task_v1`: `payload` is `redact_top_level_keys_v1(payload, payload_redact_keys)`. The
  view projects the key arrays, so a reader can report how many keys the view withheld.

### Task result and estimate

`dashboard_task_result_v1(p_task_id uuid)` returns one task's terminal result with the
operator-declared `result_redact_keys` removed.

It is a function, not a view column, because the two inputs are in different relations. The
redaction keys are on `task`, and the result is on `task_outcome`. If `dashboard_task_outcome_v1`
projected a redacted `result`, every reader of that view would join to `task`. Those readers include
the task list and the activity chart, which never read a result.
`docs/benchmarks/results/2026-08-22-dashboard-read-surface.json` records both plans.

`dashboard_task_estimate_v1()` returns an estimate of the number of rows in the private `task`
table. The dashboard uses it to choose exact or adaptive counts without naming the private
relation. `dashboard_task_counts_v1` and `dashboard_queues_v1` compare it with 50,000.

The function is volatile, because the current number of pages can change inside one statement.

The function estimates the rows as the planner does. `ANALYZE` and `VACUUM` store `reltuples` and
`relpages` in `pg_class`, and a later insert changes neither value. Thus the function reads the
current number of pages, `pg_relation_size` divided by `block_size`, and applies the first rule
that matches:

1. If the table has no pages, the estimate is 0.
2. If `reltuples` and `relpages` are both above 0, the estimate is `reltuples / relpages`
   multiplied by the current number of pages, rounded.
3. Otherwise no stored density exists. `reltuples` is -1 before the first `ANALYZE` or `VACUUM`.
   `relpages` is 0 after an `ANALYZE` of an empty table. `reltuples` is 0 on the old pages after an
   `ANALYZE` that found no live row, for example after a `DELETE` of every task. The estimate is then
   the current number of pages multiplied by `(block_size - 24) / (28 + width)`, in integer division
   and at least 1. `width` is the sum of the column widths. The width of a column is its `avg_width`
   in `pg_stats`, if the last `ANALYZE` stored one. Otherwise it is the length of the column type,
   or 32 bytes for a variable-length type.

Rule 3 uses the row width that the planner uses for a table without a stored density. The function
differs from the planner in three points:

- It assumes no minimum of 10 pages for a table that has never been analyzed.
- It applies rule 3 when `reltuples` is 0 and `relpages` is above 0. The planner uses the stored
  density 0 there, so its estimate stays at 1 row after a refill. Thus, after a `DELETE` of every
  task and an `ANALYZE`, the function estimates rows on the dead pages until `VACUUM` removes them.
- It assumes the fill factor 100, the default of `task`. PostgreSQL 17 and later apply the fill
  factor of the table in rule 3.

`pg_stats` shows a column only to a role that can read it, so another role can get the type width.

Since schema version 91, a bulk insert after the last `ANALYZE` therefore raises the estimate at
once. Before, the estimate was the stored `reltuples`. Until autoanalyze ran, a bulk enqueue left the
estimate below the threshold, and the sidebar counts read every task row.

### Redaction scope

`payload_redact_keys` and `result_redact_keys` apply only to the payload and the result. The
dashboard read surface returns these other handler-written values as the handler stored them:

| Value              | Stored in                          | Dashboard reads                                                                          |
| ------------------ | ---------------------------------- | ---------------------------------------------------------------------------------------- |
| Checkpoint value   | `task_checkpoint.checkpoint_value` | `dashboard_task_detail_v1` (`checkpoints`), `dashboard_checkpoint_value_v1`              |
| Progress value     | `task_progress.progress_value`     | `dashboard_task_detail_v1` (`progress.value`)                                            |
| Human-wait context | `task_human_wait.context`          | `dashboard_task_detail_v1` (`humanWait.context`), `dashboard_human_waits_v1` (`context`) |

No dashboard function applies `redact_top_level_keys_v1` to these values. If a handler copies a secret into
one of them, every dashboard operator can read that secret. The handler must remove each secret
before it saves a checkpoint, sets a progress value, or starts a human wait. The
`redaction-scope/checkpoint-keeps-payload-redaction-key` conformance exchange fixes this behavior: a
checkpoint key that the payload redacts stays in `checkpointValue`.

Two mutations also return a stored value without redaction:

| Value                 | Stored in                  | Dashboard responses                                                                              |
| --------------------- | -------------------------- | ------------------------------------------------------------------------------------------------ |
| Signal payload        | `task_signal_wait.payload` | `signalTask` (`payload`) for `delivered`, `duplicate`, `already_delivered`, and `conflict`       |
| Human decision result | `task_human_wait.result`   | `completeHumanWait` (`result`) for `completed`, `duplicate`, `already_completed`, and `conflict` |

For `already_delivered`, `already_completed`, and `conflict`, the value is the one of the first
delivery, which another operator or a worker can have sent. Thus an operator with write access can
read that value with a new idempotency key. These responses are part of the released `dashboard/v1`
contract. Each refused try writes a `signal_rejected` or `human_wait_rejected` event with the name of
the operator, so the read is recorded. No dashboard read returns either value: the events record
only `payload_bytes` and `result_bytes`.

The task listing reads human-wait context only through `dashboard_human_wait_quick_action_v1`. That
function returns the `dashboard.quickAction.label` string, trimmed and cut to 200 characters. It
returns no other part of the context.

### Task listing

`dashboard_tasks_v1(p_input jsonb)` applies these inputs and returns the complete version 1
task-page JSON document: `filter`, `queue`, `worker`, `taskType`, `priority`, `tags`, `search`,
`sort`, `page`, `pageSize`, and `count`.

Before the backend calls the function, the wire validator applies these limits:

| Input                        | Limit                             |
| ---------------------------- | --------------------------------- |
| `pageSize`                   | 25, 50, or 100                    |
| `page`                       | at most `dashboardPageMax`, 100   |
| selected tags                | at most 20 values                 |
| each search or string filter | at most 200 characters            |
| `priority`                   | null, or -100 through 100         |
| `sort`                       | `updated` (default) or `priority` |

#### Task indicators

On `/tasks`, the **Indicators** column follows **Task**. On a narrow screen, the Phosphor icons
appear under the task name. The icons form one button. Hover over it, focus it with the keyboard,
or tap it to see all indicators with labels. For more than four indicators, the button shows three
icons and `+N` for the others. The drawer and the standalone task page also show the full list.

If the priority is not zero, **Indicators** shows a flag with the priority number.
The flag and number count as one icon and stay visible even when the row shows `+N`.
The listing omits zero priority and shows no priority badge beside the task name.

**Waiting now** requires evidence of a current wait. **Configured** shows settings, not a prediction
of what prevents a claim. **Recorded** shows evidence of past use, not a current wait.
The indicators do not show when no worker has a matching handler version.

**Configured** shows the execution timeout. On the full tier, it counts active execution time
across lease releases in the same attempt. On the fast tier, the timeout restarts on each claim.

In the [claim spacing demo](https://demo.workhorse.run/production/tasks?tags=claim-spacing), inspect a
catalog task. Its claim budget is `catalog-pages`. Check **Task history** for the time before a claim.

Schema 128 adds optional `featureHints` to each row of `tasks` and `tasksCursor` and to the root
of `taskDetail`. All fields are optional. If a host omits the object, the dashboard uses only the
other fields in the response. The hints contain no raw keys, payloads, checkpoint values, or wait context.

`dashboard_tasks_v1` and `dashboard_tasks_cursor_v1` select the page before they use `CROSS JOIN LATERAL`
with `dashboard_task_feature_hints_v1`. This function uses indexed lookups by task ID and returns
one row per task with one column, `feature_hints jsonb`. `dashboard_task_detail_v1` selects that
column for one task. Only for a live task does the function call
`dashboard_task_live_hints_v1(uuid, timestamptz, text, boolean, text)` for current limits, queue
state, permit suspension and batch evidence.

- Task settings: `deadlineAt`, `executionTimeoutMs`, `hasConcurrencyKey`, `budgetName` and
  `budgetCost`. For a named budget, the default cost is one token per start.
- Live tasks only: `queuePaused`, `queueMaxActive`, `queueRateLimit`, `queueRateIntervalMs`,
  `queueBurst`, `budgetMaxActive`, `budgetRateLimit`, `budgetRateIntervalMs`, `budgetBurst` and
  `cooldownUntil`. Only tasks with a concurrency key can also have `queueMaxActivePerKey`,
  `keyRateLimit`, `keyRateIntervalMs` and `keyBurst`. These are current settings and state, not
  values at claim.
- Active permit suspension only: `permitName`, `permitBudget`, `permitCost` and `permitWakeAt`
  come from `dashboard_checkpoint_permit_v1`. An earlier denial does not set them.
- Retained records: `groupId`, `scheduleName`, `scheduleNamespace`, `hasChildren`, `isChild`,
  `hasCheckpoints` and `hasDependencies`.
- For `hasBatch`, the lists check only tasks in state `active`. They look for `batch_dispatched`
  among the 10 newest events for each such task. Detail uses the `batchExecutions` and events it
  already reads. A missing **Batch** icon does not rule out a batch execution.
- [Enqueue mode](#listing-enqueue-mode): `enqueueMode`, `enqueueWindowMs` and `debounceSchedule`.
  `enqueueWindowMs` gives the initial debounce or throttle window or the initial idempotency retention
  time. `debounceSchedule` is `reset` or `preserve`.

Only `dashboard_task_detail_v1` calls `dashboard_initial_enqueue_v1(uuid, timestamptz)`.
If the truncated event list lacks the initial `enqueued` event, the helper checks the 10 oldest
stored events for that task. The lists use their [page lookup](#enqueued-event-lookup) instead.

If the initial enqueue details are absent, `dashboard_task_feature_hints_v1` checks
`fast_task_runtime` and `fast_task_outcome` by task ID, not the current queue tier.
If either table contains the task, the function can recover `enqueueMode` only while the
`enqueue_idempotency` record remains. It does not infer `enqueueWindowMs`.

A sort can read the entire task history before `LIMIT 10` applies. To favor an ordered scan of
`task_event_task_time_idx`, `dashboard_initial_enqueue_v1` and `dashboard_task_live_hints_v1` must
set `enable_sort` to `off` locally. The setting must not apply to the enclosing list or detail query.

#### Human decisions in rows

`dashboard_tasks_v1` and `dashboard_tasks_cursor_v1` return a pending human decision as
`humanWait: { name, deadlineAt, quickAction }`, with no `context`. Clients poll a listing, and one
context can hold 65,536 bytes. `dashboard_human_wait_quick_action_v1` derives `quickAction`:

1. `context.dashboard.quickAction.label` is a string.
2. `context.dashboard.quickAction` has a `result` key, whatever its value.
3. The label is not empty after trimming whitespace.

Trimming removes the same characters as JavaScript's `String.prototype.trim`. Thus each label that
a row offers is a label that the SPA accepts from the full context. When all three conditions are
true, `quickAction` is `{ label }`. The label is trimmed and cut to 200 characters. Otherwise
`quickAction` is `null`.

If an operator selects the quick action in a row, the SPA reads `dashboard.taskDetail`. Its
`humanWait` keeps the full context. The SPA confirms the result from that context. If the task no
longer waits on that decision, the SPA reports this and sends nothing.

The removal of `context` from listed rows was an in-place `dashboard/v1` break under the ADR 0064
exception in [What SemVer governs](../versioning.md#two-surfaces-classify-their-own-changes).

#### Total and `hasMore`

`count` defaults to `none`.

- With `none`, the function reads `page * pageSize + 1` matching identities. It reports how many it
  read as `total`, and sets `hasMore` when it read the extra row.
- `total` is exact whenever it is at most `page * pageSize`. Otherwise it is one more than the page
  bound, and the caller knows only that more tasks exist.
- With `count: exact`, `total` counts every matching task. That count reads the whole selection,
  not only one page of it.

#### Query composition

The function is PL/pgSQL and composes its query. Thus it names the tasks that the request can
reach before the runtime and outcome joins read a row. It selects the first scope that matches:

1. A `tags` request adds a `task_scope` CTE that seeks `task_tags_gin_idx`.
2. Otherwise, a `queue`, `taskType`, or `search` request adds one that seeks
   `task_query_queue_created_idx`, `task_query_type_created_idx`, or `task_query_pkey`.
3. Otherwise, the function adds no scope, and `task_rows` reads `dashboard_task_v1` directly.

The statement names the `filtered` CTE two times: in `candidate_ids` and in the exact-count branch
of `total`. The branch stays in the statement also when the request asks for no count. Thus
PostgreSQL materializes `filtered` for each request, and the `LIMIT` of `candidate_ids` cannot reach
the filter. A request with no tag, queue, task type, or search therefore reads each task, also for its first
page. The SPA does not use this path: it reads the task list through `dashboard_tasks_cursor_v1`
(see [Cursor task listing](#cursor-task-listing)). The read time bound of each host ends a read that
takes too long (see [Read timeouts](#read-timeouts)). A script that calls `tasks` should name a
scope or use `tasksCursor`.

The function composes only fixed SQL fragments. The request stays in the bound JSON parameter, so the
planner sees each filter as a value it can seek. The filter list below the scope still applies
every predicate. A request that names both a tag and a queue therefore seeks the tag index and
filters on the queue.

The tag array reaches the scan through `dashboard_tag_filter_v1(p_tags jsonb)`. That immutable
function returns the request's `tags` as `text[]`. An inline
`ARRAY(SELECT jsonb_array_elements_text(...))` would not work. It is a subquery. The planner
evaluates it once per execution and never folds it into the scan. The scan then could not reach
`task_tags_gin_idx`.

#### Filters with several values

The queue, worker, and task type filters of `tasks`, `tasksCursor`, and `events` accept several
values. A task passes a filter when it has any of its values, and it must pass each filter.
`activity` accepts several queues and workers.

| Filter    | One value  | Several values |
| --------- | ---------- | -------------- |
| Queue     | `queue`    | `queues`       |
| Worker    | `worker`   | `workers`      |
| Task type | `taskType` | `taskTypes`    |

- Each plural key accepts at most 20 values (`dashboardFilterValuesMax`) of 1 through 200
  characters. An empty array does not filter. The backends do not trim these values.
- If a request has both keys of a filter, `dashboard_filter_values_internal_v1` combines their values.
- The answers of `tasks`, `tasksCursor`, and `events` repeat the values that they applied in
  `queues`, `workers`, and `taskTypes`.

A schema before version 148 ignores the plural keys and omits these answer fields. Thus the SPA sends
one value in the single key, which each supported schema applies. If the SPA sent several values and
the answer does not repeat them, the page shows a warning that the filter was not applied.

The address holds one `queue`, `worker`, or `type` parameter for each value. A value can thus contain
a comma. An address of an earlier release stays valid.

A bulk redrive selects at most one queue and one task type. If the task list has several of either,
the SPA disables the bulk redrive and says which filter to narrow. The SPA also disables it while the
list on the screen does not answer the filters in the address, for example while a new list loads.

#### Task search

The `search` input of `tasks` and `tasksCursor` finds tasks by queue name, task type, or task ID.
`dashboard_task_search_internal_v1(p_search text)` changes the text into the values that it selects:

- Each queue name and each task type that contains the text, without regard to case. `*` matches any
  text. `%`, `_`, and `!` match only themselves.
- The range of task IDs that start with the text. The text must be the start of a UUID in its
  standard form, with hyphens. Case has no effect, and a `*` at the end is optional. A full UUID
  selects one task.

A text from the middle or the end of a task ID does not match. Only a scan of each task could
answer it. Before schema 147, the search compared the text with each task, so a rare text could
reach the read time bound on a large history.

The function reads the names with one index seek for each distinct value, as the
[facets](#facets) do. Each search pays this cost first, also a search for a common name. The function
has no limit of 1,000 values, because a limit would hide tasks. Thus an installation with a very
large number of distinct names has slower searches. The listing then seeks only the tasks of the
matched names and the ID range. If the text selects nothing, the query contains the constant `false`
and reads no task to find the page.

For a common name, a queue filter, or a task type filter, `tasksCursor` avoids a read of each matched
task. For a worker filter, see [Query plan](#query-plan).

1. It counts the matched tasks, up to 20,001. If 2,000 or fewer match, the query seeks them.
2. Otherwise, it joins the newest 2,000 tasks in update order, after the cursor, to the names. If
   they do not fill the page and more than 20,000 tasks match, it does the same with 50,000 tasks.
3. If one of these reads fills the page, the names stay a filter on the walk in update order. That
   walk stops early. Otherwise, the query seeks the matched tasks.

The reads in step 2 apply each filter that the page applies.

If more than 2,000 tasks match, the query also counts the tasks that remain after the cursor,
without the filters. If fewer than 2,000 remain, the names stay a filter on the walk, because that
walk is short. An example is the way back to the first page.

With the priority order, the query always seeks the matched tasks.

A name that matches many tasks can still be slow in these cases, because the query then reads each
matched task before it orders them:

- The newest tasks do not fill the page. This includes the way back to the first page when 2,000 or
  more newer tasks do not pass a different filter.
- The request uses the priority order.

In the first case, the two reads of step 2 add at most about 52,000 tasks to the cost.

#### Enqueued event lookup

Both task listings constrain their page-scoped `enqueued` event lookup to the interval from
`task.created_at` through `statement_timestamp()`. Workhorse commits an enqueued event before a
dashboard read statement can observe it. The bounds prune daily partitions before the task existed
and prepared partitions after the read began. Both functions disable JIT for input-specific plans.

### Cursor task listing

`dashboard_tasks_cursor_v1(p_input jsonb)` implements the additive `tasksCursor` procedure.

#### Inputs and response

- It accepts the same filters and page sizes as `tasks`, without a page number.
- `cursor` contains `id`, `priority`, and `updatedAt` with six fractional timestamp digits.
  Callers pass returned cursors unchanged.
- `direction` is `next` by default, or `previous`.
- `count` defaults to `none`, which returns `total: null` without counting the full selection.
- With `count: exact`, `total` counts all matching tasks, independently of the cursor.
- `nextCursor` and `previousCursor` are null when no further page is known in that direction.

Concurrent state changes can move tasks between pages. Browsing does not hold a snapshot across
requests.

#### Query plan

- The query reads one extra candidate before enriching the requested page.
- Updated ordering uses `(updated_at, task_id)`. Priority ordering prefixes that tuple with
  `priority`.
- The query combines live and terminal rows with `UNION ALL` before it joins them to the task.
  It passes the page size directly to `LIMIT`. For the first page in update order, PostgreSQL
  can read both outcome indexes in order and stop after it finds one extra candidate.
- Workhorse adds no update-time index to live rows, because heartbeats must keep HOT eligibility.
- It reads the tag filter through `dashboard_tag_filter_v1` for the same reason `tasks` does.
- A queue, task type, or [`search`](#task-search) request adds a join to `dashboard_task_query_v1`,
  unless the name is common and the newest tasks already fill the page. That projection's index
  then prunes before the ordering walk reads a task.
- If the request has none of them, the query omits the join to `dashboard_task_query_v1`.

A worker filter compares the last worker of a task, which needs a history lookup for each task.
Since schema 146, the function limits these lookups:

1. In update order without an exact count, it first filters only the newest 5,000 tasks after the
   cursor. If they fill the page and give one extra candidate, it returns that page.
2. If not, it collects each task that names one of the workers, then applies the filters to those tasks only.
   `attempt_history_worker_idx` gives the full-tier attempts. The fast tier has no index on the
   worker, so this step also reads the rows of `fast_task_runtime` and `fast_task_outcome`. It reads
   these sources through the dashboard views, so this step needs no new privilege.

A queue filter or a task type filter joins its tasks in both steps, so step 1 then reads the newest
5,000 tasks of that selection. A [search](#task-search) without these filters joins its tasks only if
it matches at most 2,000 tasks. Otherwise, it stays a filter in both steps.

Priority order and `count: exact` start at step 2. The cost of step 2 increases with the number of
retained attempts of the worker and with the number of fast-tier rows. `tasks` does not use these
steps and reads each task.

#### SPA cursor navigation

The SPA uses cursor navigation.

- It keeps a legacy page-number link working. It walks `tasksCursor` from the first page. The
  walk stops at the requested page or the last available page.
- It carries the cursor in the URL. Its pager offers a first-page control that removes the cursor. The
  control keeps every filter, the sort, the page size, the chart settings, and the open drawer.
- While a page is pinned, the SPA offers a link back to the first page after the refresh control.
  The paused indicator alone names neither the cause nor the way back.
- A narrow viewport states the same fact at the pager instead, where that row has room for it.
- If the answer to a cursor request has `previousCursor: null`, the answer came from the first
  page. The SPA then replaces the URL to remove the anchor that it no longer needs.
- This check pairs each answer with the request that asked for it. During a pager click, the
  page still on screen reports the same thing about the page the operator left.

### Sidebar counts

`dashboard_task_counts_v1(p_input jsonb)` returns the complete version 1 sidebar-count JSON
document and ignores its input. The function disables JIT for itself.

If the task estimate is below 50,000, it counts every filter bucket exactly. It reads
`dashboard_task_v1` joined to `dashboard_task_runtime_v1` and `dashboard_task_outcome_v1`.

At or above 50,000, schema 137 counts live tasks exactly. It counts finished tasks separately
for `completed`, `discarded`, `canceled`, and the finished part of `retried` (attempt above 1).
Each probe reads up to 1,001 matches from each tier. The same limit on the combined rows lets
PostgreSQL stop as soon as it has enough matches. The limit applies to matches, not disk reads.

- Up to 1,000 matches, the count is exact. An empty filter shows 0, not the minimum row estimate
  that PostgreSQL gives each scan.
- With 1,001 matches, the dashboard uses `Plan Rows` from `EXPLAIN (FORMAT JSON)`, but never
  less than 1,001. It marks the count with `~` and sets `countAccuracy` for that filter to `estimate`.
- If either outcome table has pages but has no usable row density or state statistics, the
  dashboard shows a lower bound (`≥`, `lowerBound`) instead. It does the same if the table grew
  by more than 20% in pages or the reported changes since `ANALYZE` exceed 20% of its row estimate.
  These checks cannot detect every change in the distribution.

`retried` adds the exact live retries to the finished count. `all` adds all live tasks and the
three terminal states from the same snapshot. It does not add `waiting` or `retried` again.
The sum has the same qualifier as its inexact terms. The response omits `countAccuracy` when all
counts are exact. Earlier schemas omit the field even when the counts are estimates.

Both branches count `waiting` by probing `dashboard_signal_wait_v1` and `dashboard_human_wait_v1`.
They probe only for a row whose runtime state is `scheduled` with a non-null `wait_name`. Both views
already require that predicate, so a ready or delayed row costs no index probe. The waiting filter
of `dashboard_activity_v1` applies the same guard.

### Facets

`dashboard_task_facets_v1(p_input jsonb)` accepts `configuredWorkers` and the optional `facet`:
`queues`, `workers`, `taskTypes`, or `tags`. Without `facet`, it returns the complete version 1
facet JSON document. With `facet`, it reads only that list and returns an empty array for each other
list. Each filter menu of the Tasks page and of the Events page sends its own `facet` when it first
opens, so the browser waits for each list on its own. A host that serves all procedures on one
connection, as [Read timeouts](#read-timeouts) states, still runs the reads one after another. Schema version 105 and earlier ignore `facet`
and return all four lists. The page then uses only the list that it asked for.

| Facet       | Sources                                                                                                                                                                            | Bound                            |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `queues`    | sorted distinct values from `dashboard_task_query_v1` and `dashboard_queue_control_v1`                                                                                             | 1,000 values from the index scan |
| `workers`   | the configured list, `dashboard_worker_registry_v1`, `dashboard_task_runtime_v1`, `attempt_history`, each row of `fast_task_runtime` and `fast_task_outcome`, and fast-tier errors | 1,000 values from the index scan |
| `taskTypes` | `dashboard_task_query_v1`                                                                                                                                                          | 1,000 values                     |
| `tags`      | the newest 10,000 rows of `dashboard_task_v1`                                                                                                                                      | at most 1,000 distinct values    |

The queue and type lists are recursive scans. Each seeks the next distinct value through
`task_query_queue_created_idx` and `task_query_type_created_idx`. Each costs one index seek per
distinct value and stops at 1,000 values.

The worker list reads `attempt_history` through the same recursive scan over
`attempt_history_worker_idx`. That index exists on every partition, so each distinct worker costs
one seek per partition. The list also stops at 1,000 values. Thus, if a worker ran tasks and then
left the registry, the list still offers it as a filter while Workhorse retains its history.

The scan does not read `dashboard_attempt_history_v1`. That view also derives the fast-tier attempts
from `fast_task_outcome` and `fast_task_runtime`, and no index there holds the worker. Each seek
through the view thus read each fast-tier row once for each worker, and the read bound of the host
ended the call on a large fast tier. The fast tier is now read once: the worker of each
`fast_task_runtime` and `fast_task_outcome` row, and the worker of each earlier attempt that their
errors record. The list keeps each worker that the view gave. The 1,000-value bound applies to the full-tier
history only, so the list can show more workers than before. Its cost grows with the number of
fast-tier rows, not with that number times the number of workers.

The tag sample walks `task_created_retention_idx` newest first and returns at most 1,000 distinct
values. No index supports a distinct array scan. Thus the bound keeps facet latency independent of
the full task table.

#### Search a filter menu

With `search`, each list holds at most 50 values that contain the text, in name order.
`dashboard_facet_search_internal_v1` trims the text and compares it without regard to case. An empty
text matches each value. The answer then has `hasMore`, which is true when more values can match. The
wire validator limits the text to 200 code points.

Each menu of the Tasks page and of the Events page sends its text when it opens, and again 250 ms
after the last key. Thus each source must stay cheap for repeated reads:

| Facet       | Sources with `search`                                                                                                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queues`    | one index seek for each distinct queue until 51 values match or 10,000 are read, and `dashboard_queue_control_v1`                                                                                        |
| `taskTypes` | one index seek for each distinct type until 51 values match or 10,000 are read                                                                                                                           |
| `workers`   | the configured list, the registry, active tasks, the newest 10,000 fast-tier outcomes, and the first 10,000 distinct workers of `attempt_history`, with one index seek for each worker in each partition |
| `tags`      | the newest 10,000 tasks                                                                                                                                                                                  |

A fast-tier worker that left the registry and has no newer outcome is thus not in the menu. An address
with its `worker` parameter still filters by it. A request without `search` keeps the complete lists.

A schema before version 148 ignores `search`. The menu then filters the list that it got, so it still
shows only the values that contain the text.

<a id="activity"></a>

### Activity chart

`dashboard_activity_v1(p_input jsonb)` builds the activity chart:

1. It maps `period` to its trailing window and bucket width.
2. It selects tasks whose runtime or outcome changed inside the window.
3. It applies `filter`, `groupBy`, `tags`, and the queues and workers.

On schema 138, PostgreSQL plans the read with the start time of the requested period.
The chart reads the queue from the runtime or outcome row. For a full-tier outcome without a queue,
it reads the task identity. A tag filter checks the tags on the identity.

For task groups, the chart reads the type from a fast-tier outcome or the identity of a live task.
For full-tier outcomes, it joins `dashboard_task_query_v1` on the task ID for tasks created in the period.
If the task is older or the routing row is missing, the chart reads the identity by ID.
With a worker filter, the chart reads task types from identities after it selects the worker.

For a worker filter or worker groups, the chart uses the same worker as the task lists:

1. Use the current worker from the runtime row.
2. If there is no current worker, use the worker of the current permit suspension or matching timer.
3. Otherwise, use the worker of the highest attempt number in `dashboard_attempt_history_v1` for the task.
4. If none of these rows gives a worker, the chart uses `unassigned`.

For a full-tier outcome, the chart joins `attempt_history` on task ID, final attempt number and update time.
The join starts at the beginning of the period. PostgreSQL can read the two time indexes in order
or look up an individual attempt. The chart counts each outcome once, even if two rows match.
For a fast-tier outcome with a claim, the chart uses the worker on the outcome itself.

If no worker matches, the chart checks the newest retained attempt for the same task.
It checks up to the previous attempt for a live task and the final attempt for a terminal task.
This lookup can check every history partition. The attempt can predate the chart window.
Without a worker filter or worker groups, the chart skips both the durable wait and attempt lookups.

The function returns the complete version 1 activity JSON document.
`dashboard_iso_v1` renders the UTC bucket timestamps. The wire validator limits each string filter
to 200 characters before the backend calls the function.

#### Activity chart states

The SPA keys each activity result by the query that produced it: `filter`, `period`, `groupBy`,
`tags`, `queue`, and `worker`. `activityView` in `dashboard/app/src/charts/activity.tsx` decides
what the chart shows for the query its controls name:

| Newest result for this query | Newest failure for this query | Chart shows                            |
| ---------------------------- | ----------------------------- | -------------------------------------- |
| none                         | none                          | loading                                |
| none                         | present                       | an error alert with Retry, and no bars |
| present                      | none                          | the bars                               |
| present                      | present                       | the bars with a stale alert and Retry  |

A success clears the failure. The chart never draws a result for a different query under the
current controls. Series keys come from `activityChartModel`, so a group named `a.b`, `bucket`, or `other`
cannot collide with another series or with the axis key.

### Event feed

`dashboard_events_v1(p_input jsonb)` returns the complete version 1 events JSON document. The
document includes the effective range and the retention days from `dashboard_retention_policy_v1`.

#### Time range and filters

The function accepts a fixed `window`, or an inclusive `rangeStart` and exclusive `rangeEnd`.
Callers must supply both ISO-8601 range instants. `rangeEnd` must be later than `rangeStart`.

It applies the time bound, `kind`, `queue`, `taskType`, `types`, and `taskId` before merging
`dashboard_task_event_v1` with `dashboard_attempt_history_v1`. Each source reads at most
`page * pageSize + 1` rows before the merge. Before the backend calls the function, the wire
validator limits `page` to `dashboardPageMax`, 100, and each string filter to 200 characters.

The event listing also accepts `worker` and `search`. Both filters apply before source limits and
in the exact count. The limit for both strings is 200 characters.

- `worker` matches the recorded attempt worker, including lifecycle records linked to that
  attempt. An event's explicit `details.worker_id` has priority over the linked attempt worker.
- `search` does a case-insensitive literal substring match. It covers task ID, queue, type,
  event name, worker, and recorded details or error message.

The task timeline shows `continued_as_new` on the source of a continuation and
`checkpoint_fork_created` on the target of a checkpoint fork. The version 1 `types` filter
does not include these names. Use `search` with the event name instead.

#### Total and `hasMore`

`count` defaults to `none`. The merged feed then keeps `page * pageSize + 1` rows and reports how
many it kept as `total`. It sets `hasMore` when it kept the extra row, exactly as the task
listing does.

With `count: exact`, `total` counts every record matching the window and the filters. That count
applies the filter to both source tables a second time. A one-time filter on the count mode keeps
that second pass out of the plan for every other request.

The function disables JIT. Compiling its generic partitioned plan costs more than executing the
bounded reads.

#### Page limit in the SPA

`dashboardPageMax` in `typescript/dashboard-server/src/wire.ts` is the one page limit. The router's
`page` validator and the Events pager both read it. The pager offers at most that many pages. If
`total` is more than `dashboardPageMax * pageSize`, the page says how many events the pager
reaches. `parseEventsLocation` and `eventsLocationHref` read a `page` above `dashboardPageMax` as
`dashboardPageMax`. Thus a bookmarked URL cannot ask for a page that the router rejects.

On the last page, Continue with older events sets a custom range. `continueEventsRange` keeps the
current `rangeStart` and ends the range 1 millisecond after the oldest event shown, because
`rangeEnd` is exclusive. Events at that instant that the last page did not reach stay in range. The
events it did reach at that instant appear again.

When that end would not move the range back, every page shares the oldest instant. The range then
ends at that instant, and the page says that continuing skips the rest of its events. When the
oldest event shown is at `rangeStart`, the range holds nothing older, and the page offers no
Continue.

#### Event rows

Each event row keeps the native table row role, so assistive technology pairs every cell with its
column. A pointer click anywhere on the row opens the event. The Event cell holds a button whose
accessible name starts with the visible event label, such as `Task claimed event, inspect for
invoice.send`. Keyboard and screen-reader users open the event through that button.

### Event detail

`dashboard_event_detail_v1(p_input jsonb)` accepts each identity that the event feed lists:
`event:<uuid>` or `attempt:<uuid>`, with the UUID in canonical hexadecimal form. It returns the
complete version 1 event-detail JSON document, which includes attempt timing and error fields.

- A recorded event or attempt has a version 7 UUID, its `event_id` or `attempt_id`.
- A record that `dashboard_task_event_v1` or `dashboard_attempt_history_v1` derives for a fast-tier
  task has `md5(task_id || ':' || attempt || ':' || kind)::uuid` as its identity. An MD5 value can
  have any version and variant digits, so the input schema, each host, the SPA, and the SQL check
  accept any UUID in canonical form for the identity.

The input can also name `taskId`, the task of the record. The event feed returns `taskId` with each
row, and the SPA sends it when it opens a row. The SPA also keeps it in the address as `eventTask`,
beside `event`, so a reload sends it again. An address without `eventTask` opens its record with no
task. An earlier release wrote such addresses. `taskId` is optional and nullable. Thus a host or a
page of an earlier release that sends no task keeps working. The function reads an empty `taskId`
as no task, as it reads the other empty input keys. The request schema refuses an empty string.

A malformed or missing identity, or one that names no record, returns SQL `NULL`. A `taskId` that is
not empty and not a UUID in canonical form, or that names a task other than the task of the record, also returns
SQL `NULL`. Thus a request cannot read a record of another task through the `taskId` of its own.
Backends map SQL `NULL` to the version 1 `NOT_FOUND` error. An input that the request schema
refuses returns `BAD_REQUEST` before the function runs.

The cost of the read depends on `taskId`:

- With `taskId`, each branch of `dashboard_task_event_v1` and `dashboard_attempt_history_v1` reads
  only the rows of that task, through an index on `task_id`: the primary keys of `fast_task_runtime`
  and `fast_task_outcome`, `task_event_task_time_idx`, and `attempt_history_task_idx`. The function
  computes the identity of those rows only. The rows read do not grow with the number of fast-tier
  rows, with a custom plan and with a generic plan. The function runs a separate statement for each
  case, so a generic plan keeps the `task_id` index condition.
- Without `taskId`, the lookup stops at the first branch that finds the record. The recorded rows
  come first, so a recorded event or attempt that `task_event` or `attempt_history` still holds is
  found through `task_event_identity_idx` or `attempt_history_identity_idx`. For a derived identity,
  the lookup reads the rows of `fast_task_runtime` and `fast_task_outcome` and computes the identity
  of each row until one matches, because no index holds a derived identity. An identity that no row
  holds, for example one whose row retention removed, reads each fast-tier row.

`typescript/core/test/integration-dashboard-event-detail-seek.test.ts` holds the rows read with
`taskId` to the same number at two sizes of `fast_task_outcome`.

Event details use the same attempt-linked worker resolution as the event listing.

### Workers page

Workers and Settings show `workerName` beside the full `id` when the name is present. Older
responses can omit the name. Read an absent name as null. The row key, `configuredWorkers`,
filters, facets, `dashboard_activity_v1` groups, task history and pause actions use exact IDs. A configured
ID that matches only a name stays a separate unnamed placeholder. Do not infer past names
from the registry. The filter includes registry IDs and up to 1,000 distinct IDs from attempts.

`dashboard_workers_v1(p_input jsonb)` accepts `configuredWorkers` and `canManageWorkers`. It
returns the complete version 1 worker-page JSON document.

- The worker fleet combines configured identities with `dashboard_worker_registry_v1`.
- Active-task counts come from `dashboard_task_runtime_v1`.
- Attempt counts, failure counts, average execution time, and last-seen times cover the previous
  hour of `dashboard_attempt_history_v1`.

The function reads `clock_timestamp()` once into `v_since` and filters `occurred_at` and
`finished_at` with that variable. A volatile `clock_timestamp()` in the predicate would stop the
planner from pruning history partitions or using the `occurred_at` key. Every poll would then read
all retained attempt history. With `v_since`, a poll reads the partitions that can hold the past
hour.

### Schedules page

`dashboard_cron_v1(p_input jsonb)` accepts `maintenanceLoops` and returns the complete version 1
cron-page JSON document.

#### Application schedules

The function returns at most 50 schedule definitions ordered by `namespace` and `schedule_name`.
`scheduleCount` counts every definition. If it is more than the number of rows returned, the
Schedules page says `Showing 50 of <scheduleCount> schedules`.

Each definition includes `evaluatorCount`. It counts registrations that meet both conditions:

- `schedule_namespaces` contains the definition namespace;
- `last_heartbeat_at` is no older than 30 seconds.

Application rows return `configuredEnabled`, `paused`, `pausedBy`, `pausedReason`, `pausedAt`, and
effective `active`.

Each definition reads its occurrences from `dashboard_schedule_occurrence_v1` after the function
limits the list to 50 definitions. A busy schedule keeps up to one occurrence for each second of
occurrence retention, so the function bounds the read for each definition:

| Key                     | Value                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------- |
| `occurrenceCount`       | The retained occurrences, from 0 through 1,000. The function reads at most 1,001 occurrences.           |
| `occurrenceCountCapped` | `true` when more than 1,000 occurrences are retained. `occurrenceCount` is then 1,000.                  |
| `lastFiredAt`           | The `fired_at` of the newest occurrence by `occurrence_at`, or null. The function reads one occurrence. |

The planner estimates one schedule as `1 / n_distinct(schedule_name)` of `schedule_occurrence`. With
few schedules, some scans then look cheap: a sequential scan, a bitmap scan, or a scan of
`schedule_occurrence_retention_idx` in time order. Each of them reads the rows of every schedule.
Thus the function keeps each read on an index that holds `namespace` and `schedule_name`:

1. `dashboard_cron_v1` sets `enable_seqscan` and `enable_bitmapscan` to `off`.
2. The count has no sort order, so the planner builds no full scan of the retention index.
3. The last-fire read writes the `schedule_name` equality as a closed range and orders by
   `schedule_name` and `occurrence_at`. Only `schedule_occurrence_pkey` gives that order without a
   sort. The range follows the `namespace` equality, so it also bounds the scan for a schedule with
   no occurrence.

The worker registry count still needs a sequential scan. On PostgreSQL 15 through 17, its disabled
cost would start JIT compilation on each poll. Thus `dashboard_cron_v1` also sets `jit` to `off`.

The newest occurrence usually carries the latest `fired_at`. Two cases fire an older occurrence
later, and that fire does not change `lastFiredAt`:

- An evaluator fires the occurrences of a pass in wall-clock order. Across a daylight-saving gap,
  that order can go back in UTC. The fixture `half-hour-gap-keeps-wall-clock-order` in
  `protocol/v1/cron-occurrences.json` gives `15:30Z`, `15:50Z`, and then `15:40Z`.
- A direct `fire_schedule_v1` call can fire any second.

An exact maximum of `fired_at` needs an index on that column, which each fire must also write.

Before schema version 88, the function counted every retained occurrence and returned the maximum
`fired_at` of all of them, and it returned no `occurrenceCountCapped` key. Migration 0089 bounds the
read (SM-1866).

Since schema version 86, each definition also returns the last skip of a `skip` schedule from
`dashboard_schedule_definition_v1`:

| Key                  | Column                 | Value                                                               |
| -------------------- | ---------------------- | ------------------------------------------------------------------- |
| `lastSkippedAt`      | `last_skipped_at`      | The `now` of the evaluation pass that skipped occurrences, or null. |
| `lastSkippedCount`   | `last_skipped_count`   | The number of skipped occurrences, from 1 through 10,000, or null.  |
| `lastSkippedThrough` | `last_skipped_through` | The newest skipped occurrence, or null.                             |

The three keys are null until the first skip. A later skip replaces them. A database below schema
version 86 returns none of the keys.

Since schema version 94, each definition also returns its last failure in a schedule pass from
`dashboard_schedule_definition_v1`:

| Key                | Column               | Value                                                                 |
| ------------------ | -------------------- | --------------------------------------------------------------------- |
| `lastErrorAt`      | `last_error_at`      | The `now` of the last pass that failed for the schedule, or null.     |
| `lastErrorCode`    | `last_error_code`    | The SQLSTATE of that failure, or null.                                |
| `lastErrorMessage` | `last_error_message` | The error message of that failure, at most 1,000 characters, or null. |

The three keys are null until the first failure. A later pass that moves the position of the
schedule sets them to null
([Data model: Error record](data-model.md#error-record)). A database below schema version 94
returns none of the keys.

On the Schedules page:

- Each application schedule's occurrence count links to `/tasks?queue=<queue>&type=<task type>` in
  a new browser tab. The task listing has no schedule filter. Thus the link filters by the
  schedule's destination queue and by its task type. If `occurrenceCountCapped` is `true`, the
  count shows as `1,000+`. The rule is in `scheduleOccurrenceCount` in
  `dashboard/app/src/pages/schedules.tsx`.
- Compact rows show the queue, evaluator count, and Pause or Resume action.
- A deployment-disabled definition shows `Config off`.
- If `lastSkippedAt` and `lastSkippedCount` are set, the Last run cell can show a yellow
  `Skipped <count> · <relative time>` badge. The badge shows only while `lastSkippedAt` is less
  than 24 hours older than the browser clock. A count of 10,000 shows as `10,000+`. The badge
  tooltip and accessible name give the exact skip time, the count, and the exact newest skipped
  occurrence. A schedule without a skip shows no badge. Nothing clears the skip keys when later
  occurrences fire. Thus a skip that is 24 hours old or older also shows no badge. The rule is in
  `scheduleSkipSummary` in `dashboard/app/src/pages/schedules.tsx`.
- If `lastErrorAt` is set, the Last run cell shows a red `Failed · <relative time>` badge. The
  badge has no time window, because the next pass that moves the position clears the keys. The
  badge tooltip and accessible name give the exact failure time, `lastErrorCode`, and
  `lastErrorMessage`. React escapes the error message as text. A schedule with null error keys shows no
  badge, and so does a database below schema version 94. The rule is in `scheduleErrorSummary` in
  `dashboard/app/src/pages/schedules.tsx`.
- Focusable tooltips carry the task type, priority, worker wording, pause durability, and full
  maintenance status.

#### Maintenance routines

The maintenance policy comes from `dashboard_maintenance_policy_v1`. The function derives `due`
and `incomplete` for `tick`, `history_partitions`, `history_retention`, and `terminal_storage`
from these inputs:

- `dashboard_maintenance_state_v1`;
- the supplied tick cadence;
- the policy;
- the current database time.

While `terminal_cleanup_backlog_since` is set, `terminal_storage` is due after
`terminal_cleanup_follow_up_delay_ms_v1()` or `terminal_cleanup_interval_ms`, whichever is shorter.
`prune_terminal_storage_v1` uses the same delay to gate its follow-up pass.

The Schedules page uses the tick state's completion time as the built-in tick row's last run.

Each routine includes `recordedRunCount` for its retained total and its five newest recorded
`maintenance_run` rows. The Schedules page shows:

- the retained total, with a label that says so;
- which five-row display subset it shows;
- the tick sampling policy;
- the run outcome, duration, affected-row total, phase timings, and phase errors.

### Queues page

`dashboard_queues_v1(p_input jsonb)` returns the version 1 queue-page JSON document without the
four capability flags. The host adds the flags, as this section states below. The function calls
`queue_health_v1()` once per invocation.

- If the task estimate is at least 50,000, it applies the [sidebar rule](#sidebar-counts) to
  `succeeded`, `failed`, and `canceled` separately for each queue. Both tiers count, even after a
  tier change. The number of probes grows with the number of queues. An estimated sidebar count
  can differ from the sum of the queue counts.
- Below the threshold, it runs one exact grouped terminal-count query.

`terminalCountsApproximate` is true if any terminal count for that queue is not exact. When
`countAccuracy` is present, the page marks only the states it lists. Otherwise the page applies
the flag to all three states for compatibility with older hosts.

Since schema version 37, each queue row carries `tier`, `recordAttempts`, and `recordClaims` from
`queue_control`. A queue without a control row reports `full`, `false`, and `false`. An older
schema omits the three keys, and the Queues page shows a dash in its Tier column.

Two mutations change these values. Both are optional `DashboardQueueController` methods and
optional procedures in `DashboardClient`. If a client has no such method, the Queues page shows
the action disabled with the reason. It also disables the actions when the schema omits `tier`.

The `queues` response has four capability flags: `canPause`, `canPurge`, `canSetTier`, and
`canSetHistory`. Each flag tells if the host can do `setQueuePaused`, `purgeQueue`,
`setQueueTier`, or `setQueueHistory`. The SQL function does not set them. The host adds them to
the document that `dashboard_queues_v1` returns.

| Host                                  | A flag is true when                                                                 |
| ------------------------------------- | ----------------------------------------------------------------------------------- |
| TypeScript                            | The operator mode is writable and `queueController` has the method of that mutation |
| Go, Python, Rust, Ruby, JVM, and .NET | The host is not read-only, because each of these hosts has all four mutations       |

If a flag is false, the Queues page disables the control of that action before the operator uses
it. A tooltip on the pause switch and on the Clear button gives the reason. The tier menu gives
the reason under each action. A note under the table names each action that the host does not
provide. The conformance fixtures `reads/queues` and `read-only-forbidden/queues-read-only` fix the
flags for a writable and a read-only deployment.

- `setQueueTier` takes `queue`, `tier` (`fast` or `full`), and `audit`. The shared controller calls
  `Admin.setQueueTier` with the server-assigned actor and the audit reason. `set_queue_tier_v1`
  writes them to `queue_control.updated_by` and `queue_control.reason`. The answer is
  `{ status, tier }`. `status` is `set`, or the guard that refused the switch: `live_tasks`,
  `concurrency_policy`, or `rate_limit_policy`. A refused switch answers a null `tier` and changes
  nothing. Each host maps the `P1007` refusal of its own `Admin` to the status, from the `feature`
  in the error detail, and has no guard of its own.
- `setQueueHistory` takes `queue`, optional `recordAttempts` and `recordClaims`, and `audit`. It calls
  `Admin.setQueueHistory`. An absent setting keeps its value. The answer holds both settings after
  the change. `set_queue_history_v1` records no attribution, so only a host runner that writes its
  own audit row, such as the demo, keeps the `audit` of this call.

### Task groups page

The Task groups page shows the [task groups](task-groups.md) of the database. It has a list of
groups and a detail view for each group. Three `dashboard/v1` procedures serve it, and
`dashboard/v1/conformance.json` covers each of them.

| Procedure         | Kind     | Input                                                        | Response                                   |
| ----------------- | -------- | ------------------------------------------------------------ | ------------------------------------------ |
| `taskGroups`      | Read     | `state`, `search`, `page`, `pageSize`                        | `DashboardTaskGroupsPage`                  |
| `taskGroupDetail` | Read     | `id`, `after`, `pageSize`                                    | `DashboardTaskGroupDetail`, or `NOT_FOUND` |
| `cancelTaskGroup` | Mutation | `id`, and an `audit` with `actor`, `reason`, and `requestId` | `DashboardTaskGroup`, or `NOT_FOUND`       |

The input limits are:

| Field       | Values                                                                 | Default |
| ----------- | ---------------------------------------------------------------------- | ------- |
| `state`     | `all`, `open`, `sealed`, or `finished`                                 | `all`   |
| `search`    | At most 200 characters as sent, before the trim; blank means no search | none    |
| `page`      | 1 through `dashboardPageMax`, 100                                      | 1       |
| `pageSize`  | 25, 50, or 100 (`dashboardTaskGroupPageSizes`)                         | 50      |
| `id`        | A UUID                                                                 |         |
| `after`     | 0 through 100,000, or null; null and 0 start at position 1             | null    |
| `reason`    | 1 through 2,000 characters; the TypeScript host trims it first         |         |
| `requestId` | 1 through 512 UTF-8 bytes                                              |         |

`typescript/dashboard-server/src/server/task-group-statements.ts` holds the SQL of the three
procedures. `typescript/dashboard-server/spec/generate-bindings.ts` copies it into the Go, Python,
Rust, Ruby, Java, and C# bindings. Thus the seven backends send the same SQL for the list and the
detail.
The cancel uses a different path in TypeScript, as [Cancel](#cancel) describes. The statements call
only functions and name no task group table. Thus the task group tables are not a governed dashboard
read ([Task groups: Reads](task-groups.md#reads)).

#### Task group document

`DashboardTaskGroup` is the snapshot of `get_task_group_v2`. Each procedure returns it in the same
form:

- `name`, the label that the caller gave when it created the group, or null. It is not unique.
- `id`, `state` (`open`, `sealed`, or `finished`), and `result` (`succeeded`, `failed`, or null
  until the group finishes).
- `counts`, with `total`, `succeeded`, `failed`, `canceled`, and `pending`.
- `createdAt`, `sealedAt`, `finishedAt`, and `canceledAt`, as UTC times with three fractional
  digits. A time that did not occur is null.
- `canceledBy` and `cancelReason`. The three cancel fields are all set or all null. A canceled
  group finishes through its member outcomes, so `state` and `canceledAt` are independent.
- `callbacks`, one `{ kind, taskId }` for each callback that the creator requested, in the order
  `onFinish`, `onSuccess`, `onFailure`. `taskId` is null until the finished group enqueues the
  callback.
- In the detail and the cancel answer, a callback that the finished group failed to enqueue also
  has `failure`: `{ code, message, failedAt }`. `code` is the SQLSTATE, `message` is the
  PostgreSQL error message, and `failedAt` is the time of the newest `callback_failed` event for that
  kind. A callback that the result does not select has no `failure`. The group list has no
  `failure`, because `dashboard_task_groups_v1` builds its callbacks from `kind` and `taskId`
  only.

#### List

`taskGroups` calls `dashboard_task_groups_v1` and returns `state`, `search`, `page`, `pageSize`,
`hasMore`, and `groups`, newest first. The function reads one group more than the page, so
`hasMore` costs no count of all groups. The function accepts pages up to 1,000, but the procedure
input stops at page 100.

The procedure trims `search`, and it sends no search when the trimmed text is empty. `search` in the
answer is null when the page has no search. The search keeps each group whose name or ID contains
the text, without regard to case. `*` matches any text, and `%`, `_`, and `!` match only themselves,
as in the task list search. The search applies together with `state`
([Task groups: Reads](task-groups.md#reads)).

#### Detail

`taskGroupDetail` is one statement over `get_task_group_v2`, `list_task_group_members_v1`, and
`list_newest_task_group_events_v1`. It returns these fields:

| Field             | Value                                                                             |
| ----------------- | --------------------------------------------------------------------------------- |
| `group`           | The task group document                                                           |
| `members`         | At most `pageSize` member tasks after the position `after`, in position order     |
| `nextAfter`       | The position of the last member on the page when a later member exists, else null |
| `events`          | The newest events first, at most `dashboardTaskGroupEventLimit`, 100              |
| `eventsTruncated` | True when the group has older events that `events` does not carry                 |
| `canCancel`       | True when this dashboard can cancel the group, as [Cancel](#cancel) describes     |

The statement reads one member more than `pageSize` and 101 events, so `nextAfter` and
`eventsTruncated` cost no count. Each member has `position`, `taskId`, `queue`, `taskType`,
`state`, `outcome`, `addedAt`, and `countedAt`:

- `queue` and `taskType` are null when a purge or retention deleted the task row. `state` is then
  null too.
- `outcome` is the outcome that the group counted. It is null while the member is pending.

Each event has `id`, `type`, `details`, and `occurredAt`. If the group does not exist, the procedure
returns `NOT_FOUND`.

#### Cancel

`cancelTaskGroup` is a mutation. It seals the group and cancels each member task that is not
terminal, through `cancel_task_group_v2`
([Task groups: Cancel](task-groups.md#cancel)). The canceled members count as not succeeded. The
group then finishes as usual, and its result selects the callbacks. If every member task already
succeeded, or the group has no member tasks, the result is `succeeded`. A finished group does not
change, and the procedure returns its snapshot.

The backends differ in how they cancel and in when they allow it:

| Backend                               | Cancel path                                                                                                                 | `canCancel` is true when                                                                     | `FORBIDDEN` when                    |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ----------------------------------- |
| TypeScript                            | `DashboardTaskController.cancelTaskGroup`. `createDashboardOperatorControllers` implements it with `Admin.cancelTaskGroup`. | The operator mode is `writable` and the host gives `DashboardTaskController.cancelTaskGroup` | The host gives no cancel controller |
| Go, Python, Rust, Ruby, JVM, and .NET | The shared cancel statement, which calls `cancel_task_group_v2`                                                             | The host is not read-only                                                                    | The host is read-only               |

Every backend also returns `FORBIDDEN` for a mutation when its operator mode is read-only. The
authenticated actor replaces the browser `audit.actor`, as
[Mutations and attribution](#mutations-and-attribution) describes. `cancel_task_group_v2` requires
an actor of 1 through 200 characters. If the group does not exist, the
procedure returns `NOT_FOUND`.

#### Page

The sidebar entry Task groups opens the route `/groups`. The address bar holds the view, so a reload
or a copied link shows the same page:

- The list uses the query parameters `state`, `q`, `page`, and `pageSize`. `q` holds the search. A
  `q` of more than 200 characters, counted before the trim, gives no search. The dashboard and each
  backend count Unicode code points. After the count, the browser, the TypeScript router, and the
  CLI remove space, tab, line feed, carriage return, form feed, and vertical tab from the ends.
  `dashboard_task_groups_v1` removes the same characters, so a backend that sends the search as it
  came gets the same match. No part removes another space character, such as a no-break space.
- The detail uses `group`, the group ID, `after`, the member position, and `pageSize`.
- A default value stays out of the URL. A value out of range falls back to its default.

The list has a search box, a state filter (All, Open, Sealed, and Finished), and a table with the
columns Group, Name, State, Progress, Failed, Canceled, Created, and Finished. The search box shows "Search
by name or ID. Use * as a wildcard." It changes the address 300 ms after the last key, as the task
search does, and it moves the list to page 1. The Group column shows the last eight characters of
the group ID, and its link carries the full ID as its title. A group ID is a UUIDv7, so its first
characters are a time that groups created together share. The Name column shows the name in at most two lines, at
180 to 320 pixels wide, and its link carries the full name as its title. It shows a dash when the
group has no name. The progress bar draws the succeeded,
failed, and canceled member tasks of the counts. Previous page and Next page move between pages.
On page 100 with more groups, the page says that it is the last page that the list reads.

The title of the detail is "Task group" when the group has no name. A named group shows "Task
group" in small text, and under it the name as the title, in at most three lines. The title carries
the full name. The full group ID shows under the title. The detail shows these parts:

1. The state, the progress bar, the five counts, and the four times. A canceled group also shows
   who canceled it and why. An open group shows that it cannot finish until the application seals
   it.
2. Callbacks: a link to each callback task, or the reason that the callback has no task yet. If
   the callback has `failure`, the row shows the time of the last failed enqueue in red text.
   Under that text, it shows `code` and `message` as text.
   React escapes the error message, as it escapes each other stored error on the page.
3. Member tasks: the columns #, Task, Type, Queue, State, Counted outcome, and Added, with pages
   of `pageSize` members.
4. Events: the newest group events first. If `eventsTruncated` is true, the page says that it does
   not show the older events.

If the group is not finished and `canCancel` is true, the detail has a Cancel group button. The
button opens a confirmation that requires a reason. If `canCancel` is false, the detail says that
this dashboard cannot cancel task groups.

### Timestamp rendering

`dashboard_iso_v1(p_value timestamptz)` renders procedure timestamps in UTC with millisecond
precision and a `Z` suffix. Every backend returns a procedure document as PostgreSQL wrote it. Task
payloads, results, checkpoints, progress, and event details keep their stored text, including
strings that look like timestamps.

### Browser preferences

The SPA keeps display preferences in the browser's `localStorage`. These preferences change only
the display, so the dashboard must work when the browser does not let it read or write storage.
For example, a browser policy can block site data for the dashboard origin.

| Key                            | Preference                                 | Default           |
| ------------------------------ | ------------------------------------------ | ----------------- |
| `workhorse-theme-scheme`       | Color theme, `light`, `dark`, or `system`  | `system`          |
| `workhorse-timezone`           | Display time zone, or `system`             | Browser time zone |
| `workhorse-auto-refresh`       | Automatic refresh interval                 | `15s`             |
| `workhorse-system-window`      | Time window on the System page             | `1h`              |
| `workhorse-activity-period`    | Activity chart period                      | `1h`              |
| `workhorse-activity-group`     | Activity chart grouping                    | `task`            |
| `workhorse-task-chart-visible` | Activity chart visibility on the task page | Visible           |
| `workhorse-task-drawer-width`  | Task drawer width in pixels                | `780`             |

`dashboard/app/src/browser-storage.ts` is the only SPA module that calls `localStorage`. Its
`readStoredValue` returns `null` when a read throws, so the caller uses the default. If a write
throws, `storeValue` keeps the value in a module map for the current page session. A later
`readStoredValue` for that key returns the map value before it reads `localStorage`, so an old
stored value cannot replace the change. A successful write removes the key from the map.

An `oxlint` `no-restricted-globals` rule rejects `localStorage`, `window.localStorage`, and
`globalThis.localStorage` in other SPA source modules. The inline theme script in
`dashboard/app/browser/index.html` runs before the SPA modules load. It catches a failed read and
uses the system color scheme.

The color theme control in the header offers Light, Dark, and System.

- If no value is stored, or the stored value is unknown, the preference is `system`.
  `readStoredThemePreference` in `dashboard/app/src/theme.tsx` makes this decision.
- The SPA stores `workhorse-theme-scheme` only when the user selects an option. Opening the
  dashboard does not store a value.
- While the preference is `system`, the dashboard follows `prefers-color-scheme`.
  `followSystemScheme` listens for each change of the browser setting.
- The inline theme script reads `system` the same as a missing value.

The display time zone setting on the Settings page offers System, then UTC, then every IANA zone
that `Intl.supportedValuesOf("timeZone")` returns. The user can search the list.

- If the browser has no `Intl.supportedValuesOf`, or the call fails or returns no zone, the list has
  13 zones: UTC and 12 common zones. `supportedTimeZones` in
  `dashboard/app/src/pages/settings/index.tsx` makes this decision.
- If the browser does not recognize the stored `workhorse-timezone` value, the dashboard uses the
  browser time zone. `readStoredTimeZone` in `dashboard/app/src/preferences.tsx` makes this decision.
- If the selected zone is not in the list, `displayTimeZoneOptions` adds it as the last choice.
- The Maintenance timezone setting uses the same zone list without System.

### Client request IDs

The SPA creates a random UUID for each mutation `audit.requestId` and each `idempotencyKey`. It
also creates one for a notification ID when the caller gives no ID. `randomUuid` in
`dashboard/app/src/random-uuid.ts` makes these UUIDs. A browser gives `crypto.randomUUID()` only in
a secure context. If the browser gives `crypto.randomUUID()`, `randomUuid` calls it. If not,
`randomUuid` builds a version 4 UUID from `crypto.getRandomValues()`, which every context gives.
This fallback does not make plain HTTP a supported deployment.

### Page loads, task reloads, and focus

The SPA reads each page again on manual refresh, on auto refresh, and after an operator action.
These rules keep the data on screen readable and keep keyboard focus in a known place.

A page load that fails has two outcomes. `failedLoadState` in `dashboard/app/src/render-identity.ts`
selects one:

| Data on screen                                   | Load state | Page area                                       |
| ------------------------------------------------ | ---------- | ----------------------------------------------- |
| Answers the same request: route, listing, window | `stale`    | The page, with a `Refresh failed` warning above |
| None, or data for a different request            | `error`    | The full error screen with a `Try again` button |

- The `stale` state keeps the ISO time of the last load that succeeded for that request. The
  warning shows that time with `formatClock`, and states that the data can be out of date.
- The warning is inside a `role="status"` region that stays mounted. A repeated failure with the
  same error text keeps the same state object, so the warning does not announce again on each poll.
- A manual refresh of the same request keeps the `stale` state until a load succeeds.
  `startedLoadState` makes this decision. The refresh control shows its spinner meanwhile. A load
  for another request, such as another page, starts from the `loading` state.
- The header status badge shows `Refresh failed` for `stale` and `Disconnected` for `error`.
- The next successful load returns the state to `ready` and removes the warning.

The task drawer reloads its task after an action such as Retry, Run now, or a delivered signal.

- `taskDetailKeepsShownDetail` in `dashboard/app/src/task-drawer.ts` keeps the shown detail while
  the same task reloads. The drawer keeps its scroll position, its field text, and focus.
- A load for a different task empties the drawer first, so the old detail never shows under the
  new task. `createLatestRequestGuard` still lets only the newest detail request write.
- If a reload of the shown task fails, the drawer keeps the detail and shows the error above it.
- If a reload removes the control that had focus, and focus fell to the document body, focus moves
  to the task heading `task-overview-heading`. `taskDetailFocusLost` makes this decision. The
  heading has `tabIndex={-1}`, so it takes focus from a script only.
- When the drawer closes, focus returns to the control that opened it. If a refresh replaced that
  row, focus goes to the row's new open control. If the row is gone, focus goes to the page
  heading.

Navigation between routes changes the document and the focus.

- The document title is `<page> · Workhorse`, for example `Queues · Workhorse`. `documentTitle` in
  `dashboard/app/src/shell/controller.tsx` builds it. On unmount the shell restores the host's
  title.
- After a route change, including Back and Forward, `usePageHeadingFocus` in
  `dashboard/app/src/page-focus.ts` moves focus to the first `h1` in the page area. It waits until
  `pageContentRoute` names the new route, so the heading of the previous page does not take focus.
  If the heading arrives after the data loads, it waits for it. If focus moved into the page or a
  detail drawer first, it does nothing.
- Polling, filters, the pager, and the task drawer do not change the route, so they do not move
  focus.
- The Tasks and Events pages have no visible page heading. The shell gives them a visually hidden
  `h1`. The full error screen also has an `h1`.
- The first focusable element is a `Skip to main content` link. It moves focus to the page area
  `#dashboard-main`, and it shows only while it has focus.

### Auto refresh and its pauses

Auto refresh reads the open page again at a fixed interval. It pauses while a refresh could replace
data that the operator reads or edits. `dashboard/app/src/refresh-policy.ts` and
`dashboard/app/src/refresh-blockers.tsx` own these rules.

#### Interval

The operator selects the interval in the menu beside the `Refresh` button. The SPA stores the
choice in the `workhorse-auto-refresh` browser preference. The default is `15s`.

| Value | Menu label          | Interval   |
| ----- | ------------------- | ---------- |
| `off` | Manual refresh only | none       |
| `5s`  | Every 5s            | 5 seconds  |
| `15s` | Every 15s           | 15 seconds |
| `30s` | Every 30s           | 30 seconds |
| `1m`  | Every minute        | 60 seconds |
| `5m`  | Every 5 minutes     | 5 minutes  |

Each tick reads the open page and the navigation counts. On the Tasks page it also reloads the
activity chart. `createDashboardPollingClock` schedules the ticks.

#### Pause conditions

Auto refresh pauses while one or more of these conditions is true:

| Condition                                                                                                                                                 | Source                                            | Priority |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- | -------- |
| The window is not active: the document is hidden, or the document does not have focus. A visible window without focus also pauses.                        | `dashboardWindowIsActive`, `inactiveWindow`       | 30       |
| A task action menu is open. It can be in the task listing or in the task drawer.                                                                          | `Menu` with `blocksRefresh`, `taskContextMenu`    | 20       |
| The **Indicators** popover is open.                                                                                                                       | `taskFeatures`                                    | 20       |
| A queue tier menu is open on the Queues page.                                                                                                             | `Menu` with `blocksRefresh`, `taskContextMenu`    | 20       |
| A confirmation dialog for one of these actions is open: cancel a task, cancel a task group, or pause or resume a schedule. Other dialogs do not pause.    | `useConfirmationActivity`, `taskContextMenu`      | 20       |
| The task drawer is open.                                                                                                                                  | `taskDrawerOpened`, `taskDrawer`                  | 10       |
| The Settings page has unsaved maintenance changes: time zone or history retention time.                                                                   | `dirtySettings`                                   | 10       |
| The task listing is pinned to a cursor or to a page after the first.                                                                                      | `taskListingPinned`, `pinnedTaskPage`             | 5        |
| An `input`, a `textarea`, a `select`, or a `contenteditable` element in the dashboard has focus. A `hidden`, `checkbox`, or `radio` input does not pause. | `dashboardInputTypeBlocksRefresh`, `focusedInput` | 0        |

- `subscribeDashboardWindowActivity` checks the window again on `focus`, `blur`, and
  `visibilitychange`. After `visibilitychange` it checks once more after a zero-delay timer.
- The interval button shows `paused`. Its `title` and `aria-label` give the description of the
  condition with the highest priority, for example `Auto refresh paused while task details are open`.
- The pause keeps the time that is left in the current interval. The progress bar under the control
  stops at the same point.
- A background read of the page data or the navigation counts that returns while a condition is
  true is discarded. `discardBackgroundRefresh` makes this decision. The activity chart on the Tasks
  page has its own request, and it does not check the conditions. If a chart request starts before
  a pause, its response can change the chart during the pause.

#### Resume countdown

When the last condition ends, auto refresh does not continue at once.
`createDashboardRefreshResumePolicy` starts a countdown of 3 seconds.

1. The `Refresh` button shows `Refresh (3)`, then `Refresh (2)`, then `Refresh (1)`.
2. The interval button stays `paused`. Its description is `Auto refresh resumes in N seconds`.
3. If a condition starts again during the countdown, the countdown stops. The next end of all
   conditions starts a new countdown.
4. When the countdown ends, the polling clock continues with the time that was left in the
   interval.

If the interval is `off`, no countdown starts.

#### Manual refresh

The `Refresh` button works in every state, also while auto refresh pauses or counts down.

- It reads the open page as a foreground load. A pause condition does not discard its response.
- It starts the interval again from its full length. A route change and an interval change also
  start it again.
- It does not end a pause condition. If a condition is still true, auto refresh stays paused.

### Status labels and explanations

Status labels repeat on each row of a list, and a list can show 100 rows. These rules keep the
labels readable without a screen reader announcement for each row.

- A status label is static text. `StatusBadge`, `StatusLabel`, and the task wait, blocked, and
  cancellation badges have no `role="status"` and no `aria-live`.
- `StatusText` in `dashboard/app/src/status-badge.tsx` hides the visible text from assistive
  technology and gives the full label as visually hidden text. A badge is a generic element, so
  an `aria-label` on it gives no accessible name.
- A label with details, such as an error message, is focusable. Its tooltip opens on hover, focus,
  and touch.
- A refresh does not announce changed rows. The dashboard keeps a live region only where one
  element reports one change: the header connection badge, the `Refresh failed` warning, and
  the copy result in the task drawer.

The queue, budget, and System queue tables show short values, such as `8 / 8`, with a longer
explanation.

- `ExplainedValue` in `dashboard/app/src/components/explained-value.tsx` puts the explanation
  after the value as visually hidden text, so a screen reader reads it with the cell.
- The value is focusable, and its tooltip opens on hover, focus, and touch. A tap on the value
  does not select its row.
- No paragraph has an `aria-label`, because a paragraph has no accessible name.

The task and event drawers have one heading each.

- Mantine renders the drawer title as the `h2` that names the dialog. The title is plain text.
- `ResizableTaskDrawer` composes the drawer parts. The resize separator is in the header, next to
  the title and outside it. It keeps `aria-valuemin`, `aria-valuemax`, `aria-valuenow`, and
  `aria-valuetext`.

Status text has a contrast ratio of at least 4.5:1 in the light and the dark theme.

- `statusTextColors` in `dashboard/app/src/status-colors.ts` holds the warning and danger text
  colors for each theme. The theme gives them as `--workhorse-color-warning-text` and
  `--workhorse-color-danger-text`.
- Retry counts, blocked counts, throttled counts, error rates, and overdue deadlines use these
  colors.
- Text in a tooltip keeps the tooltip text color. The tooltip background is inverted, so a page
  text color has low contrast on it. The failure detail in a status tooltip follows this rule.
- A light badge in the light theme sets its text to 25% lightness with the badge hue. Mantine's
  shade 9 text gives yellow, orange, green, and teal badges less than 4.5:1.
- `dashboard/app/src/accessibility-semantics-ui.test.tsx` computes each ratio from the Mantine
  theme values. It checks the body, striped row, and hovered row backgrounds of a table.

### Human waits

`dashboard_human_waits_v1(p_input jsonb)` accepts `canComplete` and `canSignal`.

- It returns the first 50 human waits in `(created_at, task_id, token_name)` order.
- It returns the first 50 signal waits in `(created_at, task_id, signal_name)` order.
- It projects the `externalWaits` diagnostics from the `health` document into the wire document.

A caller that already read a `health` document for this request supplies it as `health`. Without
it, the function calls `queue_health_v1()` itself. Every backend supplies it. Each backend caches one
document for three seconds:

| Backend    | Reader                             |
| ---------- | ---------------------------------- |
| TypeScript | `createDashboardQueueHealthReader` |
| Go         | `backend.queueHealth`              |
| Python     | `DashboardBackend._queue_health`   |
| Rust       | `Backend::queue_health`            |
| Ruby       | `Backend#queue_health`             |
| JVM        | `Backend.queueHealth`              |
| .NET       | `Backend.QueueHealthAsync`         |

`dashboard_task_detail_v1` takes the same input from the same cache.

#### Signal delivery

Each of the seven hosts sends an operator signal through `send_signal_v2`.
The TypeScript host calls `Queue.sendSignal`, and the .NET
host calls `Queue.SendSignalAsync`. The Go, Python, Rust, Ruby, and JVM hosts call the function
directly.

| Task state when the signal arrives                                | `status`      | Event                 |
| ----------------------------------------------------------------- | ------------- | --------------------- |
| Waits for the signal name                                         | `delivered`   | one `signal_received` |
| Live, with no wait row of that name                               | `not_waiting` | one `signal_rejected` |
| Terminal, with no wait row of that name                           | `stale`       | none                  |
| Has a wait row with no delivery, and the wait ended               | `stale`       | one `signal_rejected` |
| Has a delivery with the same key but a different payload or actor | `conflict`    | one `signal_rejected` |

For a conflict, `signalTask` answers 200 with `status: "conflict"` and the original payload,
delivery time and actor. The TypeScript and .NET queues still throw their signal conflict exceptions.
The hosts read the original delivery from the exception without another SQL call.
The `mutations/signal-task-conflicting-payload` exchange checks this answer.

The `mutations/signal-task` conformance exchange holds the first row for each host. The
`signal-answers-and-callback-failure` scenario holds the second and third rows, and
`signal-answer-events` counts their `signal_rejected` events. For `stale`, the task
drawer says that the task or its wait has ended and that Workhorse did not deliver the signal. The
rule is in `signalDeliveryNotice` in `dashboard/app/src/components/signal-task.tsx`.

Schema version 97 introduced `send_signal_v2`. The dashboard reads already need schema version
112, because the task group statements call `get_task_group_v2` and `cancel_task_group_v2`. Thus
the floor of the dashboard reads is 112. `scripts/sql-schema-floor.test.ts` holds both facts.

### Task detail

`dashboard_task_detail_v1(p_input jsonb)` accepts `id`, `canSignal`, and `health`. It returns SQL
`NULL` when `id` does not exist.

During a [permit suspension](lifecycle.md#permit-suspension), only task detail adds
`current.runtime.checkpointPermit` with `name`, `budget`, `cost`, `denialCount` and `wakeAt`.
Lists keep `runAt` and `waitName`. Since schema 128, they also include the permit fields in
[task indicators](#task-indicators). The marker disables **Run now**. It is not a timer.
`wait`, `signalWait` and `humanWait` are null. The task counts as `scheduled`, not as sleeping,
an overdue timer or an external `waiting` task. Statistics export still counts a marked
suspension as `waiting`.

`dashboard_tasks_v1` and `dashboard_tasks_cursor_v1` use the suspending worker for display and
the worker filter before they consult attempt history. The task has no active owner.
Task detail matches the suspension event to the claim event by fence token. Neither the worker nor the fence is in `checkpointPermit`.
If either event has expired, task detail can omit the worker filter. It does not use an earlier worker instead.

#### Sections

The drawer and task page show **Input**, **Reported progress**, **Saved checkpoints** and **Outcome** in order.
**Input** includes the accepted enqueue mode. For a simple object, the dashboard shows fields and keeps the JSON for copying.
An empty progress, checkpoint or outcome row expands to explain what is missing.

One SQL statement builds each response section from its own named CTE. The sections cover:

- identity and lineage;
- policy, waits, and progress;
- current state and batch executions;
- attempts, checkpoints, and events.

The function also returns `tags`, `humanWait`, and `canCompleteHumanWait`. The host supplies
`canCompleteHumanWait` from its operator mode and completion capability. The shared SPA uses these
fields for the same action menu shown in task listings.

Since schema version 90, the function also returns `group`, the [task group](task-groups.md) of a
member task. A task is a member of one group at most. `group` comes from `task_group_member` and
`task_group`:

| Key        | Column                       | Value                                         |
| ---------- | ---------------------------- | --------------------------------------------- |
| `id`       | `task_group.id`              | The group ID                                  |
| `position` | `task_group_member.position` | The position of the member, 1 through 100,000 |
| `state`    | `task_group.state`           | `open`, `sealed`, or `finished`               |

`group` is null for a task that is not a member, also for a callback task of a group. A database
below schema version 90 returns no `group` key.

The concurrency utilization of a live task comes from the supplied `health` document. When the
caller supplied none, it comes from `queue_health_v1()`.

TypeScript replaces the returned `durability: null` with `DashboardDurabilityProjector`. Python,
Go, Rust, Ruby, the JVM, and .NET leave it null.

#### Copy task details

The **Copy task details** button writes the task detail response as JSON to the clipboard.
For an omitted payload or result, the application calls `taskValue`. For each omitted checkpoint
value, it calls `checkpointValue`. It clears the omission flags in the copy, not in the displayed data.
If a read fails, the application does not copy a partial document. If the clipboard is unavailable,
the application reports a failure. Check the notification before you paste.

The action does not request earlier history or more lineage records. If a truncation flag is set
on the detail, child, dependency or redrive data, the notification warns about the limit.
The JSON can contain application data. Check the contents before you share it.

#### Task history

The task drawer and the task page show the same timeline. Each event shows its clock time.
The timeline shows durations between events only when the records establish them. Expand the
details to inspect technical data such as the fence token.

The latest visible attempt opens by default. Earlier attempts start collapsed. Each summary
includes the failure reason if Workhorse recorded one. For a complete history with a first-attempt
success, the timeline omits the attempt heading. When records can be missing, **Shown** counts
only the attempts and claims in the visible events. For a scheduled retry, **Time until promotion**
measures the gap between the retry event and the promotion, not the configured retry delay.

**Waiting for permit** measures the time from `checkpoint_permit_scheduled` to the matching
`checkpoint_permit_elapsed` event. The events must have the same attempt, fence token, checkpoint
name, budget, cost and denial count. The timeline shows the interval before **Promoted** or,
if that event is missing, before **Permit check due**. If either permit event is missing,
the timeline omits the interval. It does not use the planned wake time or the next claim time.
The worker must still check the budget. The interval does not mean that Workhorse granted a permit.

#### Claim budget

Schema version 124 adds `claimBudget` to `dashboard_task_detail_v1` only when the task names a
budget. `name` comes from `dashboard_task_v1.budget_name`. `cost` comes from `budget_cost` and
defaults to 1. A [checkpoint permit](data-model.md#checkpoint-permits) does not set these fields.

Only a `ready` task has `claimBudget.current`. The `current_budget` CTE reads the named budget at
one `clock_timestamp()` value. It does not reserve tokens or capacity.

- `defined` is false if no `budget` row exists. The name then adds no limit.
- `rateLimit`, `rateIntervalMs` and `burst` describe the rate. `availableTokens` counts whole
  tokens after refill, up to the burst. Without a rate, all four fields are null.
- `cooldownUntil` gives the future `budget_bucket.refilled_at` when the bucket holds zero tokens.
  Otherwise it is null. If the balance is below `cost` and `cost` fits the burst, `tokensReadyAt`
  estimates when the full cost fits. The calculation includes any cooldown and rounds the refill
  delay up to whole milliseconds. Otherwise the estimate is null. Earlier tasks can consume the
  tokens. Unlike `tokensReadyAt`, `nextEligibleAt` in budget status and health refers to one token
  ([ADR 0138](../decisions/0138-explain-named-budget-waits-at-claim.md)). Neither predicts a claim.
- `maxActive` gives the concurrency limit. With a limit, the read checks at most 101 active rows
  for this budget in `task_id` order. `atCapacity` is true if the unexpired lease count reaches the
  limit. Below the limit, it is false for fewer than 101 rows and null for 101 rows. Without a
  limit, both fields are null.

`dashboard_budget_at_capacity_v1(text, integer, timestamptz)` reads the sample in one scan of
`task_runtime_active_budget_expiry_idx` on `(budget_name, task_id)`. It checks expiry after the
limit. The helper sets `enable_sort` to `off` for this sample. A sort could read all matches before
the limit applies. PostgreSQL can still use bitmap scans for both directions of dependency and child lineage.
The helper uses the privileges of the caller. The [dashboard roles](operations.md#database-roles)
already have access to `task_runtime` and the default `EXECUTE` privilege on functions.

For a task that names a budget, `claim_policy_batch_v2` adds `details.claim_budget` to the
`claimed` event. It records `name`, `cost`, `rate_limit`, `rate_interval_ms` and `burst` at claim
time. If [debounce](data-model.md#definition-replacement-under-debounce) replaced the pending task
definition, the claim uses the final definition. **Task history** uses the event, not the current
policy. It does not reconstruct older events or assign a cause to gaps between claims.

- `ready_wait_ms` measures the time from the last entry into `ready` (`task_runtime.ready_at`) to
  lease acquisition, not the lifetime of the task. It includes all causes of delay during that
  interval. Workhorse rounds down to whole milliseconds and limits
  the value to the range 0 through 9,007,199,254,740,991.
- `rate_wait_ms` measures only the overlap with the last interval when the bucket could not cover
  the cost at claim time. The timeline shows this duration as a lower bound on the token shortage.
  The overlap starts at the later of `ready_at` and `budget_bucket.refilled_at`.
  It ends when refill covers that cost, no later than lease acquisition. If Workhorse cannot
  establish a positive overlap in whole milliseconds, it records null. It does not count refused
  claims or reconstruct earlier refills.
- The timeline shows `executionMs` only for success, failure or a scheduled retry with a matching
  final claim. It checks the attempt and fence token. If a failure or retry has no fence token,
  the worker and close time must match the attempt record. PostgreSQL can write the claim event
  after lease acquisition, so its time must be between acquisition and close, inclusive.
  A release or suspension ends the match.
  The time until cancellation, timeout or lease recovery does not establish how long a handler ran.

The claim requires `budget.updated_at <= budget_bucket.refilled_at` to report the overlap. Even a
change to `maxActive` alone updates `budget.updated_at`. The latest bucket write must also precede
the claim statement (`budget_bucket.refilled_at < statement_timestamp()`). If another transaction
updates the bucket while the claim waits for a lock, the event can omit a real shortage.

#### Current state and result

`current` carries the terminal result once, under `current.outcome.result`. A result exists only
after a task finishes. A second copy beside it doubled the cost to open a large result, and it gave
no new fact. `current.error` stays, because a live runtime carries one. A reader needs the latest
error without choosing between two branches.

#### Section bounds and truncation

Lineage sections read one row past their bound:

- Dependency and redrive lineage read 101 rows and return 100.
- Child lineage reads 102 rows and returns 101.

The extra row sets each section's `truncated` flag without a separate count.

Attempts, checkpoints, and waits each keep their newest `dashboard_task_detail_limit_v1()` rows.
Events keep their newest `dashboard_task_event_limit_v1()` rows. Each is read newest first and
returned oldest first. Each section reads one row beyond its bound, and the `truncated` object
reports which of the four were cut.

A checkpoint always reports `valueBytes`. It carries `value` only when the stored value is at most
`dashboard_inline_value_bytes_v1()` bytes. Otherwise it sets `valueOmitted`.
`dashboard_checkpoint_value_v1(p_input jsonb)` accepts `id` and `name`. It returns that one
checkpoint with its value, whatever its size.

The three bounds are 200 rows, 1,000 rows, and 65,536 bytes.

#### Follow a task in the execution tree

The task drawer and the task page show the execution tree when the task has child or parent links.
The selected task is the root. A parent link goes up one level. Each child link opens that task.

1. Check the child name, type, outcome and join status. The label **not finished** does not identify a live state.
2. Select the arrow beside a child to read its status and its children. Each level shows one open branch.
   For a signal or a human decision, check the name and deadline. A timer or a permit suspension
   shows its wake time. A permit suspension identifies the checkpoint, not a timer.
3. Check the load time. Select **Reload** for a new reading. If the read fails, select **Retry**.
4. At a limit, open a task link to start a tree at that task.

A child can succeed before its parent is canceled. The label **not joined** means the parent did not join
the child at the time of the read. The child link shows the terminal state of the parent when
the tree has it. From the child, open the parent link to check the state of the parent.

The shared application uses `dashboard.taskDetail({ id })` on all seven hosts. It does not use
the optional durability projection. The tree keeps only task IDs, names, types, states, join and
dependency evidence, suspension times, truncation flags and load times. It does not display error
objects. Open the failed task to inspect its error under the access rules of the host.

The tree omits `claimBudget` and events. For a `ready` child, open the task link to check its
[claim budget](#claim-budget).
The tree does not treat a budget limit as a dependency gate.

- The root needs no extra read. Each expansion reads at most one task. Only one read can run in a
  tree at a time. The limit is 12 reads, including retries and reloads.
- Reopening a loaded branch uses its last reading. A refresh of the same root does not read the
  branches again. Selecting another task starts a separate tree.
- Level 0 is the root. Level 6 shows links instead of expansion controls. A repeated ID on the path
  stops expansion. Each level lists at most 100 direct children.
  A parent link does not count as a child. The page controls cannot retrieve omitted records.
- For 1 to 5 children, each row shows the name and type. For 6 to 20 children, each page shows
  up to 10 compact rows. Expand a compact row to see the type.
- For more than 20 children, each page shows up to 5 compact rows. Search matches the name, type
  or ID without regard to case. The outcome filters count search matches in the available list.
  **No outcome** means the child link has no recorded outcome. The join count covers the full list
  before filtering. Search, filters and page changes do not read more tasks.
- For a blocked task, the application checks unreleased `dependencyLineage` records where the task
  is the dependent. A prerequisite in its outgoing `childLineage` identifies a child join.
  The task overview excludes these child links from the list of explicit prerequisites.
  Other prerequisites identify a dependency gate. The tree links the first three such prerequisites.

  If either list is incomplete or no pending record exists, the tree does not infer the cause
  from `blockedReason` alone. See [ADR 0030](../decisions/0030-distinguish-suspensions-gates-and-child-joins.md).
  For example, the parent link and 100 child links fit in the child list. The corresponding
  dependency links exceed the limit of 100, so the reason for the block remains uncertain.

This view combines existing [task lookup and timeline reads](../parity.md#product-operator-capability).
In the CLI, use `workhorse admin task <task-id> --json`. Check `state`, `parentTaskId`,
`childTaskIds`, `prerequisiteTaskIds` and `blockedReason`. Repeat the command for a child ID.

The CLI does not draw a tree or show the join and release fields of each link.
Run `workhorse admin timeline <task-id> --json` with the parent ID to check the retained events.
For a single child, look for `child_created` and `child_joined`. For a child set, look for
`children_created` and `children_joined`. Each set event lists the child names.

The CLI task snapshot has no permit field. For a permit suspension, check the task timeline
for `checkpoint_permit_scheduled` and `checkpoint_permit_elapsed`. The command
`workhorse admin waits <task-id>` lists timers, not permit suspensions. For a pending signal or
human decision, find the ID in `workhorse admin external-waits --json`.

#### Planner hint and JIT

The final select cross joins every section with the task row. The `task` CTE therefore carries a
`LIMIT 1` planner hint. The identity is a primary key, so the hint changes no result.

Before schema version 42, the planner estimated nine task rows and multiplied that estimate through
the joins. The plan then cost about 1.2 billion, and PostgreSQL compiled it with JIT on every call.
Compiling took two to five seconds on a loaded host. Executing took about one millisecond.

The function also disables JIT for itself, because its attempt, checkpoint, and event reads still
grow their estimates with history.

### System page

After the backend validates the input, `dashboard_system_v1(p_input jsonb)` accepts `window` as
`15m`, `1h`, or `24h`. It returns the complete version 1 system-page JSON document. The function
calls `queue_health_v1()` once per invocation.

PostgreSQL owns these projections:

- the rolling statistics;
- queue and priority backlog;
- retry buckets and failing types;
- retention, storage, and partition;
- admission-policy and health.

The due-but-unpromoted count uses a 10-second grace period.

#### Page layout

The SPA places the window selector in the Activity over time section. Its `Full + fast tiers`
label states which queue tiers the aggregation covers. That section shows these measures for
the selected window:

- `SystemWindowKpis` shows `kpis.drain`, `kpis.errorRate`, `kpis.queueWait`, and
  `kpis.lease.recovered`.
- `QueueActivity` shows each queue's `enqueuedPerMinute` and `completedPerMinute`.
- The `outcomes` chart and `failingTypes` table use the same window.

Health checks stay above that section, with a `Now` label.

Current operations contains `SystemKpiList`, `QueuePressure`, shared budgets, upcoming retries,
background maintenance, and storage. Those measures do not use the selected window.
Rejected external-wait deliveries keep their fixed trailing-day scope. A change to `window` reloads
the page document. Thus current measures can also change when the snapshot refreshes.

### Settings page

`dashboard_settings_v1(p_input jsonb)` accepts the process-owned `writable` and
`settingsController` flags. It sets `editable` only when both flags are true. It returns the
complete version 1 settings-page JSON document.

- It calls `queue_health_v1()` once.
- It reads `get_maintenance_policy_v1()` and `get_retention_policy_v1()`.
- It sums the trailing statistics hour.
- It includes registry rows whose heartbeat is within the greater of 30 seconds or three registry
  intervals.
- Policy values include application defaults, operator provenance, and `updatedAt`.
- `maintenance.lastChanges` and `retention.lastChanges` hold the last audited operator change of
  each setting that has one. The provenance entries keep their released shape.

The last section of the page, Statistics export, opens a dialog that calls `statsExport` once with
hour grain and a window of 1, 7, or 14 days. It disables a window longer than the hour-row
retention, `min(statistics_retention_days, 90)` days. The browser writes `export.json` with
`serializeExport`, one CSV file for each table, and `README.md` into a stored zip, and saves it
through a `blob:` URL and an `<a download>` link. The alias map is a separate download. See
[Statistics export](#statistics-export).

#### Audit of each settings change

An operator change of the retention or the maintenance policy keeps its actor, reason, and request
ID, so the Settings page can show who owns the current value and why. The audit is kept for each
setting, because each policy table holds one row and settings change at different times.

**Example.** An operator overrides `taskEventRetentionDays` and gives the reason "shrink history".
The Settings page then shows "Overridden by" that operator, the time, and the reason, beside the
operator value. A later revert of that setting shows "Reverted by" the operator who reverted it.

The four mutations `overrideMaintenancePolicy`, `revertMaintenancePolicy`,
`overrideRetentionPolicy`, and `revertRetentionPolicy` take a `definition` or `settings` and an
`audit`. Each embedded host calls `override_maintenance_policy_v2`, `revert_maintenance_policy_v2`,
`override_retention_policy_v2`, or `revert_retention_policy_v2`. The actor is the authenticated actor
of the request, as for queue control (see [Mutations and attribution](#mutations-and-attribution)).
The reason and the request ID come from the `audit` of the request. Each mutation is one statement
on the executor of the host. It opens no transaction, so it cannot commit or roll back work of the
caller. The TypeScript host passes the audit to the `DashboardSettingsController` of the
application, which owns the write. The controller gives that audit as the `audit` option of
`Queue.overrideMaintenancePolicy`, `revertMaintenancePolicy`, `overrideRetentionPolicy`, or
`revertRetentionPolicy`. With the option, the method calls the `_v2` function. Without it, the
method calls the `_v1` function, which removes the entry of each setting that it changes. The
controller of the demo calls the four `Queue` methods with the option in its operator transaction. The `settings-audit` scenario of `dashboard/v1/conformance.json`
fixes `lastChanges` after an override and after a revert for each backend.

<details>
<summary>Reference: the operator audit of a policy setting</summary>

`retention_policy.operator_audit` and `maintenance_policy.operator_audit` are nullable `jsonb`
columns. Each maps a column name to the entry of the last operator change of that setting.
`policy_audit_entry_internal_v1` checks the audit and builds the entry with the rules of
`set_queue_paused_v1`:

| Key                | Value                                                                    |
| ------------------ | ------------------------------------------------------------------------ |
| `action`           | `override` or `revert`                                                   |
| `actor`            | 1 to 200 characters                                                      |
| `reason`           | 1 to 2000 characters                                                     |
| `requestIdPreview` | a masked preview; the raw request ID is never stored                     |
| `requestIdDigest`  | the first 12 hex digits of the SHA-256 of the request ID                 |
| `requestIdLength`  | the length of the request ID, which has 1 to 512 UTF-8 bytes             |
| `changedAt`        | the `updated_at` of the row after the change, in UTC, to the microsecond |

The `_v2` function checks the audit before it changes a value. It then calls its `_v1` function,
which takes the row lock and changes the values, and it writes the entries under that lock.

Each statement that writes a policy value keeps each entry true for the value that it describes:

| Statement                                                  | Effect on the entries                                                                                                        |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `override_*_policy_v2`, `revert_*_policy_v2`               | writes the entry of each setting that it changes                                                                             |
| `override_*_policy_v1`, `revert_*_policy_v1`               | removes the entry of each setting that it changes                                                                            |
| `sync_*_policy_v1` with `p_force`                          | removes every entry                                                                                                          |
| `sync_*_policy_v1` without `p_force`                       | removes the entry of each setting whose effective value it changes; it changes no operator value, so an override entry stays |
| the seed `INSERT ... ON CONFLICT DO NOTHING` of the schema | writes no entry                                                                                                              |

An entry stays until the next change of its setting replaces it: an audited override or revert
writes a new entry, and a v1 change, a forced sync, or a sync that changes its effective value
removes it. Thus the entry of a revert stays
after the revert, so the Settings page can show who removed an override and why.

`dashboard_settings_v1` shows an entry as `lastChanges.<setting>` of its policy only when its action
matches the source of the setting: `override` for an operator value, `revert` for an application
value. Otherwise the setting has no key in `lastChanges`. `changedAt` is shown to the millisecond.
`lastChanges` is a sibling of `provenance`, not a key inside each provenance entry, because a new
key there changes a type of the generated Go binding in a way that the Go API check reports as a
break.

The column is ordinary table data. An entry names no OID, backend ID, or transaction ID, so a
restore onto another server keeps it true.

More detail: [Schema lifecycle](../schema-lifecycle.md#when-a-function-body-change-keeps-its-suffix)

</details>

### Read-surface benchmark

`pnpm benchmark:dashboard-read-surface` compares the pre-WH-388 and current `tasks` and `queues`
request shapes. Each comparison reports the statements per call and p50, p95, and p99 latency
across at least 20 repetitions. The recorded PostgreSQL 18.4 run is
`docs/benchmarks/results/2026-08-24-dashboard-read-surface.json`.

### Redrive lineage

`redrive_lineage_v1(p_task_id uuid, p_limit integer)` accepts `p_limit` from 1 through 1,001. It
traverses and returns at most that many edges. Deterministic breadth-first order makes every
smaller response a prefix of a larger response. It returns:

- identity columns `source_task_id` and `target_task_id`;
- audit columns `requested_by`, `reason`, and `requested_at`;
- request evidence columns `request_id_preview`, `request_id_digest`, and `request_id_length`;
- state columns `source_state` and `target_initial_state`.

### Other versioned core surfaces

`stat_buckets_v1`, `redact_top_level_keys_v1`, and the maintenance functions remain the other
versioned core surfaces that the dashboard server uses. If a core migration preserves these view
and function contracts, it can change private tables without a dashboard release.

### Task event vocabulary

`DashboardTaskEventType`, the router's `eventTypeValues`, and the wire package's
`dashboardTaskEventTypes` enumerate every lifecycle event that `schema.sql` writes. That includes
coalescing, dependency, child, signal, human-wait, progress, and cancellation events.

- The Events feed exposes that vocabulary as filter values.
- The task drawer renders every returned event.
- When a newer SQL producer returns an unknown type, the drawer uses a humanized type name with a
  neutral color.

#### Enqueue mode section

`TaskEnqueueSection` renders one accepted mode: Idempotency, Debounce, or Throttle. Debounce and
throttle acceptance events also contain shared idempotency metadata. The drawer does not render a
second Idempotency section for them.

`coalescingEvidenceFor` reads `scope`, `key_digest`, `key_length`, `window_ms`, `schedule`, and
`expires_at` from `details.debounce` or `details.throttle`. It reads them on `enqueued`,
`debounced`, and `throttled` events.

- Debounce uses the latest accepted settings.
- If that event is still available, throttle preserves its initial acceptance window.
- The section counts `debounced` or `throttled` events. For debounce tasks, it also counts
  `debounce_rejected` events.
- Rejected proposals stay visible in Task history. They never establish the task's accepted mode.
- The initial request digest comes from safe idempotency metadata. Neither section reads
  `key_preview` or a raw key.

#### Listing enqueue mode

The listing's optional `enqueueMode` is `idempotency`, `debounce`, `throttle`, or null.
`dashboard_tasks_v1` and `dashboard_tasks_cursor_v1` use the same mode as the task indicators.
On the full tier, a `CASE` expression in `dashboard_task_feature_hints_v1` reads the mode from
the initial `enqueued` event. On the fast tier, the derived event can show idempotency for a
throttle request. The same expression checks `enqueue_idempotency.coalescing_mode` while the
record remains.

The UI labels each accepted mode explicitly. For older hosts that supply only `keyed`, it shows
Keyed. The enqueue menu groups Idempotency, Debounce, and Throttle under Enqueue behavior.

### Packages

#### Dashboard contract package

`@stablemates/workhorse-dashboard-contract` exports `DashboardCommandOptions`, `RunningDashboard`,
and `DashboardStandaloneModule<Database>`. The package contains declarations only. It imports
neither `@stablemates/workhorse` nor `@stablemates/workhorse-dashboard`. Both packages depend on
this contract, so neither copies the standalone API from the other.

#### Shared application

`dashboard/app` owns these parts:

- the shared React application, its styles, and its assets;
- the Vite development harness;
- the compiled static bundle in `dashboard/app/dist/app`.

Its private workspace package is `@stablemates/workhorse-dashboard-app`.

The dashboard application keeps its build-time dependency on
`@stablemates/workhorse-dashboard-server`. Vite uses `renderDashboardHtml` for the development
transform, and the browser imports shared wire types. The compiled static archive contains no
Node.js module, so the dependency does not cross the language-neutral delivery boundary.

#### Compatibility package

`typescript/dashboard` is the thin `@stablemates/workhorse-dashboard` compatibility package. Its
build copies three things:

- the compiled library from `dashboard/app/dist/library`, including the activity chart styles and
  a private copy of the statistics export code from the same core build. Those modules export the
  React API and re-export the backend entry points under their existing public names.
- `dashboard/app/browser/index.html` to `development/browser/index.html`.
- the non-test files from `dashboard/app/src` to `development/src`.

The library and the development files use the same private `#stats-export` import. The export
format follows the dashboard release, even if the installed core has no `./stats-export` entry.

If `createDashboardDevServer()` runs from the copied `dist/dev.js`, `developmentRoot()` selects that
`development` directory. It supplies the HTML template and the `/src` Vite alias. The programmatic
Vite server sets esbuild's `jsx` mode to `automatic`. TSX modules then import the React JSX runtime
without loading the private application's Vite configuration. Only the workspace uses the
`workhorse-source` condition. A published package loads the compiled backend modules.

#### Server package

`typescript/dashboard-server` owns the TypeScript backend. Its package is
`@stablemates/workhorse-dashboard-server`. It implements:

- the wire types and RPC client;
- the read model and operator controllers;
- the request host, Node middleware, and standalone server.

The full build copies `dashboard/app/dist/app` to `typescript/dashboard-server/dist/app`.
`dashboardAssetsDirectory()` serves that copied artifact. No React application source lives in the
backend package.

### Public subpaths

Each public name reaches a consumer from exactly one subpath:

| Subpath    | Owns                                                                                    |
| ---------- | --------------------------------------------------------------------------------------- |
| `./wire`   | the wire vocabulary, including `dashboardTaskEventTypes` and `dashboardAttemptOutcomes` |
| `./server` | `DashboardWorkspaceLink`, which `.` and `./client` no longer re-export                  |
| `./client` | `createDashboardClient` and `DashboardAuthenticationRoutes`                             |

`sql`, `DashboardSql`, and `CompleteDashboardOptions` are internal and reach no subpath:

- The bare `sql` collides with the `drizzle` and `kysely` template tags in a consumer namespace.
- `CompleteDashboardOptions` only proves a local option array covers its union.

A consumer builds no fragment, because `dashboardDatabase(database)` returns the
`DashboardDatabase` that `createDashboardHost` accepts.

The dashboard application's `.` subpath drops `TaskActivityGroup` and `TaskActivityPeriod`. They
repeated `DashboardActivityGroupBy` and `DashboardActivityPeriod` member for member.

### Controller types

A host implements the five controllers, so `./server` exports every type their methods name.

`DashboardTaskController` returns these results:

- `DashboardRunNowResult`;
- `DashboardSignalTaskResult`;
- `DashboardCompleteHumanWaitResult`;
- `DashboardCancelTaskResult`.

Python and Go already generate the first three. `cancelTask` receives
`DashboardCancellationAuditContext`. Its `reason` is nullable, because an operator can cancel
without stating one.

Each result field resolves from a subpath too:

- `DashboardRunNowStatus` from `./wire`;
- `CancelStatus`, `SignalDeliveryStatus`, `HumanWaitCompletionStatus`, and `Json` from
  `@stablemates/workhorse`.

#### Redrive controllers

| Method                      | Returns (from `./server`) | Receives                                                                                                         |
| --------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `redriveTask`               | `DashboardRedriveResult`  |                                                                                                                  |
| `redriveDeadLetters`        | `DashboardRedriveBatch`   | a `DashboardRedriveFilter` of `queue`, `taskType`, and `tags`; a `limit`; and a `DashboardRedriveCursor` or null |
| `previewRedriveDeadLetters` | `DashboardRedriveBatch`   | the same input as `redriveDeadLetters`                                                                           |

`previewRedriveDeadLetters` sets `dryRun` to true. It uses the same authorization and origin checks
as execution. A separate procedure prevents an earlier host from ignoring a dry run flag and
creating tasks. A custom controller without this procedure cannot execute a preview as a redrive.
The TypeScript `run` hook gets `kind: "redriveDeadLetters"` for both calls. Check `action.dryRun`
before you reserve capacity for new tasks or record an execution in an audit log.

From schema version 118, a task type of more than 256 UTF-8 bytes for a new copy causes HTTP 400
`BAD_REQUEST` for all three procedures. The error text is `Cannot redrive task <id>: its task type exceeds 256 UTF-8 bytes.`
The host uses only the source UUID from the typed error. It never sends the type or database diagnostics.
With `@stablemates/workhorse` 1.0.x through 1.3.x, the TypeScript host gets no typed error and
returns HTTP 500 instead.

If a new copy costs more than the current budget burst, preview and execution raise a database
error. The host returns the generic HTTP 500 `INTERNAL_SERVER_ERROR`, not the HTTP 400 response
that identifies the source of a task type error.

`DashboardRedriveStatus` and `DashboardRedriveCursor` resolve from `./wire`. The status is
`RedriveStatus` itself, not a hand-copied union.

The `redriveDeadLetters` procedure accepts a `limit` from 1 through `dashboardRedriveBatchMax`,
1,000, which is `MAX_REDRIVE_BATCH_SIZE`. It defaults the limit to
`dashboardRedriveBatchDefault`, 100. Its `cursor` is the `nextCursor` a previous page returned.
`redrive_v1` leaves the source failed. Thus a repeat without a cursor would select the same page
again.

The controllers apply `options.requestedBy` to both methods. Thus a host with a configured trusted actor
owns the `task_redrive` attribution, not the browser.

### Internal read model

Nothing `typescript/dashboard-server/src/server/read-model.ts` declares reaches a subpath. That
covers:

- its thirteen `readDashboard*` functions;
- `createDashboardQueueHealthReader`;
- the `DashboardTasksQuery` and `DashboardEventsQuery` argument types.

The read model is the implementation of `dashboardRouter`, not a second entry point. The read-only
mode, the `canManageWorkers` decision, and the error-stack redaction are in the router.

A host reads through the procedure it already mounts. `readDashboardEvents`,
`readDashboardEventDetail`, `readDashboardWorkers`, and `DashboardEventsQuery` therefore leave
`./server`, which had exposed three of those readers for no stated reason. This repository's own
suites import the module by relative path, as they already do for `readDashboardTaskDetail`.

#### Error-stack redaction

A failed attempt stores the worker error with its stack. A stack can show container paths, package
versions, and source lines, so a host can withhold it from people who read the dashboard. Each host
has an option for this, and each option is off by default:

| Host       | Option                                  |
| ---------- | --------------------------------------- |
| TypeScript | `redactErrorStacks`                     |
| Python     | `redact_error_stacks`                   |
| Go         | `HandlerOptions.RedactErrorStacks`      |
| Rust       | `DashboardOptions::redact_error_stacks` |
| Ruby       | `redact_error_stacks:`                  |
| JVM        | `Dashboard.Builder.redactErrorStacks`   |
| .NET       | `DashboardOptions.RedactErrorStacks`    |

PostgreSQL does the redaction. `dashboard_task_detail_v1`, `dashboard_events_v1`, and
`dashboard_event_detail_v1` read the `redactErrorStacks` input key. If it is true, they remove `stack`
from each error envelope of their document through `dashboard_error_without_stack_v1` and
`dashboard_details_without_stack_v1`:

- task detail: `current.runtime.error`, `current.outcome.error`, `current.error`, each
  `childLineage.records[].error`, each `batchExecutions[].members[].error`, each `attempts[].error`,
  and `details.error` of each `events[]` entry;
- the event feed: `details.error` of each event;
- event detail: `error`, and `details.error`.

Each other key stays as stored. A stored error keeps `stack` at its top level only. The event search
of `dashboard_events_v1` then matches the details without the stack, so a search cannot find the text
of a withheld stack. An input without the key gets the same document as before.

The key is a setting of the host, not of the request. Each host drops each input key that the
request schema does not declare (see [Undeclared input keys](#undeclared-input-keys)). Then it sets
`redactErrorStacks` from its own option. A request that sends `redactErrorStacks: false` therefore
cannot turn the redaction off, and a request that sends `true` cannot turn it on. The
`error-stacks` scenario of `dashboard/v1/conformance.json` proves both for each backend. Its
`redact-error-stacks` exchanges run against the writable deployment with the option on.

The TypeScript host sends the key only when its option is on. It also removes the stacks from the
returned document itself, as it did before the procedures took the key. Three readers take a
`redactErrorStacks` argument and default it to false:

- `readDashboardTaskDetail`, called directly, returns persisted worker stacks that the mounted
  dashboard never shows.
- `readDashboardEventDetail` needs the argument because `dashboard_event_detail_v1` projects the
  whole `attempt_history.error` for an attempt record. The Events drawer renders it.
- `readDashboardEvents` needs it because a lifecycle event copies the worker error into
  `details.error`.

Two kinds of lifecycle event carry that copy:

- a `failed` or `retry_scheduled` row in `task_event`;
- a fast-tier terminal event that `dashboard_task_event_v1` synthesizes.

With the flag set, task detail, the event feed, and event detail drop `stack` from that
`details.error`. They keep every other details key. All three procedures pass
`DashboardRpcContext.redactErrorStacks`. A host that withholds a stack from task detail therefore
withholds it from every event record that carries a copy.

`startDashboardServer` sets `redactErrorStacks` when the listener is remotely reachable:

- a TCP listener that is not loopback; or
- any listener whose `publicOrigin` names a non-loopback host.

`DashboardCommandOptions.revealErrorStacks`, which the CLI maps from `--reveal-error-stacks`,
disables that default. A loopback or Unix-socket listener without a remote public origin keeps
stacks.

### Read timeouts

A dashboard read can be expensive, for example an `events` read with a wide range, a `search`
string, and `count: "exact"`. Each host bounds each read in time, so that a slow read cannot hold a
connection without limit. The host runs the read in its own read-only transaction after
`set_config('statement_timeout', timeoutMs, true)`. PostgreSQL arms the statement timer when a
statement starts, so the bound is set before the read and not inside it. The setting ends with the
transaction, so the connection keeps no session state.

If PostgreSQL cancels a read with SQLSTATE `57014`, the procedure answers the `TIMEOUT` RPC error
with status 408 and the text `This read exceeded its time bound`. The
`read-timeout/events-slow-read` conformance exchange fixes this answer for each backend. Its
scenario installs a slow `dashboard_events_v1` under a 5,000 ms `statementTimeoutMs` that the
harness sets, and the `read-timeout-cleanup` scenario restores the function.

The bound defaults to 15,000 ms in each host. A mutation runs with no read bound. A client limit
of the driver still applies to each statement. For example, the `CommandTimeout` of an Npgsql data
source stops a .NET read before PostgreSQL does when it is shorter, and the procedure answers 500,
not `TIMEOUT`. Keep such a client limit above the read bound.

| Host       | Option                                | The host owns the transaction of a read on                                                                                            |
| ---------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript | `statementTimeoutMs`                  | a connection that it borrows from a queryable with `connect()` or from an attached pool                                               |
| Python     | `statement_timeout_ms`                | a connection from the caller, a factory, or a `psycopg_pool.ConnectionPool`, when psycopg reports it idle                             |
| Go         | `HandlerOptions.StatementTimeout`     | a `pgxpool.Pool` or an `sql.DB`; a `pgx.Conn` or `pgxpool.Conn` that pgx reports idle; an `sql.Conn` that the pgx driver reports idle |
| Rust       | `DashboardOptions::statement_timeout` | a connection that it takes from a `deadpool_postgres::Pool`                                                                           |
| Ruby       | `statement_timeout_ms:`               | a connection that libpq reports idle when the read starts                                                                             |
| JVM        | `Dashboard.Builder.statementTimeout`  | a pgjdbc connection in autocommit that pgjdbc reports idle                                                                            |
| .NET       | `DashboardOptions.StatementTimeout`   | a connection that it opens from `DataSource`                                                                                          |

A read has the bound only when the host owns its transaction. A read through each other source runs
directly with no bound, and the host sends no `BEGIN` and no `COMMIT` there. Examples are a caller
transaction, a connection inside one, a TypeScript queryable with no pool, a Rust client, a Go
`sql.Conn` of a driver other than pgx, a caller type that wraps or embeds a connection, a JVM
connection that pgjdbc does not wrap, and a connection whose state the driver does not report.

The bound applies only when the host owns the transaction. A host reads with no bound where it
cannot open a transaction of its own. A raw `BEGIN` inside a caller transaction starts no new
transaction: PostgreSQL only warns. A `COMMIT` would then commit the caller's work, and a local
setting would stay in the caller's transaction. So a read
through a caller transaction runs inside it with no bound, and the host commits nothing and rolls
nothing back. A read that fails there leaves the caller's transaction in the state that PostgreSQL
gives it. If the caller's own `statement_timeout` cancels the read, the procedure answers `TIMEOUT`.

The Python host reads `connection.info.transaction_status` when a read starts. If the connection
is idle, the host opens its own read-only transaction with the bound and ends it. Otherwise the
transaction is the caller's, because the host ends each transaction of its own before the read
returns. The Python host runs one procedure at a time on one connection, and with a pool it lends
each procedure a connection of its own. Thus a statement of another request cannot run inside the
read transaction (see [Python connections](#python-connections)). The Go host does the same when its executor wraps one connection:
a `pgx.Conn`, a `pgxpool.Conn`, or an `sql.Conn`. The Ruby host does the same when its executor is
one `PG::Connection`, and each Ruby statement and read takes a lock of its connection, so a `with`
source that yields one shared connection is safe too.
If a Ruby read leaves a pooled connection broken, the pool discards that connection. The JVM host answers
`TIMEOUT` also when a caller transaction cancels a read with its own `statement_timeout`.

The TypeScript host handles each read in these steps in `dashboardDatabase(database, timeoutMs)`:

1. It resolves the pool with `connectionPoolOf`.
2. It borrows one connection.
3. It runs the read inside `BEGIN READ ONLY` after `set_config`.

On a cancel, the read throws `DashboardReadTimeoutError`, which carries `timeoutMs`, and the
router answers `TIMEOUT`. The connection is already released. `createDashboardHost` takes the first
value set from this order:

1. `DashboardWorkspaceOptions.statementTimeoutMs`;
2. `DashboardHostOptions.statementTimeoutMs`;
3. `DASHBOARD_STATEMENT_TIMEOUT_MS`, 15,000 ms.

Each workspace's `Admin` reads through `boundedQueryable` over the same `DashboardDatabase`, so the
retention preview runs under the bound too.

A TypeScript `Queryable` with no pool has neither `connect()` nor an attached pool. The dashboard
reads it directly and with no bound. Sending `BEGIN` and the read separately through a shared entry
point could leave another caller's connection inside a transaction. Drizzle over a node-postgres
pool and TypeORM attach a pool. The Prisma and Kysely adapters attach one only through their `pool`
option.

### Statistics export

The statistics export is a read-only document with the rolling statistics of one database, the
current settings of its queues, and the source of each setting. A user gives it to an AI, which
suggests changes. Workhorse applies no change from it. The guide is
[325-statistics-export.md](../guides/325-statistics-export.md); the column contract is
`dashboard/v1/stats-export-v1.json`.

`workhorse.dashboard_stats_export_v1(p_input jsonb)` is `STABLE`, `SECURITY INVOKER`, and runs with
`jit` and `enable_bitmapscan` off. A bitmap scan reads every index entry of its range before a limit
applies, and the active leases of one budget have no bound. The function reads base tables, not the
`dashboard_*_v1` views. It does not call `budget_status_v1`, `budget_status_v2` or the rate-limit
pressure read of `queue_health_v1`, because no limit bounds their work. Hosts serve it as the `statsExport`
procedure, and `workhorse admin stats-export` calls it. Each host passes the input it validated;
the function holds every rule.

Request. Each field is optional.

| Field                  | Default | Range                                    |
| ---------------------- | ------- | ---------------------------------------- |
| `windowDays`           | 7       | hour grain: 1 to 90; day grain: 1 to 400 |
| `grain`                | `hour`  | `hour`, `day`                            |
| `pairLimit`            | 50      | 1 to 200                                 |
| `includeErrorMessages` | false   |                                          |

The contract declares `windowDays` and `pairLimit` as JSON numbers without a range, because the
hosts did not agree on a JSON integer such as `200.0`. Each host reads them as the nearest IEEE-754
double, as each request number ([Request numbers](#request-numbers)). An integer token past 2^53
also becomes its double. Each host writes the double with its own JSON writer, for example `2`,
`2.0`, `1e+21` or `1.0E21`. Each text reads back as the same double, so the function gets the same
number from each host.

The function also reads each number as the nearest double, for a caller that sends any decimal. Then it
truncates the double toward zero and clamps it. It lists each changed field in
`coverage.inputClamped` with the double as the requested value and the applied value. A value of
another type is a validation error in each host. If a number past the double range reaches the
function, it raises SQLSTATE `22023`. The CLI refuses a value out of range with exit 64 before SQL
runs.

The contract of the HTTP answer is the decoded JSON value, not its bytes. A host can write one
number in more than one way. For example, the `requested` value of `1e21` is `1e+21` from the
TypeScript host, `1e21` from the Rust host, and `1000000000000000000000` from the other hosts. The
conformance exchanges compare decoded values. The browser app and the CLI read the answer with
`JSON.parse` and write files with the shared TypeScript serializer, so a file does not depend on the
host. The conformance exchanges for these numbers send exact request text (`requestText`), because a
runner that parses the fixture file cannot keep the digits.

Windows. Each time is UTC and each interval is half-open. A step is a fixed 1 hour or 24 hours,
not a calendar day, so a daylight saving change in the session time zone does not move a boundary.

- The stats window ends at the watermark of the tier: `hourly_rolled_up_through` or
  `daily_rolled_up_through`. `requestedFrom` is that end minus `windowDays` times 24 hours.
- `retentionCutoff` is `generatedAt` minus the effective retention, rounded up to a bucket
  boundary. The effective hour retention is `min(statistics_retention_days, 90)` days, and 90 days
  when the setting is null. The day retention is `statistics_retention_days`, and no cutoff when it
  is null.
- The read starts at the later of `requestedFrom` and `retentionCutoff`. `coverage.stats.from` is
  the start of the oldest bucket that the export holds in full after each cut.
  `coverage.stats.earliestBucket` is the first bucket that exists in the table of the grain. The
  rollup does not rebuild a bucket that retention deleted, so after `statistics_retention_days`
  rises, `from` can be before `earliestBucket`. A bucket between them is unavailable, not idle, and
  the dictionary says so. `emptyReason` is
  `rollupBehindRetention`, `noRows`, `cutBySize`, or null.
  `cutBySize` means that a cut removed the last stats rows, also when an idle part of the interval
  stays.
- The observed window is the 24 hours before `generatedAt`. `errorsHourly` holds only the complete
  UTC hours inside it. When the attempt limit hit, the first hour starts after the hour of the
  first row not read, so an hour that the limit cut is never in the table.

Read limits. A hit limit sets a `limitHit` flag in `coverage` and never fails the export.

| Read                      | Access path                                                                  | Limit                            |
| ------------------------- | ---------------------------------------------------------------------------- | -------------------------------- |
| Stats rows                | primary key of the tier, newest first                                        | 200,000 rows                     |
| Stats output              | after folding, oldest buckets dropped                                        | 20,000 rows                      |
| Task rows                 | `task_created_retention_idx`, newest first                                   | 100,000 rows                     |
| Attempt rows              | `attempt_history` primary key, newest first                                  | 50,000 rows                      |
| Task lookups              | primary key of `task`, one for each row read                                 | one for each live or attempt row |
| Live rows                 | primary key of `task_runtime` and of `fast_task_runtime`, in `task_id` order | 200,000 rows each                |
| Budget active leases      | `task_runtime_active_budget_expiry_idx`, first 100 budgets                   | 1,001 entries each               |
| Budget token buckets      | primary key of `budget_bucket`, exported budgets only                        | one lookup for each budget       |
| Queues, budgets, policies | small tables, in name order                                                  | 2,000 rows each                  |
| Workers                   | `worker_registry`, a small table that pruning keeps small                    | 1,000 rows, 32 queue ids each    |

When the stats limit hits, the function drops the oldest bucket read, because it can be partial.
The 1,001-entry limit of the budget leases applies before the expiry filter. The lease read is a
lateral read inside the first 100 budgets, so it runs at most 100 times. The token bucket of each
exported budget with a rate is one lateral primary-key lookup, so the read does not grow with the
`budget_bucket` table.

Live workers. The live rule is the rule of `dashboard_settings_v1`: a heartbeat within
`GREATEST(30 seconds, 3 registry intervals)`. `worker_registry` is a small table. It has one row
for each worker process, and registry pruning removes a row after `GREATEST(1 minute, 3 registry
intervals)` without a heartbeat: each worker calls `run_maintenance_v1` from its slow maintenance
cycle, every 60 seconds by default, and `run_maintenance_v1` calls `prune_worker_registry_v1`. Thus
the worker read is a plain read of the table, with no row limit.

`liveWorkers`, `liveWorkerSlots` and the queues that only the live workers name come from the full
queue list of every live worker. `stats_export_worker_queues_internal_v1` returns these counts as
grouped rows, one row for each queue name. The queue cap reads those rows, and the `queues` read
joins them to the kept queues only, so no jsonb value holds every live queue name. A jsonb object
over many long queue names could pass the jsonb size limit of 268,435,455 bytes before the cap
applies. The `workers` table keeps the first 1,000 live workers, most
recently seen first, then in byte order of the worker ID, so workers with an equal heartbeat have a
stable order. `queueIds` holds the first 32 queues of a worker, in the stored array order, also for
an array with a lower bound that is not 1. `coverage.tables.workers.limitHit` is true only when
more than 1,000 workers are live.

The function reads the workers in two statements. The first counts the live workers for the size
budget and `limitHit`. The last statement reads the first 1,000 live workers again with the same
live rule and order, unnests the first 32 queue names of each, and joins them to the kept queues.
Only queue ids go into the jsonb rows: no jsonb value holds a queue name or a worker ID, because
1,000 long queue lists in one jsonb value could pass the jsonb size limit. Both statements read the
same rows: the function is `STABLE`, and each statement of a `STABLE` PL/pgSQL function uses the
snapshot of the calling query.

Pairs. Each (queue, task type) label is in `pairs` once; the other tables refer to it by `pairId`.
The function ranks the named pairs by `enqueued` plus attempts in the stats rows read plus their
live tasks. Equal loads break by the byte order of the label keys of the queue, then of the task
type. The top `pairLimit` stay named. Every other named pair of a
queue folds into the one `exportOverflow` pair of that queue in every table, `backlog` included.
The rollup's own `__other__` row is the `rollupOverflow` pair. A folded mean is the sum of durations
over the sum of attempts, a folded ratio uses the sums, and folded wait percentiles come from the
merged sketches. `pairs.queueId` refers to the `queues` row of the pair, and `pairs.taskTypeId`
numbers the full stored task types, so two task types that the label cut makes equal keep two ids.

Queue cap. `queues` holds at most 2,000 queues, numbered in byte order of the label key. The
function keeps them in this order: the queues of the named pairs, then the other queues of the
stats and live rows by load (`enqueued` plus attempts plus live tasks), then the queues of
`queue_control`, `rate_limit_policy`, `concurrency_policy` and the live workers, then the queues
that only the task read names, then the queues that only the attempt read names; the byte order of
the label key breaks a tie. Each row of a queue that the cap
drops folds into the one `queueOverflow` pair, whose `queue`, `queueId` and `taskType` are null, and
`coverage.tables.queues.limitHit` is true. So `pairs` has at most 200 + 2 x 2,000 + 1 = 4,201 rows,
and `backlog` has at most one row for each of them. A worker has `queuesTruncated` true when it has
more than 32 queues or when the cap dropped one of its first 32 queues. `liveWorkers` and
`liveWorkerSlots` count every live worker for each queue of its list, so a worker can count for a
queue that its `queueIds` does not name, and a worker that the `workers` table does not keep still
counts.

Queue default retry policy. `queues.defaultRetryPolicy` is `queue_control.default_retry_policy`
([ADR 0130](../decisions/0130-add-a-default-retry-policy-for-each-queue.md)), with the source
`operator` when the queue has a default. `queues.defaultRetryPolicyUpdatedAt` is the time of the
latest call that set or cleared it. An enqueue copies the default into each new task whose request
has no policy, so `taskSettings.retryPolicy` shows the copied default and cannot tell it from a
request policy. A task without a policy keeps the default backoff, also after a later default.

Named budget cost. The last column of `taskSettings` is `budgetCost` (type `integer`, unit
`count`, grain `none`). A `top` row shows the cost per start, including the default of 1, or null
if the task names no budget. Different costs give different combinations. An `other` row combines
the remaining settings and has neither a budget name nor a cost. The columns of `budgets` do not
change.

Error identities. The function groups the failing attempts read once by pair, name, outcome and
hour. Window functions over that grouping rank the names of each pair and number the identities, so
no join compares names. The top 10 names of each pair keep their identity, and the export keeps at
most 1,999 identities by attempt count; every other name folds into the one `overflow` identity.
So `errorNames` has at most 2,000 rows. When this cap folds an identity,
`coverage.tables.errorNames.limitHit` is true, also when the attempt read did not hit its limit.

Text cells. Each text cell is cut so that its JSON form is at most 256 bytes, with `…` added;
`message` is cut at 2,048 bytes. `stats_export_text_internal_v1` makes the cut. `pairId`,
`queueId`, `taskTypeId`, `errorId`, `budgetId` and `namespaceId` keep two cut names apart. Each is
an export-local number of the full stored value, assigned before any cut. `budgetId` is in
`budgets` and `taskSettings`; `namespaceId` is in `budgets`, and `queues` has
`rateLimitNamespaceId` and `concurrencyNamespaceId`. Labels and error names are the stored values; the files that
`serializeExport` writes apply the aliases.

Label keys. From schema version 114, each write refuses a task type and each queue name of a worker
of more than 256 UTF-8 bytes
([ADR 0133](../decisions/0133-limit-task-types-and-worker-queue-names-to-256-bytes-on-write.md)).
But a row that an earlier release wrote can keep a longer name until retention deletes it, and a
direct write can put a long name into the statistics buckets, the settings tables and the error
envelopes. So the function reads
each queue name, task type, budget name, namespace, concurrency key and error name through
`stats_export_label_key_internal_v1` at its first read. The key of a name of at most 256 bytes is
the name. The key of a longer name is its longest prefix of at most 256 UTF-8 bytes, `:`, and the
SHA-256 digest of the UTF-8 form of the name in hexadecimal, at most 256 + 1 + 64 = 321 bytes. So
two names keep two keys, and no jsonb value or aggregate key holds a longer stored text.

Order. Each id numbers the keys in byte order, and each tie in a ranking breaks by the byte order of
the key. For names of at most 256 bytes, that is the byte order of the name. For longer names it can
differ: two names that differ only after the prefix sort by digest, and the `:` after a prefix can
sort before a character that the prefix did not hold. For example, the task type
`repeat('a', 254) || '€a'` has the prefix `repeat('a', 254)`, because `€` has three bytes, so its
key sorts before the key of `repeat('a', 254) || 'zza'`, although `€` sorts after `z`. This rule is
deterministic. The label cut of a key is the cut of the name.

Settings reads. A read that finds a settings row by name compares the stored name, with one
primary-key read for each table and kept queue. The key of a name of at most 256 bytes is the stored
name. For a kept queue with a longer name, the stored name comes in rows from the read that named
the queue (stats, live, settings, worker, task or attempt rows) to the statement that applies the
queue cap. That statement keeps the stored name only when the name has a row in `queue_control`,
`rate_limit_policy` or `concurrency_policy`, also by primary key, and keeps it in a text array
beside the keys, never in a jsonb value. So each settings read, for a long name too, is a
primary-key lookup that PostgreSQL can do with the index. For a small table, the planner can choose
a sequential scan. Each stored name in that array is a primary-key value, which a btree limits to
2,704 bytes after compression: at most about 235,000 bytes with pglz, the default compression, and
about 683,000 bytes with lz4. 2,000 names with pglz need about 470 MB, under the array limit of 1
GB. With lz4, more than about 1,570 such kept queues with a settings row each pass 1 GB, and the
export raises an error.

The live rows fold into their export pairs in the statement that applies the queue cap, so no jsonb
value holds a row for each live pair, and the error messages are a text array beside the error rows.
At the row limits, the largest intermediate jsonb value has about 42,000,000 bytes, under the jsonb
limit of 268,435,455 bytes.

Numbers. `attemptDurationMeanMs`, `retryRatio` and `topKeyShare` are computed in double precision
and rounded to 3, 6 and 6 decimal places, so each cell has at most 15 significant digits. A direct
write can store a duration sum of any size. A mean of more than 9,007,199,254,740,991 ms gets no
cell, and the export raises the same error as for a count past the safe JSON integer range. The
text cut reads at most as many characters as its byte limit before it serializes a value, so a long
stored text, such as a time zone name with no length check, never becomes one jsonb value.

Size budget. The function measures the document as jsonb text. Over 15,000,000 bytes, it removes
rows in this order and lists each cut in `coverage.size.truncated` with the stage `sql`:

1. `errorsHourly`, the oldest hours first;
2. `stats`, the oldest buckets first, a whole bucket at a time;
3. `errors`, the fewest attempts first, then the highest `pairId`;
4. `taskSettings` and `keySpread`, the `other` rows first, then the highest `pairId`.

Then it drops the `pairs` and `errorNames` rows that no kept row refers to.
`coverage.size.bytes` is the exact size of the document as jsonb text, its own digits included.
`serializeExport` in `@stablemates/workhorse/stats-export` applies the same order to the final
`export.json` over 16 MiB (16,777,216 bytes), with the stage `client`. When the file is still over
16 MiB after every cut, it throws `StatsExportTooLargeError` and returns no file; the CLI exits 1
and the dialog shows the error.

The tables that the budget never cuts have a hard bound. With each table at its row limit, each
label at the 256-byte cut with an escape for each character, and each number at its widest, they
hold at most 7,257,824 bytes of compact JSON:

| Table        | Rows at most             | Bytes at most |
| ------------ | ------------------------ | ------------- |
| `pairs`      | 4,201                    | 2,301,042     |
| `queues`     | 2,000                    | 2,510,894     |
| `backlog`    | 4,201                    | 250,954       |
| `budgets`    | 2,000                    | 1,322,001     |
| `policies`   | 24                       | 15,145        |
| `workers`    | 1,000, 32 queue ids each | 302,894       |
| `errorNames` | 2,000                    | 554,894       |

With the dictionary (at most 256 KiB), the column metadata, the coverage and the aliases, a file
with only these tables stays below 7,500,000 bytes, so the cuts can always reach 16 MiB.

Timeouts. The procedure is a read: a host that owns the transaction runs it under its statement
timeout, 15,000 ms by default, and a cancel answers `TIMEOUT` with status 408. An embedded host that
reads through a caller connection or a caller transaction runs it with no bound (see
[Read timeouts](#read-timeouts)). There only the read limits above bound the work. The CLI runs the
read on one connection, in a `READ ONLY` transaction, after `set_config('statement_timeout', …,
true)`; `--timeout-ms` is 1,000 to 600,000 and 15,000 by default. The export, also a partial one,
exits 0, a timeout exits 1, and a usage error exits 64.

Files. `serializeExport(document, { aliasLabels, includeErrorNames })` writes `export.json` as
compact JSON in a fixed member order with one final line feed, adds the dictionary, and returns the
alias map as a separate CSV. Each queue alias is `q<queueId>`, each task type alias follows
`taskTypeId`, each budget alias follows `budgetId`, and each namespace alias follows
`namespaceId`, so two names that the cut makes equal never share an alias. Inside the row limits,
the alias map has at most 9,060,701 bytes: one row for each of 2,000 queues, 200 task types,
23,005 budgets (2,000 budgets and 21,005 `taskSettings` top rows), 6,000 namespaces and 1,999
application error names, each value at most 257 bytes as a CSV field. Over 16 MiB,
`serializeExport` throws `StatsExportTooLargeError` with `output` `aliasMap` and writes no file.

The CLI writes the alias map only to `--alias-map`, after an `fstat` check that it is a regular
file and that its device and inode differ from the `--output` file, from standard output and from
standard error. It checks standard output also when the export goes to `--output`. The CLI creates
a missing destination only with `O_CREAT | O_EXCL`, and it opens an existing path without
`O_CREAT`. So it refuses a symbolic link to a missing file with a usage error and creates nothing.
If the export fails, the CLI removes only a file that it created, and only while the path still
names the file of its open descriptor.

The Settings page dialog offers hour buckets for 1, 7, or 14 days, and writes a stored zip with `export.json`, one CSV file for each table, and `README.md`, and it
offers the alias map as a separate download.

### Wire name prefix

The idempotency wire family carries the `Dashboard` prefix every other wire name has:

- `DashboardIdempotencyEvidence`
- `readDashboardIdempotencyEvidence`
- `hasDashboardIdempotencyEvidence`
- `dashboardIdempotencyEventDetailKeys`

Each unprefixed name remains an exported `@deprecated` alias through the `1.x` line. It can go at
the first contract step of the `2.x` line.

`MaintenanceLoopCadences` becomes `DashboardMaintenanceLoopCadences`. This keeps the name that
Python and Go share, because every `dashboard/v1` `$defs` key now carries that prefix.

`DashboardCancelStatus` is `CancelStatus` itself, not a hand-copied union. Thus the dashboard
vocabulary and the vocabulary that `Queue.cancel` reports cannot differ.

### Static bundle

`scripts/generate-dashboard-bundle.ts` packages `dashboard/app/dist/app` and
`dashboard/app/browser/login.html` into the deterministic
`dashboard/v1/bundle/read-surface-<readSurfaceVersion>.tar.gz` tracked artifact. `bundle.json`
records the archive name, read-surface version, and SHA-256 digest.

- The generator copies both files into `go/dashboard`, `python/src/workhorse/dashboard`,
  `rust/dashboard`, and `ruby/lib/stablemates/workhorse/dashboard`.
- `pnpm dashboard-bundle:check` rebuilds the application and rejects a stale artifact or language
  copy.
- `go/dashboard.Files` embeds the Go copy.
- Python distributions keep their copy as package data for `importlib.resources`.
- The Rust crate embeds its copy with `include_bytes!` in `rust/src/dashboard/mod.rs`.
- The Ruby gem packages its copy, and `Dashboard#bundle_files` reads it from the gem.
- The JVM has no language copy. `processResources` in `jvm/workhorse/build.gradle.kts` puts the
  canonical `bundle.json` and `read-surface-*.tar.gz` into the jar under `run/workhorse/dashboard`.
  `Bundle` reads both files as jar resources.
- .NET has no language copy. `Workhorse.AspNetCore.csproj` embeds the canonical `bundle.json` and
  `read-surface-*.tar.gz` as resources with the prefix `Workhorse.AspNetCore.Bundle.`. The internal
  `Bundle` type reads both resources and unpacks the `.tar.gz` file once.

#### Version injection

The archive contains no Workhorse package version. Each TypeScript, Python, Go, Rust, Ruby, JVM, or
.NET host adds its own published version to `DashboardRuntimeConfig.workhorseVersion` when it renders
`app/index.html`. The JVM host reads the version through `SdkVersion.current()`. It sends `unknown`
if the build wrote no version resource. The .NET host reads the informational version of its
assembly, which is the train version.
The browser passes that value to `DashboardProps.workhorseVersion`. A direct React embed can supply
the same prop or omit the version display. A package-only version change therefore leaves the
archive digest unchanged.

#### Third-party notices

The Vite `workhorse-dashboard-third-party-notices` plugin derives `app/THIRD_PARTY_NOTICES.txt`.
Its input is the package roots represented in Rollup's production chunk module graph. Each section
records:

- the package name and version;
- the declared licence and source URL;
- the complete contents of every root `LICENSE`, `LICENCE`, `COPYING`, and `NOTICE` file.

If the installed npm archive omitted that file, the plugin requires a version-specific reviewed
copy under `dashboard/app/third-party-legal`. The build fails if a bundled package has no declared
licence or matching legal file. The archive digest makes any dependency or legal-text change stale
until `pnpm dashboard-bundle:generate` updates the canonical copy and the Go, Python, Rust, and Ruby
copies.

### HTML assembly

`dashboard/app/browser/index.html` is the authoritative document template for production and
development. `renderDashboardHtml` is the only assembler:

1. It serializes `DashboardRuntimeConfig` with `JSON.stringify` and escapes each `<` as `\u003c`.
2. It fills the runtime-config placeholder with a replacement callback.
3. It HTML-attribute escapes each host-owned browser module URL.
4. It fills that placeholder with another callback.

The Python, Ruby, Rust, and .NET hosts write their own runtime configuration and escape each `<`
the same way. Python, Ruby, and .NET also escape `>` and `&`. .NET also escapes U+2028 and U+2029.

Dollar patterns in either input stay literal data, not `String.prototype.replace` syntax.
`typescript/dashboard-server/test/html.test.ts` exercises both substitutions against the packaged
template. It requires one runtime assignment with no remaining placeholder.

### Standalone server

`@stablemates/workhorse-dashboard/standalone` re-exports
`@stablemates/workhorse-dashboard-server/standalone.startDashboardServer(database, options)`. The
caller owns `database` and closes it after `RunningDashboard.close()` stops the HTTP listener.

The backend entry owns `Queue`, `createDashboardOperatorControllers`, `createDashboardHost`,
`dashboardNodeMiddleware`, and the Node HTTP server.

- It binds `options.hostname` and `options.port`.
- It uses `/` as the dashboard path.
- It enables queue, task, and worker mutations only when `options.allowMutations` is true.

### Single-admin authentication

`DashboardCommandOptions.authentication` selects the standalone single-admin mode.

#### Credentials

The authentication options contain:

- a username of 1 through 256 characters;
- a `scrypt-v1$<base64url-salt>$<base64url-digest>` password hash;
- an optional session lifetime.

| Setting            | Value                                                                              |
| ------------------ | ---------------------------------------------------------------------------------- |
| scrypt (version 1) | `N=16384`, `r=8`, `p=1`                                                            |
| salt               | at least 16 bytes                                                                  |
| digest             | exactly 32 bytes                                                                   |
| session lifetime   | default 28,800 seconds (8 hours); integer lifetimes from 60 through 86,400 seconds |

The `scrypt-v1` cost of `N=16384` is a deliberate choice at the low end of current guidance.
The login throttle and the derivation limit below slow online guessing. A stronger cost needs a
new scheme name, because the server must still verify stored `scrypt-v1` hashes.

The server compares the derived digest with `timingSafeEqual`. A password longer than 1,024
characters never matches.

#### Password rotation

`previousPasswordHash` and `previousPasswordHashExpiresAt` form one optional rotation pair. The
expiry is an absolute ISO 8601 timestamp.

- Before that timestamp, either hash can authenticate.
- A session created with the previous hash expires at the earlier of the configured session
  lifetime and the rotation timestamp.
- At and after the timestamp, the previous hash and every session it created fail authentication.

The CLI maps the pair from `WORKHORSE_DASHBOARD_PREVIOUS_PASSWORD_HASH` and
`WORKHORSE_DASHBOARD_PREVIOUS_PASSWORD_HASH_EXPIRES_AT`, including their `_FILE` variants.

#### Sessions

The server stores only a random 32-byte session token and its expiry. The browser receives the
token in `__Host-workhorse-dashboard-session` with `Path=/`, `Max-Age`, `Secure`, `HttpOnly`, and
`SameSite=Strict`.

- If a request without a valid session is a `GET` outside `rpc` and `assets/`, it gets `302` to
  `{basePath}/login`. Any other request gets `401` with `{ "error": "Unauthorized" }`.
- `POST /logout` deletes the server record, expires the cookie, and answers `303` to the login path.
  Another method on the logout path answers `405` with `Allow: POST`.
- `POST /logout` applies `rejectCrossOriginMutation` before it reads the cookie. If the `Origin`
  is absent, malformed, or a different origin, logout answers `403` and keeps the session.
- `POST /login` applies `rejectCrossOriginMutation` before it reads the body and before it
  reserves a throttle slot. If the `Origin` is absent, malformed, or a different origin, login
  answers `403` with no cookie. Thus a page on another site cannot fill the failure window of the
  administrator's address (SM-1949). The login page sends its own `Origin` with its form.
- An expired server record never authorizes a request, even if a client retains its cookie.
- A successful login answers `303` to the mount path. The mount path is the login path without its
  trailing `/login`, or `/` for a root mount.
- Each process retains at most 16 sessions. Login removes expired records. Before the count
  exceeds that bound, login evicts the oldest record.

#### Login page and client

`loginPage()` renders the shipped `login.html` document with the Workhorse mark, light and dark
color schemes, and an optional generic invalid-credential alert. The template contains the single
`<!--__WORKHORSE_LOGIN_ERROR__-->` placeholder.

`DashboardRuntimeConfig.authentication` is either `{ loginUrl, logoutUrl }` for `singleAdmin`, or
`null` for host-owned authorization. `serveApplication()` serializes the request's
`authenticatedActor` as `auditActor`.

`createDashboardClient()` wraps the oRPC fetch adapter. When the authentication routes are
present, it calls `window.location.replace(loginUrl)` once after a `401` response. It leaves those
RPC calls pending until navigation unloads the document. Page-level error handlers therefore cannot
report session expiry as a generic RPC failure.

`Dashboard` shows the authenticated actor in its header menu and submits sign-out to `logoutUrl`
with `POST`.

#### Login rate limit

Single-admin authentication retains at most five login reservations per client in a rolling
60-second window.

1. `loginThrottleKey()` derives the client from the transport peer address in
   `DashboardRequestContext.clientAddress`. An IPv4 address, or an IPv4-mapped IPv6 address, is its
   own key. An IPv6 address shares one key with its /64 prefix. A request without a parseable
   address uses the shared key `unidentified`.
2. Each form submission reserves capacity for its client before scrypt starts. Thus concurrent
   requests cannot bypass the bound.
3. Invalid submissions retain their reservations and return the generic `401` response.
4. Further submissions from that client return `429` with `Retry-After` until its oldest
   reservation leaves the window. Other clients keep their own windows, so this `429` does not
   reach them.
5. A successful login clears that client's reservations.

The server tracks at most `MAX_TRACKED_LOGIN_CLIENTS` (1,024) clients. Before it tracks another,
it removes clients without a current reservation, then the client it started tracking longest
ago.

At most `MAX_CONCURRENT_PASSWORD_HASHES` (2) scrypt derivations run at once across every client.
A submission that finds both slots busy returns `429` with `Retry-After: 1`. The rejection adds no
reservation to the client's window. It also keeps no slot and no place in a queue for the client.

The hash slots are shared, so this `429` can reject a correct password. If two submissions from
any clients are in scrypt, the administrator's login from another address gets `429`. The
administrator must submit again after the slots are free. The per-client window keeps one client's
failures from blocking another client. The hash slots do not, because they bound CPU and memory,
not failures.

`dashboardNodeMiddleware` passes `request.socket.remoteAddress` as `clientAddress` by default. A
host that calls `handle(request, context)` itself supplies an address it established. Behind a
reverse proxy, the socket peer is the proxy. Thus every client of that proxy shares one key, unless
the operator names the proxy in `DashboardNodeMiddlewareOptions.trustedProxies`.

`trustedProxyCheck()` parses that list when the middleware is created. A malformed entry throws a
`TypeError`.

- An entry is one IPv4 or IPv6 address, or one CIDR range such as `10.0.0.0/8`.
- A range must not set bits beyond its prefix. Its prefix is a decimal number from 1 to 32 for
  IPv4, or to 128 for IPv6, without a leading zero.
- An IPv4-mapped IPv6 entry must be written as its IPv4 address. An address with a zone is
  refused.
- An IPv4-mapped IPv6 peer, as a dual-stack socket reports it, matches as its IPv4 address.

`forwardedClientAddress()` then derives `clientAddress` for each request:

1. If the list is empty, or if the list does not contain the socket peer, the answer is the peer.
   The middleware reads no header.
2. A listed peer's request must carry exactly one of `X-Forwarded-For` and `Forwarded`. With both
   or neither, the answer is the peer.
3. The hops are the comma-separated entries of that header. For `Forwarded`, each hop is the single
   `for` parameter of its element. Commas and semicolons inside a quoted string do not separate,
   and a backslash escapes the next character. A `Forwarded` header whose quoted string never
   closes keeps the peer. An optional port, and the brackets around an IPv6 address, are removed.
4. The walk starts at the rightmost hop. A listed hop is a proxy, and the walk continues left. The
   first hop that is not listed is the answer.
5. An unparseable hop, such as `unknown` or `_hidden`, ends the walk. The answer is the listed
   address to its right.
6. When every hop is listed, the answer is the leftmost hop.

`startDashboardServer` passes `DashboardCommandOptions.trustedProxies` to the middleware. It
validates the list before `listen`, and refuses a non-empty list on a Unix socket listener.
[ADR 0093](../decisions/0093-key-single-admin-login-throttling-by-transport-peer.md) records the
identity model, and
[ADR 0094](../decisions/0094-read-the-login-throttle-client-through-trusted-proxies.md) records the
trusted-proxy rules.

#### Process boundary

ADR 0032 makes that process boundary explicit. Built-in authentication supports one standalone
server replica, and a restart revokes every session. Replicated deployments use host-owned
authorization or an identity-aware proxy with its own shared session boundary.

#### CLI credential configuration

The CLI reads `WORKHORSE_DASHBOARD_USERNAME` and `WORKHORSE_DASHBOARD_PASSWORD_HASH`.

- Each value can instead come from its `_FILE` variant, with one trailing line ending removed.
- A direct value and its file variant are mutually exclusive.
- The username and hash must be configured together.

`createDashboardHost` accepts either `authorize` or `singleAdmin`, and rejects both or neither.

### Mutations and attribution

Each state-changing router declaration uses `mutationProcedure`, which stores `mutation: true` in
the oRPC procedure metadata. `isDashboardMutation` resolves the request path against
`dashboardRouter` and reads that metadata. The host therefore does not maintain a second procedure
list.

For every mutation, `rejectCrossOriginMutation` requires an `Origin` header whose parsed origin
exactly matches the request URL origin. An absent or malformed `Origin` fails with `403`. The
single-admin login and logout apply the same check (see [Sessions](#sessions)).

For every other owned request, `rejectCrossOriginRead` refuses an `Origin` header that does not
name the request URL origin, with `403` and `{"error":"A same-origin request is required"}`. A
request without `Origin` passes. Both functions use `isSameOrigin`. The single-admin login and
logout routes answer before this check. See [Cross-origin reads](#cross-origin-reads).

The authenticated actor comes from one of these sources:

- The single-admin session contributes its configured username as
  `DashboardRpcContext.authenticatedActor`.
- An embedded `authorize` callback can return a `DashboardPrincipal` with an `actor`.
- A compatible boolean `true` result uses the server-owned `auditActor`, which defaults to
  `dashboard`.

A principal always wins over the configured audit actor. The Python and Ruby hosts follow the same
rule with `audit_actor`, and the .NET host with `AuditActor`. The Go `Authorize` and Rust `authorize` callbacks cannot return `true`, so
the returned principal's actor is their only attribution.

`auditWithOccurredAt` replaces the parsed browser `audit.actor` with that authenticated actor
before any operator controller runs.

`BoundaryTimeline` reads `details.requested_by` from task events and renders it beside the event's
reason. Cancellation, signal, redrive, and other operator events therefore retain visible
attribution.

### Schema compatibility answer

Every dashboard host checks schema compatibility after authorization and before it serves a
request. It caches only a passing answer. A Python host with a connection factory checks only
before a procedure (see [Python connections](#python-connections)).

- A compatibility verdict, such as `schema-too-old`, answers `503` with the verdict's message. That
  message names only codes and versions.
- Any other failure answers `503` with the fixed message "Unable to verify Workhorse schema
  compatibility because the database query failed." A driver error can name a database host, user,
  or path, so the host logs it instead.

| Host       | Where the unexpected failure is logged                                  |
| ---------- | ----------------------------------------------------------------------- |
| TypeScript | OpenTelemetry record `workhorse.dashboard.compatibility_check_failed`   |
| Python     | `logging.getLogger("workhorse.dashboard")`, at error with the traceback |
| Ruby       | the Rack `rack.errors` stream                                           |
| Go         | `slog.ErrorContext` on the default logger                               |
| Rust       | `tracing::error!`                                                       |
| .NET       | the `ILogger` category `Workhorse.AspNetCore.Dashboard`, at `Error`     |

### Listener exposure

`DashboardCommandOptions.socketPath` selects a Unix socket instead of `hostname` and `port`.

- The unauthenticated development bypass accepts only an address in `127.0.0.0/8`, `::1`, or a
  Unix socket.
- A remotely reachable TCP listener without authentication fails before `listen`.
- An unauthenticated loopback or Unix-socket listener also rejects a non-loopback `publicOrigin`.
  An explicit proxy configuration therefore cannot publish the development bypass.
- An authenticated remote TCP listener also requires `publicOrigin`. Its protocol must be HTTPS.

`dashboardNodeMiddleware` ignores `Forwarded` and `X-Forwarded-*` when it constructs the Fetch
request URL. If `publicOrigin` is configured, that canonical HTTP or HTTPS origin supplies the
scheme and authority instead. Secure-cookie and same-origin mutation policy therefore stay
independent of untrusted proxy headers.

The CLI maps `--socket`, `--public-origin`, and `WORKHORSE_DASHBOARD_PUBLIC_ORIGIN` to those
options. It maps the repeatable `--trusted-proxy` and the comma-separated
`WORKHORSE_DASHBOARD_TRUSTED_PROXIES` to `trustedProxies`, and any flag replaces the whole variable
(see [Login rate limit](#login-rate-limit)).

### Login body limit

`MAX_LOGIN_BODY_BYTES` is 4,096 bytes.

- When `content-length` is present, the login endpoint requires decimal non-negative digits. Their
  value must be a safe integer no greater than that bound.
- A malformed, unsafe, or oversized declared length receives `413` before the form is read.
- If the header is absent, `readLoginBody` treats the length as unknown and counts the request
  stream. It keeps at most 4,096 bytes. It cancels the stream when the count crosses the bound, and
  returns `413`.
- A `content-type` that does not start with `application/x-www-form-urlencoded` receives `415`.

### Allowed hosts

`DashboardHostOptions.allowedHosts` lists the `host[:port]` values a host answers to. When it is
set, `createDashboardHost` answers any owned request whose URL host is not listed with 421 and
`{ "error": "Misdirected Request" }`.

- The check runs before the single-admin login and logout routes and before `authorize`.
- Entries compare as `URL.host` does, so letter case and the protocol's default port do not matter.
- An entry that is not a bare `host[:port]` fails construction.

`startDashboardServer` binds first. For a TCP listener without `publicOrigin`, it then sets
`allowedHosts` to two entries: the bound loopback address with its port, and `localhost` with that
port. Two listeners set no list:

- A Unix socket has no host name to check.
- A configured `publicOrigin` replaces the inbound host.

If an embedded host does not set it, that host relies on its application to validate `Host`.

Without `allowedHosts` and without `publicOrigin`, `requestUrl` in `node.ts` builds the request URL
from the `Host` header. A foreign host name that resolves to the dashboard address (DNS rebinding)
then passes `rejectCrossOriginMutation`, because the `Origin` and the `Host` of its page name the
same host. This case applies only when `authorize` accepts the rebound request:

- Authorization by network position, such as each request from an internal network, accepts it.
- Authorization by a session cookie for the dashboard host name refuses it, because the browser
  does not send that cookie to the foreign name.
- The single-admin mode uses such a cookie. `workhorse dashboard` also sets `allowedHosts` for
  each TCP listener without a public origin.

Both settings stay optional (SM-1993). An embedder whose `authorize` accepts by network position
must set one of them.

### Browser security headers

`startDashboardServer` sets five browser headers on every response, before the middleware writes.
A dashboard response that names one of them therefore still wins.

- `content-security-policy`, in the form without a nonce
- `x-content-type-options: nosniff`
- `referrer-policy: strict-origin-when-cross-origin`
- `x-frame-options: DENY`
- `x-robots-tag: noindex, nofollow, noarchive`

The policy without a nonce is:

```text
default-src 'self'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'
```

A dashboard page replaces it with the same policy whose `script-src` is
`'self' 'nonce-<nonce>'`. The packaged document has two inline boot scripts: the color scheme
script and the runtime configuration that `renderDashboardHtml` writes. No other inline script and
no inline event handler runs. `style-src` keeps `'unsafe-inline'` for the style elements that
Mantine adds while the application renders (SM-1995).

`DashboardHostOptions.contentSecurityPolicy` carries the page policy:

1. For each dashboard page, `serveApplication` makes a nonce from 16 random bytes in base64.
2. `renderDashboardHtml` receives it as `scriptNonce`. `addInlineScriptNonce` puts it on each
   script element that has no `src` and no `nonce`.
3. In development, the host applies `addInlineScriptNonce` again after `transformHtml`, so the
   inline scripts that Vite adds get the nonce too.
4. The host calls `contentSecurityPolicy({ nonce })` and sends the result as the page's
   `content-security-policy` header.

`startDashboardServer` supplies that function. Without the option, `createDashboardHost` sets no
browser header. An embedded application shares the origin with its own pages. A second policy on
the dashboard's responses would intersect with the application's own.
`typescript/dashboard-server/README.md` states the policy an embedder uses.

### Container image

`Dockerfile.dashboard` builds four tarballs: the core, dashboard contract, dashboard server, and
shared dashboard application. It then installs those release-shaped artifacts with production
dependencies into a Node 24 Alpine image pinned by digest.

- The dependencies come from `pnpm deploy --prod`, one deploy per packed package that declares any.
  Every version is therefore the one `pnpm-lock.yaml` records, not whatever a range resolved to on
  the day of the build.
- The four packages themselves are unpacked from the tarballs over the workspace links those
  deploys leave behind.

The image runs as the `node` user, exposes port 3000, binds `0.0.0.0`, and starts the read-only
dashboard command. Its startup contract requires:

- `DATABASE_URL` or `WORKHORSE_DATABASE_URL`;
- both single-admin credential values;
- an HTTPS `WORKHORSE_DASHBOARD_PUBLIC_ORIGIN`.

Behind a reverse proxy, `WORKHORSE_DASHBOARD_TRUSTED_PROXIES` names the proxy so its clients get
separate login windows.

The packed test asserts that the image consumes the generated tarball names. It also asserts that
the image starts the installed standalone CLI through the same remote-listener contract.

### CLI integration

`typescript/core/src/cli/dashboard.ts` imports only the shared contract. It loads the optional
`@stablemates/workhorse-dashboard/standalone` entry and verifies that the module exports
`startDashboardServer`.

The `@stablemates/workhorse` manifest declares `@stablemates/workhorse-dashboard` as an optional
peer. A worker-only installation therefore does not install React or the dashboard package.
`workhorse dashboard` reports the missing optional package before it opens a listener.

#### Argument parsing

The `@stablemates/workhorse` manifest exposes only the `workhorse` binary.

- `parseCommandArgs()` calls Node.js `parseArgs()` with `strict: true` for each command.
- String options accept `--flag value` and `--flag=value`.
- `resolveDatabaseUrl()` uses `--database-url`, `WORKHORSE_DATABASE_URL`, then `DATABASE_URL`.

#### Schema status output

`workhorse schema status
--json` returns `schema.state`, `schema.compatible`, and the other `schema` fields separately from
the `postgres` fields:

| Group      | Fields                                                                                                                                                                                                                        |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`   | `schema.installedVersion`, `schema.expectedVersion`, `schema.minimumVersion`, `schema.clientProtocolVersion`, `schema.installedProtocolVersions`, `schema.state`, `schema.compatible`, `schema.refusal`, `schema.refusalCode` |
| `postgres` | `postgres.major`, `postgres.version`, `postgres.supported`, `postgres.tested`, `postgres.minimumMajor`, `postgres.level`                                                                                                      |

- `schema.state` is `not-installed`, `behind`, `current`, or `ahead`, and reports position only.
- `schema.compatible` reports whether this build would start against the installed schema.
- `schema.refusal` carries the sentence `assertSchemaCompatible` would throw.
- `schema.refusalCode` carries the `SchemaCompatibilityCode` that error would carry.
- Both `schema.refusal` and `schema.refusalCode` come from the shared `schemaCompatibilityRefusal`.
  Both are null when compatible.

The status command exits 1 when `schema.compatible` is false or `postgres.supported` is false.
`ahead` alone is therefore not a failure.

`workhorse health --json` returns `QueueHealth`.

#### Exit codes

| Condition                         | Exit code |
| --------------------------------- | --------- |
| Help (before database resolution) | 0         |
| Runtime failure                   | 1         |
| Health degradation                | 2         |
| `CliUsageError`                   | 64        |

#### Database failure reporting

If the command cannot use a database, it reports the failure as one sentence, not as a stack.
`describeDatabaseFailure()` in `typescript/core/src/cli/database-failure.ts` recognises:

- the socket and DNS codes `ECONNREFUSED`, `ECONNRESET`, `EHOSTUNREACH`, `ENETUNREACH`,
  `ENOTFOUND`, `EPIPE`, `ETIMEDOUT`, and `EAI_AGAIN`;
- the PostgreSQL SQLSTATE classes `08` and `28`, plus `3D000`.

It searches the error, every member of an `AggregateError`, and each `cause`. Node.js reports one
dial across several addresses as an aggregate.

The sentence names:

- the failing code;
- the host and port, when the failure carries them;
- which of `--database-url`, `WORKHORSE_DATABASE_URL`, or `DATABASE_URL` supplied the value, read
  from `resolvedDatabaseUrlSource()`.

It never prints the URL, which can carry a password. Anything unrecognised keeps its stack, and both
exit 1. A failed migration step (`SchemaMigrationStepError`) is the exception: it keeps its stack
and its cause lines also for these codes, so the output names the step. [Schema command
diagnostics](operations.md#schema-command-diagnostics) states the lines.
