# Workhorse DevTools: local inspection

This private workspace package reads task metadata for one local application. You can use it directly or start an HTTPS server.
Importing the package does not open a connection. The reader does not use the dashboard host or the application's connection pool.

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
Call `task(id)` for one task. A missing task and a task outside the scope both return `null`.
Call `close()` when inspection ends.

Each read checks the database identity, role, queue owners, schema, and protocol in one read-only transaction.
Reset `workhorse.devtools_id` on the database to stop subsequent reads.
The reader returns identifiers, task types, queue names, state, attempt numbers, times, and current queue settings only.
Do not put sensitive data in names. Queue settings do not describe earlier settings or prove that a task has history.

## Start the server

The server accepts connections on `127.0.0.1` only. Use a certificate that the browser trusts for this IP address.
The server does not install certificates. Do not disable certificate checks.
This package is not published. It does not include the browser extension.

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
