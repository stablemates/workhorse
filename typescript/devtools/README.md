# Workhorse DevTools: local inspection

This private workspace package reads task metadata for one local application. You can use it directly or start an HTTPS server.
Importing the package does not open a connection. The reader does not use the dashboard host or the application's connection pool.

This reader supports Workhorse 1.5.0 (schema 144), schema 143 and Workhorse 1.4.2 (schema 139). All three must report only SQL protocol 5.
You do not need to migrate a 1.4.2 database to inspect it. Build the server and extension from the same checkout.
The server refuses other schema versions and databases that report more than one version.

## Prepare a development database

Use a database for local development only. Never use a tunnel to a production database.
The checks prevent accidental access. They cannot verify the intent of a database owner or detect a copy that preserves every identifier.

1. Create a separate login with the [read-only dashboard grants](../../docs/architecture/operations.md#read-only-dashboard-role).
   Do not give this login role memberships, object ownership, or write access.
   The login can read raw task data. Protect its credentials as you protect that data.
2. As the database owner, generate a new random UUID with `SELECT gen_random_uuid()`.
   Use the UUID in place of `<development-id>` in this example. Replace it after each restore.
3. Set the identifier and the list of queue owners on the development database. Use one owner per queue.
   If two applications share a queue, use separate databases.

```sql
ALTER DATABASE shop_local SET workhorse.devtools_id = '<development-id>';
ALTER DATABASE shop_local SET workhorse.devtools_owners =
  '[{"workspace":"local","application":"shop","queues":["orders","receipts"]}]';
SELECT oid FROM pg_database WHERE datname = 'shop_local';
```

4. Configure `createTaskInspector` with an `InspectionProfile`. Supply the database name, OID, development ID, login, password, host, and port explicitly.
   Use `127.0.0.1`, `::1`, or an absolute socket directory. For a direct connection, the port must match the PostgreSQL port.
   Select one workspace, application, and a nonempty subset of its queues. Do not accept the profile from the browser.

For a local container, publish its port on loopback only. Specify that loopback address and port as `host` and `port`.
In `container`, specify the private IPv4 `address` and `port` that PostgreSQL reports with `SELECT inet_server_addr(), inet_server_port()`.
Check these values against your local container before enrollment. The reader never connects to the private address directly.

## Read tasks

Call `page()` for the newest 200 tasks. Pass `next` to `page(next)` only when it is not null.
The cursor uses the creation time and task ID. It does not record changes between reads.
Call `task(id)` for one task. Call `attempts(id)` for its retained closed attempts or `events(id)` for its retained events.
All three calls return `null` for a missing task or a task outside the scope.
Call `close()` when inspection ends.

Each read checks the database identity, role, queue owners, schema, and protocol in one read-only transaction.
Reset `workhorse.devtools_id` on the database to stop subsequent reads.
The reader returns only identifiers, task types, queue names, state, attempt numbers, outcomes, times, current queue settings, event types and retry delays with their sources.
Do not put sensitive data in names. Queue settings do not describe earlier settings or prove that a task has history.

Each history read returns the task ID, the read time in UTC (`readAt`), and up to 50 records, newest first.
`truncated` is true if more records exist at the time of the read. It does not indicate whether older records expired.
Workhorse retains events and attempts separately. An empty list does not mean the task never ran.

`attempts(id)` gives the attempt number, outcome, and start, claim and finish times. It excludes errors, worker IDs and fence tokens.
The reader checks that the schema version is 139, 143 or 144 and that the task is in scope before it reads `workhorse.attempt_history` directly.
It does not use `dashboard_attempt_history_v1` because that view also reconstructs attempts from fast-tier errors and outcomes.

`events(id)` gives the event type, time in UTC and attempt number if available. All events count toward the limit, including progress updates and claims.
After the same schema and scope checks, the reader uses `workhorse.task_event` directly. It excludes events that `dashboard_task_event_v1` reconstructs for fast queues.
Fast queues can record claim events only. The reader replaces unknown event types with `other` and does not return the event details object.

For a scheduled retry, an expired lease or an execution timeout, `retry` gives the recorded delay in milliseconds and its source, if available.
Otherwise, `retry` is `null`. A delay of zero is valid. An explicit override can come from a handler or lease recovery.
The delay is not a measurement of the time before the next claim.

## Start the server

The server accepts connections on `127.0.0.1` only. Use a certificate that the browser trusts for this IP address.
The server does not install certificates. Do not disable certificate checks.
This package is not published. It does not include the browser extension.
To install both parts without a checkout, use the [private preview](../devtools-extension/PREVIEW.md) instead of the steps below.

1. Run `pnpm --dir typescript/devtools build` from the repository root.
2. Create a JSON file outside the checkout. On Unix, set its permissions to `0600` before you add credentials.
3. Set these fields in the file:

| Field                       | Value                                                                                                                         |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `profile`                   | The `InspectionProfile` object from the database procedure.                                                                   |
| `certificate`, `privateKey` | PEM strings for the certificate chain and its private key. Keep both in the private file.                                     |
| `port`                      | A local port number. Use `0` to let the system select a port.                                                                 |
| `extensionOrigin`           | `chrome-extension://` and the exact extension ID from Chromium. Do not add a final slash.                                     |
| `origins`                   | Exact HTTP or HTTPS origins for the application. For example, use `["https://shop.localhost:8443", "http://127.0.0.1:3000"]`. |
| `adapterKey`                | Optional. A separate secret for the application to report committed enqueue results. Omit it to disable request links.        |

4. In a Unix terminal, run `node typescript/devtools/dist/cli.js /path/to/profile.json`.
5. Select the endpoint that the terminal shows. Check the instance, application, workspace, queues, and origins before you approve access.
6. Enter the six digits from the extension in the terminal. Do not enter them in the inspected page.
7. To revoke all grants and stop the server, press Ctrl+C.

For embedded use, call `await startDevTools({ ...settings, confirm })` with the same fields.
Use a trusted interface outside the inspected page for `confirm(pairing)`.
Check the scope and `pairing.code`. Return a promise that resolves to `true` only after approval.
Cancel the prompt when `pairing.signal` aborts. Never log the code, configuration, or session credentials.
The handle exposes `endpoint`, `instance`, `revoke(grantId)`, `revokeAll()`, and `close()`. Await `close()` at shutdown.

## Connect a development client

Use `POST` requests under `/devtools/v1/` with the exact extension origin. Set `Content-Type` to `application/json` without parameters. Do not follow redirects.
The extension must check the inspected tab's origin and stop on navigation. The server cannot observe the tab itself.

1. Send `{}` to `capabilities`. Check the scope and the random server instance. Each restart requires a new approval.
2. Generate a nonextractable P-256 signing key for the installation. Send `instance`, `tabOrigin`, and `publicKey` to `challenge`.
   Use the uncompressed public point in unpadded base64url. For renewal, include the previous `grantId`.
3. For a new grant, show the returned `code` to the developer. The challenge expires after 60 seconds.
4. Sign the UTF-8 bytes of `JSON.stringify(["devtools/v1", instance, extensionOrigin, tabOrigin, publicKey, grantId ?? null, nonce])` with ECDSA and SHA-256.
   Send `nonce` and `signature` to `session`. Encode the 64-byte Web Crypto signature in unpadded base64url.
5. Keep the returned `token` in memory only. Send it as a bearer token in `Authorization` with `{ "tabOrigin": "<exact origin>" }` as the body.
   Use `snapshot` for the newest 200 tasks, `tasks/<uuid>` for one task, and `disconnect` to revoke the grant.
   Use `tasks/<uuid>/attempts` for retained closed attempts or `tasks/<uuid>/events` for retained events. These reads do not start the `events` stream.
   All three task routes return 404 for a missing task or a task outside the scope.

The server permits up to 16 grants. A session lasts at most five minutes. Renewal replaces the previous session.
After eight hours, the grant expires. A database check failure revokes all grants.
The `expiresAt` value is the session expiry in Unix milliseconds. The server also checks elapsed time.
Moving the clock back cannot extend a challenge, session, stream, or grant.
Pairing does not start recording or polling.

## Monitor changes

After the developer agrees to record, use `fetch` to send an authenticated `POST` to `events`.
Use the same headers and `tabOrigin` as for `snapshot`. Read the response as Server-Sent Events (SSE).
Each session permits one stream. A second simultaneous request returns `409`.

1. Read `ready`. It identifies the epoch, sequence, mode, and sampling interval. An epoch identifies one continuous series of updates.
2. In `snapshot` mode, use the inline `snapshot` as the starting state at sequence zero. Do not combine it with a separate HTTP snapshot.
3. Apply each `upsert` by task ID. A `remove` means a direct read no longer found the task in scope. It does not specify why.
4. Save the last applied `epoch` and `sequence` in memory. Ignore duplicate changes. If a sequence is missing, reconnect from the last continuous position.
5. To reconnect, add `resume: { epoch, sequence }` to the request body. In `resume` mode, apply only the changes after that position.
6. On `gap`, mark the break in the recording. Replace the live view with the next `snapshot` in the new epoch.

The server waits one second between polls. All active sessions share a read-only transaction for each poll.
The poll reads the newest 200 tasks, rotates through four older pages, and checks up to 200 known IDs again.
It tracks at most 1,000 tasks. A task that leaves the page does not imply a state change.
This is sampled state, not a history of transitions. A short fast-tier task can finish between polls.
The server reports a window gap if new tasks fill the newest page between observations. It does not estimate missing transitions.

Each session keeps at most 1,000 metadata changes for at most 60 seconds. The server checks access before replay.
If another client continues monitoring, a disconnected session can resume for up to 60 seconds.
When the last client leaves, polling stops and the server discards all buffers. A later resume request gets a gap and a new snapshot.
Renewal, expiry, or revocation ends the previous stream and discards its buffer. A database check failure ends all streams.
The server closes a stream if its output queue would exceed 2 MiB. Reconnect with the last applied position to report the gap.

## Link requests to committed tasks

This optional server protocol does not start browser capture. The [Chrome panel](../devtools-extension/README.md#link-requests-from-this-tab) asks separately for consent.
Use the same HTTPS endpoint and JSON format as for inspection. The adapter and the extension have different credentials.

Generate a separate random 32-byte key for each local application. Encode it as unpadded base64url in `adapterKey`.
Give the application adapter this key, the server address, instance ID, workspace and application name.
Configure the adapter to trust the server certificate or its issuing authority. Verify the certificate for `127.0.0.1`. Never disable TLS checks or follow redirects.
Each restart changes the instance ID. Update the adapter before you send new reports.
Keep the key in a private file. Never send it to the extension or the inspected page.
If the server supports links, `capabilities` and the pairing prompt include `requestLinks: true`. Pairing does not give consent to capture requests.

1. After the developer consents to request capture, the extension sends `tabOrigin` and `requestOrigin` to `requests` with its session token.
   Use the exact destination origin from the approved list. The server returns a random `requestId` for one request.
2. Pass only that ID to the approved application with the request. Do not forward it on redirects or replace application trace headers.
   Never reuse an ID. If the application loses the request context, omit the link.
3. The trusted application adapter collects exact enqueue results for that request. Wait for the transaction owner to confirm commit, including for existing tasks.
   Check the transaction result. If you send `COMMIT` for a failed transaction, PostgreSQL can return `ROLLBACK`.
   If the transaction rolls back or commit status is unknown, send no report. If the request succeeds without enqueues, send `results: []`.
   Do not delay or fail application work if tracing fails.
4. The adapter sends one `POST /devtools/v1/evidence` without an `Origin` header. Set `Authorization: Workhorse-Adapter <adapterKey>`.
   Set `Content-Type: application/json` without parameters. Set `Content-Length` to the body size in bytes. Do not use chunked transfer encoding.
   Send `instance`, `workspace`, `application`, `requestOrigin`, `requestId`, `committed: true`, `limited` and `results`.
   For each result send only `ordinal` (a unique zero-based position in the request), `taskId` and `outcome`.
   Use `accepted`, `replayed`, `coalesced`, `replaced` or `non_replaceable`. Do not send keys, trace headers, payloads or URLs.
   Convert SDK values to these strings. For example, map Ruby `:non_replaceable`, JVM `NON_REPLACEABLE` and .NET `NonReplaceable` to `non_replaceable`.
   Send at most 16 results within the 4,096-byte body limit. If results do not fit, omit excess results and set `limited` to `true`.
   Otherwise set it to `false`. A valid report returns `204` even if no request matches. Do not retry.
   The extension must use each ID only once. A second report invalidates subsequent lookups. The server cannot retract matches it already returned.
5. With the original session token, send `tabOrigin` and `requestIds` (one to eight IDs) to `links`.
   The server checks task visibility in the enrolled database on every lookup. It returns a `requests` array in input order, with each distinct ID once.
   Each item contains `requestId`, `state` and `matches`. Each match contains `taskId` and `outcome` in ordinal order. UUIDs use lowercase in replies.
   Missing and unauthorized tasks produce no match. No match does not prove that no task exists.
6. To discard all pending IDs and results for the session, send `tabOrigin` to `forget`. Session renewal, revocation and expiry also discard them.

Check only `pending` IDs again. A `reported` request has a report, possibly with no visible matches.
For `limited`, the adapter omitted results or the server detected duplicate reports or ordinals. Treat coverage as incomplete.
An `unavailable` ID is unknown, expired, from another session or no longer in memory.

Each session can hold 64 request IDs. Each ID and its results expire at most 60 seconds after issue, even without a lookup.
If `requests` returns `429`, report limited coverage and continue without a link.
If the adapter is disabled, `requests`, `links` and `forget` return `404` to an authorized extension.

Only `accepted` identifies a new task. A visible existing task cannot prove that a replay or replacement committed.
The server trusts the adapter for the request association, outcome and commit confirmation. It cannot detect a dishonest adapter.
An adapter credential or a request ID alone never authorizes a task read. Timing and shared trace IDs are not evidence of a link.

### Report commits from a Node application

Use the optional `@stablemates/workhorse-devtools/adapter` entry point in a local Node application. It does not load the database reader.
This private helper is separate from the SDKs. Other languages can use the same HTTP protocol and outcome strings above.
No SDK reports results automatically.

Create one adapter at startup. Use the exact `endpoint` and `instance` from the server and the configured application and workspace.
Set `requestOrigin` to the approved origin that receives the request. Do not copy it from a request header.
Supply the server's exact public leaf certificate in PEM format, not the private key or only the issuing authority.
If the PEM file contains a chain, put the server certificate first. The helper uses only the first certificate.
For a certificate signed by a local authority, use Node 22.9 or later. Older Node 22 versions can reject the connection.
Invalid settings throw a configuration error. If setup fails, leave tracing off. Create a new adapter when the server restarts.

```ts
import { createRequestAdapter } from "@stablemates/workhorse-devtools/adapter";

const adapter = createRequestAdapter({
  endpoint,
  instance,
  certificate,
  adapterKey,
  application,
  workspace,
  requestOrigin,
});

async function submitOrder(request: IncomingMessage, order: Order) {
  const trace = adapter.forRequest(request);
  const result = await queue.enqueueWithResult("order", order, { queue: "orders" });
  void trace.committed([result]);
  return result.taskId;
}
```

This example uses a queue with no caller-owned transaction. Pass the original Node HTTP request, not a Fetch `Request`.
Create one handle per request. The helper reads only `X-Workhorse-Request-Id` from `headersDistinct`.
Missing, duplicate or invalid IDs disable reporting for that request.

If you own the transaction, call `committed` only after you confirm that it committed. For `pg`, check that `COMMIT` returned the command `COMMIT`, not `ROLLBACK`.
With a transaction callback, wait for the outer transaction to commit. Do not report inside the callback.
On rollback or an unknown commit status, call `trace.discard()` instead. Never infer a commit from the task ID.

Pass the confirmed results in request order, or `[]` for a successful request with no enqueues.
If you omitted results, use `trace.committed(results, true)`. The helper marks coverage as limited if it trims the list to fit either protocol limit.
It sends at most one report per handle. It returns `true` only for HTTP `204`, which does not prove a match.
It returns `false` on failure, after 60 seconds, or if eight reports are already in progress. It does not log or retry.
Each send has a two-second timeout. Do not wait for it before you respond to the application request.

## Enable the browser integration

Use the private workspace build for local development. There is no published package. Import the browser entry point in the top-level application page only.
Install it once per document. Importing the module does not start the integration or change global `fetch`.

```ts
import { installRequestLinks } from "@stablemates/workhorse-devtools/browser";

const links = installRequestLinks();
const request = new Request("/orders", { method: "POST", redirect: "error" });
const response = await links.fetch(request);
```

Use the helper only for requests that already reject redirects. Call `links.close()` when you remove the integration.
The helper adds `X-Workhorse-Request-Id` only to supported HTTP or HTTPS requests to the same origin. It does not replace existing headers.
It skips requests with `no-cors` mode, a used body, or an existing ID. Do not reuse or forward the header, including in service workers.
Do not log this header. The application adapter must read it from the individual request and follow the report procedure above.
If the helper has no ID, it sends the original request without waiting. It never retries an application request.

The page exposes `workhorseRequestLinksV1` for the DevTools handoff. Only use this integration with a trusted local application.
Page scripts can see or copy IDs. An ID cannot read tasks, but a dishonest page or adapter can misattribute a request.

### Identify the action for a request

To give the panel more context, call `fromEvent` in an application event handler. Pass the native event before the handler returns.
Use the returned `fetch` for the requests that belong to that action, including after an `await`.

```ts
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const action = links.fromEvent(event);
  await action.fetch(new Request("/orders", { method: "POST", redirect: "error" }));
});
```

During a recording, open **Tracking** in DevTools and select **Actions and requests**. **Requests only** does not collect action labels.
Use `click`, `submit` or a `keydown` for a specific keyboard command. Do not instrument text entry or all key presses.
The helper installs no listeners. It checks that the browser trusts the event and is dispatching it.
This does not prove that a person initiated the action. For example, a script can call `requestSubmit()`.
Page scripts can also change the handoff. Treat action labels as application information, not evidence of user activity.

An action can label its first eight calls in ten seconds. A missed call still counts. After either limit, a lost lease or a new capture,
the wrapper works like `links.fetch` without an action label. The helper never adds action data to the HTTP request.
