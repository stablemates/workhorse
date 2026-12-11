# Workhorse for Rust

The Rust queue client, operator client, and worker runtime for the Workhorse durable task queue for
PostgreSQL.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://workhorse.run/diagrams/readme-overview-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="https://workhorse.run/diagrams/readme-overview-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="https://workhorse.run/diagrams/readme-overview-dark.png">
  <img src="https://workhorse.run/diagrams/readme-overview-light.png" width="960" alt="One protocol for your workers and your dashboard">
</picture>

An AI agent should read [the Workhorse documentation index](https://workhorse.run/llms.txt) first.

## Install

Add the crate and the runtime it runs on:

```bash
cargo add workhorse
cargo add tokio --features macros,rt-multi-thread
cargo add serde_json
```

Install the schema once, as a deployment step. The application never installs or migrates it. The
crate has a `workhorse-schema` command for this step, behind the `cli` feature, from version 1.2.0.
Version 1.1.0 and earlier use the Node.js CLI.
`workhorse-schema install` and `workhorse-schema migrate` need no Node.js.

1. Install the command at the version of the `workhorse` crate that the application uses. For
   example, for version X.Y.Z:

   ```bash
   cargo install workhorse --locked --features cli --version X.Y.Z
   ```

2. Set `WORKHORSE_DATABASE_URL` or `DATABASE_URL` in the environment of the step. Then install the
   schema into a clean database:

   ```bash
   workhorse-schema install
   ```

3. When you upgrade the crate, migrate the schema before the processes of the new release start:

   ```bash
   workhorse-schema migrate
   ```

The command reads the database URL from `--database-url`, then `WORKHORSE_DATABASE_URL`, then
`DATABASE_URL`. Prefer the environment variables, because other users of the machine can read a
`--database-url` value in the process list. `migrate` applies each additive step, and it stops
before a contract step. A contract step retires an old SQL protocol, so the operator applies it when
no worker uses that protocol.

The command gives the report lines and the exit codes of `workhorse schema install` and
`workhorse schema migrate` of the Node.js CLI. It prints no stack trace. It never prints the
database URL, a positional argument, or the value of an option. A failed connection gives a fixed
sentence and never the text of the server, because a proxy can quote the password there. After the
connection opens, an error keeps the message of PostgreSQL, as in the Node.js CLI. A socket failure
after the connection opens gives a sentence without the text of the socket error, because that text
can name the address.

The command reads `sslmode` and `sslrootcert` of the URL as libpq does:

| `sslmode`             | Connection                     | Certificate check                                 |
| --------------------- | ------------------------------ | ------------------------------------------------- |
| `disable`             | No TLS.                        | None.                                             |
| `prefer`, the default | TLS when the server accepts it | None. With `sslrootcert`, the chain.              |
| `require`             | TLS, or no connection          | None. With `sslrootcert`, the chain.              |
| `verify-ca`           | TLS, or no connection          | The chain to a root certificate.                  |
| `verify-full`         | TLS, or no connection          | The chain, and the host name in the database URL. |

`sslrootcert` names a PEM file of root certificates. Without it, `verify-ca` and `verify-full` use
the root certificates of the platform. `sslrootcert=system` also uses them, and it needs
`verify-full`. Unlike libpq, the command does not read `~/.postgresql/root.crt`.

With `verify-full`, the certificate of the server must name the host of the URL in a Subject
Alternative Name, a DNS name for a host name or an IP address for an address. Unlike libpq, the
command does not use the Common Name of a certificate without such a name, and refuses the
certificate. Reissue it with a Subject Alternative Name.

A Unix-domain socket uses no TLS. As libpq, the command ignores `sslmode`, `sslrootcert`, and
`sslnegotiation` for a host that is a socket directory. A TCP host in the same URL keeps them.

The command also reads `sslnegotiation=direct`, which starts TLS without the PostgreSQL TLS request.
Each TLS connection offers the `postgresql` ALPN protocol, which PostgreSQL 17 and later need for
direct TLS. With direct TLS, the server must select that protocol, as libpq requires. If it does
not, the command stops before it sends the startup message or a cancel request.

A URL can give `hostaddr` without `host`. Then the command uses the IP address as the server name.
With `verify-full`, the URL must also give `host`, because the command verifies that name. Unlike
libpq, the command refuses a `hostaddr` with an IPv6 zone, such as `fe80::1%eth0`, as a URL that
does not parse.

With direct TLS over TCP, `sslmode` must be `require`, `verify-ca`, or `verify-full`. Otherwise
the startup message could go to the server in plain text. The startup message holds the user name
and the database. Thus, with direct TLS, the command refuses `disable` and `prefer`, the default,
before it connects, if the URL gives a TCP host or a `hostaddr`. libpq also refuses these modes.

The command does not apply this check to a URL that gives only Unix sockets and no `hostaddr`,
because a Unix-domain socket uses no TLS.

`connect_timeout` of the URL, in seconds, bounds the connection to each address of each host. The
bound includes the TCP connection, the TLS handshake, and the startup and authentication messages,
as in libpq. If the last address does not answer in time, the error is "Could not reach PostgreSQL
(ETIMEDOUT).", as in the Python and Go runners. Without `connect_timeout`, the command waits for the
server, as libpq does.

The command tries each host of the URL, and each address of a host name, until one connects. If none
connects, the error is the first refusal of PostgreSQL, such as 28P01, as in libpq and pgx. Unlike
libpq and pgx, the command tries the next address after a refusal, as tokio-postgres does. Thus a
later server can accept the connection after a refusal, and a later server that does not answer
delays the refusal until `connect_timeout`.

The command reads the TCP options of libpq with their libpq names and units: `keepalives`,
`keepalives_idle` and `keepalives_interval` in seconds, `keepalives_count`, and `tcp_user_timeout`
in milliseconds.

With SCRAM authentication, the command uses channel binding when the server certificate permits
it, as libpq does. The binding hashes the certificate with the hash of its signature algorithm:
RSA, RSASSA-PSS, or ECDSA with SHA-256, SHA-384, or SHA-512. MD5 and SHA-1 change to SHA-256. Other
algorithms, such as Ed25519, give no channel binding, so `channel_binding=require` refuses them. An
RSASSA-PSS signature whose MGF1 hash OpenSSL does not know also gives no channel binding.

The Node.js CLI reads `prefer`, `require`, and `verify-ca` as `verify-full`. If you used the Node.js
CLI with one of these modes, set `sslmode=verify-full`. Then the command verifies the certificate
as the Node.js CLI did. With `require`, the command encrypts the connection, but it does not verify
the server. Then the command writes a warning on standard error, and the exit code does not change.

To run the step from your own deployment binary, call the library. `workhorse::schema::install_url`
and `workhorse::schema::migrate_url` open their own connection. They read `sslmode` and
`sslrootcert` when the `tls` feature is on, and the `cli` feature turns it on. Without `tls`, they
refuse a URL that asks for TLS, unless the URL gives only Unix sockets. You can cancel such a run. The runner then sends a cancel request
for the running query and closes the connection. Thus PostgreSQL rolls back the step and ends the
session.

`workhorse::schema::install` and `workhorse::schema::migrate` take a `tokio_postgres::Client` that
you connect, for example with your own TLS connector. The client must not be inside a transaction.
The runner refuses such a client with `SchemaErrorKind::ConnectionInTransaction`. To find the
transaction, it sends `SAVEPOINT workhorse_schema_probe`, which the schema plan does not hold. The
runner sends this probe after the format check of the schema plan. The probe changes no data. If
you cancel a run on your own client, discard the client.

Each report prints the line that the command writes. `MigrateReport` also gives the start version,
the finished version, and the contract step that the run stopped before.
`MigrateOptions::with_lock_timeout` sets how long a step waits for a table lock.

Only `workhorse schema status` and `workhorse schema contract` need the Node.js CLI, which needs
Node.js 22 or newer. The status command reports the schema and PostgreSQL compatibility, and the
contract command applies a contract step. That CLI also gives `schema install` and
`schema migrate`, with the same result. Pin it to the version of the `workhorse` crate:

```bash
npx --package @stablemates/workhorse@1.3.0 workhorse schema install
```

The crate and the Node.js CLI are released together from one commit, so the numbers match. The application refuses a schema
below its schema floor, the oldest schema version it runs against. A schema at or above the floor is
compatible while it still serves the application's protocol. A schema tool from an older release can
leave a schema below that floor.

Runtime processes verify compatibility instead of changing the schema. Call
`Queue::assert_compatible` or `Admin::assert_compatible` at startup. A refusal is
`workhorse::Error::Compatibility`, whose `code` names the reason.

Requires Rust 1.89 or newer and PostgreSQL 15 through 18.

## Run one task

```rust
use serde_json::{json, Value};
use workhorse::deadpool_postgres::tokio_postgres::NoTls;
use workhorse::deadpool_postgres::{Manager, Pool};
use workhorse::{Admin, EnqueueOptions, Queue, Worker, WorkerOptions};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let url = std::env::var("DATABASE_URL")?;
    let queue = Queue::connect(&url, "default").await?;
    let enqueued = queue
        .enqueue("email.welcome", &json!({ "to": "ada@example.com" }), EnqueueOptions::default())
        .await?;

    let pool = Pool::builder(Manager::new(url.parse()?, NoTls)).max_size(4).build()?;
    let worker = Worker::new(pool, WorkerOptions::default())?;
    worker.handle("email.welcome", |payload: Value, _context| async move {
        Ok(json!({ "deliveredTo": payload["to"] }))
    });
    worker.run_once().await?; // production uses run_worker_process(&worker)

    let admin = Admin::connect(&url).await?;
    if let Some(task) = admin.get_task(enqueued.task_id).await? {
        println!("{:?} {}", task.state, task.result.unwrap_or_default());
    }
    Ok(())
}
```

Handlers receive at-least-once delivery. Use stable provider idempotency keys around external
effects. `rust/examples/` also holds a transactional enqueue, a dedicated worker process, and an
orchestration of child tasks, signals, and human decisions.

## Task groups, checkpoint inputs, and single passes

- A [task group](https://workhorse.run/docs/task-groups) tracks many tasks as one unit. After the
  group is sealed and every member task is finished, Workhorse enqueues the callback tasks of the
  group. `Queue::task_group` creates a group, adds its tasks, and seals it in one transaction.
- A handler can give the [input of a
  checkpoint](https://workhorse.run/docs/durable-execution#check-the-input-of-a-checkpoint). Give it
  with `HandlerContext::checkpoint_with_input(name, &input, operation)`. If a later run gives a
  different input, the call returns a `HandlerError` named `CheckpointInputConflictError`, the task
  fails, and the operation does not run again. If the stored checkpoint or the call has no input,
  Workhorse compares nothing.
- A worker claims only the task types that it has a handler or a batch handler for. Thus a
  higher-priority task of another type does not hide the tasks that the worker can run. The worker
  reads its handlers at each claim, so a handler that you register later takes part in the next
  claim.
- `Worker::run_once` returns `true` only when a handler ran. It returns `false` after a pass that
  claimed nothing, or that only [released the tasks that it
  claimed](https://workhorse.run/docs/workers#return-a-task-that-the-worker-cannot-run). If you call
  it in a loop, wait after `false`.

## Worker log records

A worker writes its log records to standard output, one JSON object on each line. These are the
records of its runs, claims, heartbeats, settlements, maintenance, and handler contexts. The format
is the same in each Workhorse SDK
([ADR 0131](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).

- `WORKHORSE_LOG_LEVEL` sets the threshold of standard output: `debug`, `info`, `warn`, or `off`.
  Without a value, the worker writes its `INFO` and `WARN` records. `Worker::new` returns
  `Error::InvalidArgument` for another value.
- If a `tracing` subscriber is current on the thread that writes a record, the record goes to that
  subscriber and not to standard output. To send each record to your subscriber, install it as the
  global default before the run, for example with `tracing_subscriber::fmt().init()`. A scoped
  default is current only on its own thread.
- To write no record to standard output, set `WORKHORSE_LOG_LEVEL=off`, or install a global
  subscriber. A process that writes data to standard output and also runs a worker must do one of
  these.
- The worker writes each line under the lock of `std::io::Stdout`, which `println!` also takes. If
  the reader of the output does not read, the write waits, and the worker waits with it.
- A `Queue` or `Admin` that your code calls, also from a handler, writes its records to `tracing`
  only.
- The workers on one pool share one heartbeat connection and one notification listener. The
  diagnostics of these connections use the sink settings of the worker that opened them:
  `WORKHORSE_LOG_LEVEL` and `OTEL_SERVICE_NAME` as that worker read them. Each worker writes the
  records of its own tasks and heartbeat rounds with its own settings.

## Package boundary

The crate's library name is `workhorse`, and it follows the Python SDK's surface on Tokio.

- `Queue` enqueues, cancels, signals, and synchronizes schedules, policies, budgets, and contracts.
  `Queue::new` accepts a `tokio_postgres` or `deadpool_postgres` client, pool, or transaction.
  A transaction makes the enqueue part of your commit.
- `Worker` takes a `deadpool_postgres::Pool`, registers typed handlers by task type, and runs them
  under a lease with a shared heartbeat connection. `run_worker_process` drains it on SIGINT or
  SIGTERM.
- `HandlerContext` offers checkpoints, durable sleeps, signal and human waits, child tasks, and
  progress. PostgreSQL owns every durable decision, and an unresolved wait suspends the task.
- `Admin` lists, inspects, and repairs tasks, dead letters, waits, workers, and queues.
- The `dashboard` feature adds an embedded dashboard backend. It is a `tower::Service` that axum,
  hyper, or any tower host mounts under its own path.
- `tracing` spans are always on. The `opentelemetry` feature adds metrics and trace propagation.

The queue, worker, and admin clients never install or migrate the shared PostgreSQL schema. Only
`workhorse::schema` and the `workhorse-schema` command of the `cli` feature change it.

## Enqueue transport foundation

`EnqueueClient::new(default_queue)` holds shared enqueue preparation and validation without owning
a connection. Its `enqueue`, `enqueue_many`, `assert_compatible`, and `sync_contracts` methods
borrow an `EnqueueTransport` mutably. Reuse a client only within one logical database and schema.

An adapter executes each `EnqueueQuery` using its generated SQL, typed JSONB/text binds, and named
result columns. Workhorse validates result types, outcomes, ordinals, contracts, and structured
SQLSTATE errors centrally. Preserve SQLSTATE, DETAIL, and the original source through
`Error::database`; never parse a driver's human-readable message.

The adapter must use the exact caller-owned connection or transaction. It must not acquire a
fallback connection, commit, roll back, close, or spawn detached queries. The caller owns
savepoints and cancellation. Dropping an enqueue future releases its Rust borrow, but does not
guarantee server-side cancellation or recovery of an aborted transaction.

The optional `sqlx` feature implements this transport directly for SQLx 0.8.6
`Transaction<'_, Postgres>`. Pass `&mut transaction` to the client, not a pool or connection.
`workhorse::sqlx` re-exports the matching driver. The feature enables PostgreSQL, JSON, UUID, and
Tokio support without SQLx defaults, macros, other databases, or a TLS backend.
Applications select their required SQLx TLS feature themselves.
Task timestamps remain shared-core UTC strings inside JSONB, not native timestamp binds.

SQLx support is enqueue-only. `Queue` retains its sealed tokio/deadpool executor, and workers still
require a deadpool-postgres pool. Neither SeaORM nor Diesel is implemented.
Use a fresh client after rolling back contract changes, or synchronize the actual contracts again.
See the [SQLx setup and limits](https://workhorse.run/docs/sqlx) and the
[transport decision](../docs/decisions/0088-borrow-sqlx-transactions-for-rust-enqueue.md).
The runnable `rust/examples/sqlx_transaction.rs` commits an application row and task together.
After installing the schema in a disposable local development database, run it from the repository root:

```sh
WORKHORSE_DATABASE_URL=postgres://user:password@localhost/workhorse_dev pnpm rust:example:sqlx
```

## Next

- Follow the [quickstart](https://workhorse.run/docs/quickstart) and deploy
  [worker processes](https://workhorse.run/docs/worker-processes).
- Read the [compatibility policy](https://workhorse.run/docs/compatibility).
- Use the [operations guide](https://workhorse.run/docs/operations) for telemetry, health, and
  maintenance.

## Development

### Current state

The workspace in the repository-root `Cargo.toml` holds five crates: `rust/` builds the `workhorse`
package, and `rust/demo-worker`, `rust/tools/api-snapshot`, `rust/tools/connection-budget-probe`,
and `rust/tools/fast-claim-stress` stay unpublished. `workhorse` is the one crate ADR 0074
publishes.

- `Queue` in `src/queue.rs` and `Admin` in `src/admin.rs` are the ADR 0074 clients.
- `Worker` in `src/worker/` claims, runs, heartbeats, and settles tasks, and drains within a grace
  period. `src/telemetry.rs` holds its spans, metrics, and trace context.
- Every PostgreSQL call goes through the generated `src/sql_catalogue_generated.rs`. The worker's
  `LISTEN` and `UNLISTEN` are the only other statements.
- `HandlerContext` in `src/context.rs`, `src/waits.rs`, and `src/children.rs` gives a handler
  checkpoints, durable sleeps, signal and human waits, child tasks, and progress. A wait that has not
  resolved suspends the task, and the worker releases it without settling.
- `src/task_groups.rs` holds task groups (ADR 0095): the `Queue` and `Admin` calls and
  `HandlerContext::task_group`.

`Queue` follows the Python client's signatures where the ADR sketch is shorter. The policy and
budget sync methods take a namespace and a `prune` flag and return the stored rows. `cancel` takes an
optional requester, and `sync_contracts` takes the per-type contract map that the worker registers.

The `dashboard` feature compiles `src/dashboard/`. Its service embeds the browser bundle from
`rust/dashboard/`, which `pnpm dashboard-bundle:generate` writes. Its request schemas come from the
generated `src/dashboard/v1_generated.rs`, and its reads call the generated statement catalogue.
`rust/tests/dashboard_conformance.rs` runs the shared `dashboard/v1/conformance.json` fixture through
the service. `rust/tests/dashboard_http.rs` mounts it in an axum router.

The integration tests in `rust/tests/` load the shared `protocol/v1` fixtures.
[`PARITY.md`](PARITY.md) maps the durable operations to their PostgreSQL functions.

The PostgreSQL tests in `rust/tests/postgres.rs`, `rust/tests/enqueue_postgres.rs`,
`rust/tests/client_postgres.rs`, `rust/tests/admin_postgres.rs`, `rust/tests/worker_postgres.rs`,
`rust/tests/durable_postgres.rs`, `rust/tests/task_groups_postgres.rs`, and
`rust/tests/protocol_conformance.rs` exercise the real
`workhorse` adapter. Each one creates a scratch database from `DATABASE_URL_TEST`, installs
`sql/schema/current.sql`, and drops the database afterward.
The scratch database sets `synchronous_commit = off`, so a host I/O stall does not add a WAL
flush wait to each commit in a test.
`pnpm db:sweep` finds any scratch database that a failed teardown leaves behind. It skips the
scratch database of a test process that still runs, because the process holds a lock on its name.

Without `DATABASE_URL_TEST` a local `pnpm rust:test` skips those tests and prints the reason.
`pnpm rust:integration` and any run with `CI` set fail instead. A database that is set but
unreachable always fails.

`rust/tests/protocol_conformance.rs` executes every `protocol/v1` fixture through the Rust
adapters. A fixture that the Rust lane cannot pass yet belongs on
`rust/tests/conformance/expected-unsupported.json` with the Issue that owns the gap. The runner fails
when an unlisted fixture does not pass, and when a listed fixture passes. A Rust Supported cell in
`docs/parity.md` cites passing fixtures or one test function that `pnpm rust:integration` runs.
`pnpm parity:check` rejects any other evidence.

`pnpm rust:test` runs the whole workspace once with every optional feature on, and CI runs it on
every change. `pnpm rust:test:no-features` runs it with the default features, and the weekly CI
schedule runs it. `pnpm rust:integration` runs only the PostgreSQL targets.

Run the scoped checks from the repository root:

```sh
pnpm rust:format:check
pnpm rust:clippy
pnpm rust:test
pnpm rust:test:no-features
pnpm rust:integration
pnpm rust:test:sqlx
pnpm rust:package-check
pnpm rust:release-check
```

`pnpm rust:package-check` runs `cargo package` with verification. It then builds
`rust/release-consumer/main.rs` in a temporary project outside the workspace. That consumer depends
on the unpacked `.crate` archive, never on the checkout. The check fails when the archive exceeds
10 MB, or when a consumer without the `dashboard` feature resolves an HTTP crate. With
`DATABASE_URL_TEST` set, it enqueues one task into a scratch database and runs it through a
`Worker`. The check then reads back the succeeded outcome. A change to the crate's governed surface
updates the consumer in the same commit. `pnpm rust:release-check` runs the gates and then this
check. CI packages only committed files; a local run may pass `--allow-dirty`.
