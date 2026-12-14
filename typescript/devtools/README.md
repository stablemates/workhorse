# Workhorse DevTools: local task reader

This private workspace package reads task metadata for one local application. It does not start a server or a browser extension.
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
