# Dashboard wire contract, version 1

This directory is the language-neutral contract a backend implements to embed the Workhorse
dashboard (ADR 0029). The React application in `dashboard/app` is the only frontend; a backend
serves its bundle and answers its RPC procedures. The TypeScript server in
`typescript/dashboard-server` is the first implementation bound by this contract.

The committed artifacts are the authority and the oRPC router in
`typescript/dashboard-server/src/server/router.ts` is the generator, the same relation
`sql/schema/current.sql` has to the migrations. `pnpm dashboard-spec:generate` regenerates the
artifacts; `pnpm dashboard-spec:check` and `typescript/dashboard-server/test/dashboard-spec.test.ts`
fail when the router and the artifacts disagree. A router change that alters these files is a
reviewed contract change. A change that breaks an existing client requires a new `dashboard/v2`
directory; this directory then only receives compatible corrections.

The contract version belongs to the artifacts, not the HTTP path. Each SDK release binds its
backend to the matching contract and browser bundle, and one installed backend serves that pair at
its configured mount path. A release that moves to `dashboard/v2` ships the matching backend and
bundle together and gives operators the transition steps in its release notes. It does not serve
concurrent contract versions, so `Deprecation` and `Sunset` response headers do not apply.

## Artifacts

- `manifest.json` identifies the format, the transport envelope, the authentication and CSRF
  expectations, and every procedure with its mutation flag.
- `procedures.json` gives each procedure its URL path, mutation flag, request-input JSON Schema,
  and response JSON Schema (2020-12). Shared wire types live under `$defs`. An `input` of `null`
  means the procedure accepts an empty request envelope; an `output` of `null` means it produces
  no result and answers `{}`. Its `html` member fixes the two template placeholders and the
  runtime-configuration schema that every backend inserts into `index.html`.
