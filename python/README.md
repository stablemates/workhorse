# `stablemates-workhorse`

The Python clients, worker runtimes, and dashboard host for the Workhorse durable task queue for
PostgreSQL.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="https://workhorse.run/diagrams/readme-overview-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="https://workhorse.run/diagrams/readme-overview-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="https://workhorse.run/diagrams/readme-overview-dark.png">
  <img src="https://workhorse.run/diagrams/readme-overview-light.png" width="960" alt="One protocol for your workers and your dashboard">
</picture>

An AI agent should read [the Workhorse documentation index](https://workhorse.run/llms.txt) first.

## Install

```bash
pip install stablemates-workhorse
```

The package brings Psycopg, which loads libpq from the host. Some hosts have no libpq, for example a
slim container image. On such a host, also install the binary Psycopg package, which includes libpq:

```bash
pip install stablemates-workhorse "psycopg[binary]"
```

Install the schema once, as a deployment step. The application never installs or migrates it.

```bash
workhorse-schema install
```

The package installs the `workhorse-schema` command from version 1.2.0. Version 1.1.0 and earlier
use the Node.js CLI. `python -m workhorse.schema install` runs the same command. The command reads
the schema plan that the package holds. `workhorse-schema install` and `workhorse-schema migrate`
need no Node.js. When you upgrade the package, run `workhorse-schema migrate` from the deployment
step before the new processes start. The command applies the additive migrations and stops before a
contract step. Without `--database-url`, the command reads `WORKHORSE_DATABASE_URL`, then
`DATABASE_URL`. Prefer the environment variables, because other users of the machine can read a
`--database-url` value in the process list.

The command reads `sslmode` as libpq does. With `prefer`, the default, it tries TLS first. If the
server refuses TLS, the command uses plain text. With `prefer` or `require`, it does not verify the server
certificate, unless a root certificate file exists.
The Node.js CLI reads `require` as `verify-full`. If the connection uses TLS and does not verify the
server, the command writes a warning on standard error. To verify the server, set
`sslmode=verify-full` and `sslrootcert`.

A Python deployment script can call `install_schema` and `migrate_schema` from `workhorse.schema`.
Each function takes a connection string, or a Psycopg connection in autocommit mode. If a function
cannot open a connection from a connection string, it raises `SchemaConnectionError`. Its message
is a fixed sentence without the URL. Its `driver_error` attribute holds the error of Psycopg, whose
text can quote the password. When an application enables `DEBUG` on the `psycopg` logger, Psycopg
logs the connection attempt before Workhorse sees the error, and that record can quote the password
too. Keep that logger above `DEBUG` in a process that runs the schema functions.

Only `workhorse schema status` and `workhorse schema contract` need the Node.js CLI, which needs
Node.js 22 or newer. The status command reports the schema and PostgreSQL compatibility, and the
contract command applies a contract step. That CLI also gives `schema install` and
`schema migrate`, with the same result. Pin it to the version of `stablemates-workhorse`:

```bash
npx --package @stablemates/workhorse@1.3.0 workhorse schema install
```

The two packages are released together from one commit, so the numbers match. The application
refuses a schema below its schema floor, the oldest schema version it runs against. A schema at or
above the floor is compatible while it still serves the application's protocol. A schema tool from
an older release can leave a schema below that floor.

Runtime processes verify compatibility instead of changing the schema. Call
`assert_schema_compatible(connection)` at startup. Call `assert_schema_compatible_psycopg` or
`assert_schema_compatible_asyncpg` when the application is asynchronous.

Requires Python 3.12 through 3.14 and PostgreSQL 15 through 18.

## Run one task

```python
from __future__ import annotations

import os

import psycopg
from psycopg_pool import ConnectionPool

from workhorse import Queue, Worker

database_url = os.environ["DATABASE_URL"]

with psycopg.connect(database_url) as application_connection:
    task_id = Queue(application_connection).enqueue("email.welcome", {"to": "ada@example.com"})
    application_connection.commit()

with ConnectionPool(
    database_url, min_size=3, max_size=3, kwargs={"autocommit": True}
) as worker_pool:
    worker = Worker(worker_pool).handle(
        "email.welcome",
        lambda payload, _context: {"deliveredTo": payload["to"]},
    )
    assert worker.run_once() is True  # Production worker processes call run().

print(task_id)
```

Handlers receive at-least-once delivery. Use stable provider idempotency keys around external
effects; named checkpoints prevent completed application stages from running after a later restart.

An `AsyncWorker` checkpoint operation follows asyncio cancellation. When a timeout or an
`asyncio.TaskGroup` cancels the handler's `await context.checkpoint(name, operation)`, the worker
cancels the operation and waits for its cleanup before the cancellation reaches the handler.
Cancellation before the operation returns stops the save, even when the operation catches the
cancellation and returns a value, so a later attempt runs it again. Once the operation returns, its
save may already be under way. The worker waits for that save instead of undoing it, so the handler
sees `CancelledError` while a later attempt replays the saved value. A cancelled await therefore
never proves that no checkpoint exists, and it does not undo the operation's effects on other
systems.

The operation runs on the event loop in a copy of the handler's context. It sees the handler's
context variables and current OpenTelemetry span, so its spans are children of the handler span.

## Task groups, checkpoint inputs, and single passes

- A [task group](https://workhorse.run/docs/task-groups) tracks many tasks as one unit. After the
  group is sealed and every member task is finished, Workhorse enqueues the callback tasks of the
  group. The `with queue.task_group(...)` block creates a group, adds its tasks, and seals it in one
  transaction.
- A handler can give the [input of a
  checkpoint](https://workhorse.run/docs/durable-execution#check-the-input-of-a-checkpoint). Give it
  as `context.checkpoint(name, operation, input=...)`. If a later run gives a different input, the
  call raises `CheckpointInputConflictError`, the task fails, and the operation does not run again.
  If the stored checkpoint or the call has no input, Workhorse compares nothing.
- A worker claims only the task types that it has a handler for. Thus a higher-priority task of
  another type does not stop the worker from the tasks that it can run.
- `run_once()` returns `True` only when a handler ran. It returns `False` after a pass that only
  [released the tasks that it
  claimed](https://workhorse.run/docs/workers#return-a-task-that-the-worker-cannot-run). If you call
  it in a loop, wait after `False`.

## Package boundary

This distribution provides synchronous Psycopg and asynchronous Psycopg or asyncpg clients and
workers. Application clients use caller-owned connections and transactions. Workers take a
caller-owned pool: `Worker` takes a Psycopg `ConnectionPool`, `AsyncWorker.from_psycopg` takes a
Psycopg `AsyncConnectionPool`, and `AsyncWorker.from_asyncpg` takes an asyncpg `Pool`. A worker
borrows a pool connection for each claim and lifecycle statement and returns it afterwards. Every
worker on one pool also shares one heartbeat connection and one listener connection from that pool,
so [size the pool for them](https://workhorse.run/docs/pgbouncer#budget-the-connections-that-each-worker-holds). Close the pool
after `run` returns; the worker never closes it. The clients and workers never install or migrate
the shared PostgreSQL schema. Only `workhorse.schema` and the `workhorse-schema` command do.

## Worker log records

A worker writes its log records to standard output, one JSON object on each line. These are the
records of its runs, claims, heartbeats, settlements, maintenance, and handler contexts. The format
is the same in each Workhorse SDK
([ADR 0131](https://github.com/stablemates/workhorse/blob/main/docs/decisions/0131-write-worker-log-records-to-standard-output-as-json-lines.md)).

- `WORKHORSE_LOG_LEVEL` sets the threshold of standard output: `debug`, `info`, `warn`, or `off`.
  Without a value, the worker writes its `INFO` and `WARN` records. The `Worker` constructor, which
  `AsyncWorker` also uses, raises `ValueError` for another value. The variable does not filter the
  records that go to an OpenTelemetry logger provider.
- If the application sets an OpenTelemetry logger provider, with `set_logger_provider` or with
  `OTEL_PYTHON_LOGGER_PROVIDER`, each record goes to that provider and not to standard output. The
  worker checks this for each record, so a provider that the application sets later gets the next
  record. If the provider of `OTEL_PYTHON_LOGGER_PROVIDER` fails to load, the worker writes to
  standard output for the life of the process. A child process of `os.fork` looks up the provider
  again.
- To write no record to standard output, set `WORKHORSE_LOG_LEVEL=off`, or set a provider without a
  log exporter. A process that writes data to standard output and also runs a worker must do one of
  these.
- A `Queue` or `Admin` object that the application calls, also from a handler, writes no record to
  standard output. Its records go to the provider, or nowhere.
- The worker writes each line to descriptor 1 on the thread that writes the record, under one lock
  of the process, and not through `sys.stdout`. If the reader of standard output stalls, that
  thread waits, and the heartbeat and the stop of the worker can wait with it. A non-blocking
  standard output is not supported: a line that the descriptor does not accept is lost.
- A child process of `os.fork`, of `multiprocessing` with the `fork` start method, or of a forking
  server that uses them gets its own lock and writes its own records. A `fork` call of the C
  library, which skips `os.register_at_fork`, is not supported if the child continues to run Python
  code. Such a child can deadlock.
- The enqueue records of `context.task_group.add()` are worker records. The records of a
  `Queue.add_to_task_group()` call of the application are not.

## Next

- Follow the [quickstart](https://workhorse.run/docs/quickstart) and deploy
  [worker processes](https://workhorse.run/docs/worker-processes).
- Read the [API reference](https://workhorse.run/docs/api) and
  [compatibility policy](https://workhorse.run/docs/compatibility).
- Use the [operations guide](https://workhorse.run/docs/operations) for telemetry, health, and
  maintenance.
- Browse the [repository](https://github.com/stablemates/workhorse) or report a problem in
  [GitHub issues](https://github.com/stablemates/workhorse/issues).

## License

Apache-2.0. See `LICENSE` and `NOTICE` in the package.