- `conformance.json` carries the executable HTTP conformance fixtures described under
  [Conformance](#conformance).
- `openapi.json` is the OpenAPI 3.1 description of this contract. It derives from
  `manifest.json`, `procedures.json`, and `conformance.json` through
  `typescript/dashboard-server/spec/openapi.ts`: every procedure is one `post` operation with a
  summary, a description, typed request and response schemas, the host and envelope error
  responses, and examples taken from the conformance exchanges with generated values replaced by
  placeholders. `pnpm dashboard-spec:generate` writes it and `pnpm dashboard-spec:check` fails
  when it is stale. It reads the committed fixtures, so when fixtures change, run
  `pnpm dashboard-conformance:generate` first and `pnpm dashboard-spec:generate` second. The
  documentation site publishes it unchanged at `https://workhorse.run/openapi.json`; the API
  itself is served by each deployment, never by that host.
- `governed-surface.json` is the promise the other two are checked against: every procedure,
  request field, and response field this contract has served, with its type and whether validation
  requires it. `pnpm dashboard-spec:generate` adds to it and never drops from it, so removing a
  procedure fails `pnpm dashboard-spec:check` by name instead of passing as a faithfully
  regenerated diff. That is the distinction a regenerate-and-diff check cannot draw on its own.
- `bundle/bundle.json` identifies the static archive for this contract's `readSurfaceVersion` and
  records its SHA-256 digest. The archive contains the compiled application under `app/` and the
  shared single-admin page as `login.html`. `app/THIRD_PARTY_NOTICES.txt` records each third-party
  package included by the production module graph, its version and licence, and the package's legal
  text.

`pnpm dashboard-bindings:generate` reads `procedures.json` and writes the Go and Python request
validators and wire types. It also copies the task group statements of
`typescript/dashboard-server/src/server/task-group-statements.ts` into the Go, Python, Rust, and
Ruby bindings. The statements call only task group functions, so each backend runs them unchanged
and returns the same JSON for `taskGroups`, `taskGroupDetail`, and `cancelTaskGroup`.
`taskGroupDetail` reads the events of a group through `list_newest_task_group_events_v1`. Its
`events` holds the newest 100 events, newest first. `eventsTruncated` is true when the group has
older events that `events` does not hold. `pnpm dashboard-bindings:check` fails when either committed binding is
stale. The dashboard spec commands run the matching bindings command, so one generation command
updates the router artifact and both language bindings in order.

During a permit suspension, `taskDetail` includes `current.runtime.checkpointPermit` with
`name`, `budget`, `cost`, `denialCount`, and `wakeAt`. The wake time does not reserve tokens.
Other tasks and earlier schemas omit the field. A non-null `waitName` prevents Run now but does
not identify a timer. Only the timer record does that.

In Go, decode the detail into `DashboardTaskDetailWithPermit` to read the optional field.
`DashboardTaskDetail` and `TaskDetailOutput` keep their original anonymous runtime struct.
Adding a field to that struct would break assignments in existing Go programs. The Go host
returns the SQL document directly, so it serves the complete response.

Since schema 124, `taskDetail` includes `claimBudget` with `name` and `cost` if the task names a
budget. Only a ready task includes `claimBudget.current`. It reports `defined`, `rateLimit`,
`rateIntervalMs`, `burst`, `availableTokens`, `cooldownUntil`, `tokensReadyAt`, `maxActive` and
`atCapacity`. `tokensReadyAt` estimates refill for the full cost. A null `atCapacity` does not
confirm free capacity. For historical values, use `details.claim_budget` on the `claimed` event
when present. See [Claim budget](../../docs/architecture/dashboard.md#claim-budget).

In Go, decode both optional fields with `DashboardTaskDetailWithClaimBudget`. A new type preserves
unkeyed struct literals for `DashboardTaskDetail`, `TaskDetailOutput` and `DashboardTaskDetailWithPermit`.

Since schema 128, each row of `tasks` and `tasksCursor` and the root of `taskDetail` can include
`featureHints`. The object and all its fields are optional. Use only the evidence in the response.
Current limits do not identify a blocker. Only an active permit suspension supplies permit hints.
An absent hint does not exclude earlier use. See [Task indicators](../../docs/architecture/dashboard.md#task-indicators).

TypeScript and Python use `DashboardTaskFeatureHints`. In Go, decode the corresponding response
with `DashboardTasksPageWithFeatureHints`, `DashboardTasksCursorPageWithFeatureHints` or
`DashboardTaskDetailWithFeatureHints`. Both pages use `DashboardTaskRowWithFeatureHints`.
The existing Go types keep their fields so that positional literals still compile.

`pnpm dashboard-bundle:generate` rebuilds the application, writes the deterministic tracked
archive, and fetches it into the Go module and Python package. `pnpm dashboard-bundle:check`
rebuilds and compares all three copies. `pnpm dashboard-bundle:fetch` materializes the committed
archive without rebuilding the application, which is the language release-build seam.

If a dashboard dependency changes, run `pnpm dashboard-bundle:generate` and review the generated
notice before committing the new archive. Confirm that each package has the expected version and
licence expression, and that its licence and notice files contain the required copyright and legal
text. If an npm archive omits its repository's legal file, keep the reviewed, version-specific copy
under `dashboard/app/third-party-legal`. The generator fails when a bundled package has no declared
licence or legal file, while the bundle check fails when the archive or either language copy is
stale.

## Transport

Every procedure is one HTTP endpoint: `POST {basePath}/rpc/dashboard/{procedure}` with
`content-type: application/json`. `{basePath}` is the dashboard mount path — `/workhorse` by
default, empty when the dashboard owns the host root (`normalizeDashboardPath` in
`typescript/dashboard-server/src/server/host.ts`). Other HTTP methods answer status 405.

The body is an oRPC RPC envelope. A request carries the validated input under `json`; a success
response carries the result under `json`:

```json
{ "json": { "id": "5c1f…", "audit": { "actor": "…", "reason": "…", "requestId": "…" } } }
```

Every type in this contract is plain JSON, so the envelope's optional `meta` array (which oRPC
uses to restore non-JSON values such as dates or maps) is never required: a backend may ignore an
incoming `meta` and must not need one on responses. A procedure whose `output` is `null` answers
`{}` with status 200.

Each object in the request must have unique keys after JSON escape decoding. Each number token
can have at most 1,000 characters after an optional minus sign. Both checks include free JSON and
members outside `json`. A violation gives 400 `BAD_REQUEST`.

If a caller repeats a signal key with a different payload or actor, `signalTask` answers 200 with
`status: "conflict"`. The payload, delivery time and actor describe the original delivery.

A failed call answers the error envelope with a matching HTTP status:

```json
{ "json": { "defined": false, "code": "NOT_FOUND", "status": 404, "message": "Task not found" } }
```

Codes the reference implementation uses: `BAD_REQUEST` (400, malformed envelope or input rejected
by the request schema), `FORBIDDEN` (403, mutation on a read-only dashboard), `NOT_FOUND` (404,
`eventDetail`, `taskDetail`, `runTaskNow`, `cancelTask`, `signalTask`, `completeHumanWait`,
`redriveTask`, `taskGroupDetail`, `cancelTaskGroup`),
`METHOD_NOT_SUPPORTED` (405), and `INTERNAL_SERVER_ERROR` (500). Input constraints beyond JSON
Schema — for example `enqueueTest` requiring `feature` when `kind` is `"feature"` — are enforced
server-side and answer `BAD_REQUEST`.

`previewRedriveDeadLetters` takes the input of `redriveDeadLetters` and checks the page without
creating tasks. It requires the same mutation permissions. If a new copy needs a task type above
256 UTF-8 bytes, `redriveTask`, `redriveDeadLetters`, and `previewRedriveDeadLetters` answer
400 `BAD_REQUEST`. The message is `Cannot redrive task <id>: its task type exceeds 256 UTF-8 bytes.`
The ID is the UUID of the source. The response contains no database diagnostics or task type.

Every mutation limits `audit.requestId` to 512 UTF-8 bytes, the bound of the SQL functions that
write the audit. JSON Schema measures a string in characters, so the request schema states this
bound only in its `description`. The backend measures the value as the client sent it, before it
removes leading and trailing whitespace. If the value is longer, the backend answers `BAD_REQUEST`
with one `custom` issue at the path `["audit", "requestId"]`, before any SQL runs. A read procedure
does not check an `audit` member. The `error-envelope` conformance exchanges whose names contain
`request-id` fix these responses.

## Request handling order

The reference host processes every owned request in this order; a conforming backend must not
reorder authorization behind procedure execution:

1. **Host check.** A backend configured with the host names it answers to refuses any other
   request host with 421 and `{ "error": "Misdirected Request" }`. Letter case and a default port
   do not matter. The check runs before authorization, so a name that merely resolves to the
   listener never reaches a credential or a session.
2. **Authorization.** Every dashboard, RPC, and asset request is authorized by the host
   application (or by built-in single-admin sessions). An unauthenticated request answers 401,
   an unauthorized one 403.
3. **Schema compatibility.** An incompatible installed Workhorse schema answers 503 with
   `{ "error": "…" }`.
4. **Same-origin check.** A procedure flagged `mutation` requires an `Origin` header whose origin
   equals the request URL's origin; a missing, mismatched, or unparsable `Origin` answers 403
   with `{ "error": "A same-origin mutation request is required" }` before the procedure runs.
   This is the dashboard's CSRF protection; it relies on the browser sending `Origin` on
   cross-origin POSTs and assumes cookie-authenticated deployments stay same-origin.
   Every other owned request (a page, an asset, the mount redirect, or a read procedure) that
   carries an `Origin` header naming another origin answers 403 with
   `{ "error": "A same-origin request is required" }`. An empty or unparsable `Origin`, such as
   `null`, gets the same answer, and the comparison is the one the mutation check uses. A request
   without `Origin` continues, because a top-level navigation sends none. Thus a host CORS policy
   that allows credentials cannot let a page on another origin read the dashboard (ADR 0029).
   For a procedure, this check follows the 405 method check.
5. **Access to the procedure.** With roles on, refuse a name outside the contract with
   `404 NOT_FOUND`. A mutation requires a writable deployment and, when roles are on, a verified
   principal whose actor is on the host's admin list. Otherwise return `403 FORBIDDEN` with
   `This dashboard is read-only` before reading the body or checking for an optional action.
6. **Input validation**, then the procedure.

For example, a read-only operator sends a same-origin POST with a malformed body to a
mutation. The host returns 403. On a writable mount, the same request from a verified admin
reaches input validation and returns 400.

The diagram shows a mutation on a writable host without roles. With roles on, the host also
checks procedure access between the origin check and input validation.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/dashboard-request-order-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/dashboard-request-order-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/dashboard-request-order-dark.png">
  <img src="../../site/public/diagrams/dashboard-request-order-light.png" width="960" alt="On a writable host without roles, a mutation passes the host, authorization, schema and origin checks before input validation">
</picture>

The router explicitly classifies each procedure. The other hosts use the mutation lists generated
from `procedures.json`. Replacements keep that classification. A read must not change state.
The server assigns audit attribution. Neither the audit fallback nor a client value such as
`audit.actor` or `requestedBy` supplies a principal. See [embedded dashboard roles](../../docs/architecture/dashboard.md#embedded-dashboard-roles).

## Serving the application

Besides RPC, a backend serves three surfaces under `{basePath}`:

- `{basePath}` exactly answers a 302 redirect to `{basePath}/tasks`.
- `{basePath}/assets/*` serves the built bundle's files with `Cache-Control: public,
  max-age=31536000, immutable`.
- Every other owned path answers the bundle's `index.html` with two placeholders filled
  (`renderDashboardHtml` in `typescript/dashboard-server/src/server/html.ts`): the runtime
  configuration script `window.workhorseDashboard = { basePath, rpcUrl, auditActor,
  authentication, demoTools, workspaces, workspace }` (`DashboardRuntimeConfig`), and optional
  host-owned module tags. `authentication` is null when the host owns authorization; otherwise it
  names the mounted `loginUrl` and `logoutUrl`, and the application redirects there when RPC
  answers 401.

A backend sends the rendered `index.html` page with `Cache-Control: no-store`. The runtime configuration names the
operator in `auditActor`, so a shared cache or the browser cache must not keep the page.

The archive also carries `login.html` with `<!--__WORKHORSE_LOGIN_ERROR__-->` as its only runtime
placeholder. A backend replaces it with either an empty string or the generic invalid-credential
paragraph; session and password verification remain language-specific. A backend that serves the
login page also sends it with `Cache-Control: no-store`.

`dashboard/app` keeps its build-time dependency on `@stablemates/workhorse-dashboard-server` because the
Vite development transform invokes the reference server's `renderDashboardHtml`. The compiled
archive contains no server module, so Go and Python consumers have no Node.js dependency.

A backend configured with named workspaces serves each one as its own instance of this contract:
`{basePath}` above is then the workspace mount `{path}/{workspace}` (`DashboardHostOptions.workspaces`
in `typescript/dashboard-server/src/server/host.ts`), the mount path itself answers a 302 redirect
to the default workspace's `/tasks`, and a first path segment naming no workspace answers 404 with
`{ "error": "Unknown dashboard workspace" }`. The runtime configuration's `workspaces` array lists
every `{ name, url }` pair and `workspace` names the one being served; both are empty (`[]` and
`null`) in single-workspace mode.

Reads behind these procedures go through the versioned `dashboard_*_v1` SQL views and mutations
go through the shared versioned SQL functions, so a backend implements transport, sessions, and
delegation — never a second read model. `docs/architecture/dashboard.md` names the views and functions.

Responses contain persisted data, measurements, timestamps, and machine-readable codes rather
than display prose. The shared SPA owns English wording, labels, fabricated maintenance schedule
rows, activity grouping, worker display status, and display ordering, as decided by ADR 0037.

## Conformance

`conformance.json` is the executable half of this contract, analogous to
`protocol/v1/scenarios.json`: golden HTTP exchanges against a seeded database that every backend
must answer byte-for-byte in structure. `scripts/verify-dashboard-conformance.ts` executes the
file and is the authority on its semantics;
`typescript/dashboard-server/test/conformance.test.ts` runs it against the TypeScript server, the
reference implementation that must pass it. A foreign backend passes the same file by
implementing the verifier's small transport interface (route one `Request` into the backend in
either deployment mode) or by porting the verifier, as `python/tests/test_protocol_conformance.py`
ports the SQL protocol runner.

The file's `scenarios` run strictly in order against one freshly installed schema
(`sql/schema/current.sql`), sharing a single capture namespace:

- A `seed` step executes one SQL statement — the same versioned `workhorse.*_v1` functions the
  SQL protocol fixtures pin — asserts its rows when `expect` is present, and can `capture` values
  (task ids, fence tokens) by row pointer for later `$ref` citations.
- An `exchange` posts one literal oRPC envelope from `request` (after `$ref` resolution) to
  `POST {basePath}/rpc/dashboard/{procedure}` and asserts the exact response `status` and `body`.
  `mode` selects a listed admin on a writable deployment (default `"writable"`), a listed admin
  on a read-only deployment (`"read-only"`), a non-admin on a writable deployment (`"operator"`),
  a writable or read-only deployment without an admin list (`"legacy"` or `"legacy-read-only"`),
  or the writable deployment with stack redaction (`"redact-error-stacks"`). `origin` sends the
  harness origin, the mismatched `crossOrigin`, or no Origin header (default `"same"`), `host`
  addresses the request to the harness origin's host or to the host of `crossOrigin` (default
  `"same"`), and `method` overrides POST for the 405 fixture.
- An exchange can have `requestText` in place of `request`. Then `request` is `null`, and the runner
  sends the text as the body without a change and without `$ref` resolution. A runner that parses
  the fixture file into language values cannot keep each JSON number, and a JSON value cannot
  hold `1e400`. So the `statsExport` and `number-reading` number exchanges use `requestText` to send the same bytes to
  each host. The OpenAPI examples do not use such an exchange.

Expected bodies are exact: every key must appear and no other key may. Two escape hatches keep
them portable: `{"$ref": "name"}` must equal a captured value, and `{"$type": "..."}` accepts any
value of that shape (`uuid`, `timestamp`, `string`, `integer`, `number`, `boolean`, or `any`)
where the concrete value is inherently nondeterministic — generated identifiers, clock-derived
timestamps, durations, and time-bucketed series. `{"$type": "optional"}` accepts any value, and
the object member that has it can also be absent. The type-error exchange of `statsExport` uses
it for `data`, because the TypeScript host lists the validation issues and the other hosts do
not, while every host must answer the same `code`.

Every dashboard metadata timestamp in a response body is UTC with exactly three fractional digits,
the format JavaScript `Date.toISOString()` writes: `2026-09-02T14:30:00.000Z`. One instant has one
string, so a backend may not drop a trailing zero or pass through the microsecond precision
PostgreSQL supplies. The rule covers the timestamp fields the dashboard itself reports, not
application data. Task payloads, results, checkpoints, progress, and event details keep their
stored text, and a backend must not rewrite a string inside them that looks like a timestamp. Most
timestamps in the fixtures are clock-derived and match through `{"$type":
"timestamp"}`, which hides a format difference; the fixed far-future `run_at` of a task waiting at
a durable signal is committed literally and does not.

The fixtures must cover each of these cases. The verifier fails the run when one is missing.

- Every procedure in `manifest.json` has a successful exchange.
- Every mutation has a cross-origin rejection and a read-only `FORBIDDEN` exchange.
- Without an admin list, a redrive preview succeeds on a writable deployment and gets
  `FORBIDDEN` on a read-only deployment.
- In `operator` mode every read succeeds with each control flag false and every mutation returns
  `FORBIDDEN`, even when the browser supplies the admin name in the audit data.
- An exchange covers each of the 400, 404, and 405 error envelopes.
- An exchange refuses a foreign host with 421.
- An exchange refuses a read procedure with a cross-origin `Origin` with 403.
- A read procedure without `Origin` succeeds.

The `harness` block is part of the contract for the backend under test: authorize every request
as `authenticatedActor` (the fixtures pin server-assigned attribution to it), report
`environment`, mount at `basePath` on `origin`, answer only to the host of `origin`, and configure `configuredWorkers` and
`maintenanceLoops` as given. Two members of the writable deployment have no shared SQL function
and must be supplied by the harness exactly as the reference harness
(`typescript/dashboard-server/test/support/conformance-harness.ts`) does: an `enqueueTest`
operator that enqueues one `conformance.demo-{kind}` task on the `conformance-demo` queue, and a
`setSchedulePaused` controller that sets `workhorse.schedule_definition.paused` and its actor,
reason, and timestamp without changing deployment-owned `configured_enabled`.

`pnpm dashboard-conformance:generate` regenerates every exchange's `expect` block by replaying
the file twice against the reference server on two fresh databases: values identical across both
runs commit literally, differing values become `$type` matchers, and each exchange's `coerce`
map (generator input, ignored by verification) forces matchers onto values that are stable
within one machine but environment- or time-dependent. A diff in this file is a contract change
and is reviewed like one.
