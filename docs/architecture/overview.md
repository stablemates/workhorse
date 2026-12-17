# Workhorse architecture: overview

This page is part of the [Workhorse architecture reference](../architecture.md). It owns the design
objective, the system context and adapter contract, errors, and tenancy.

## Design objective

The design objective is that the dispatch cost scales with live work, not with lifetime completed
work. Schema version 1 stores:

- stable identity and the current accepted definition in `task`. A pending keyed debounce can
  replace the definition before dispatch.
- exactly one mutable `task_runtime` row only while a task is scheduled, blocked, ready, or active
- exactly one immutable `task_outcome` row after success or terminal failure
- at most one bounded mutable `task_progress` projection, separate from payload and outcome
- immutable audited `task_redrive` edges between failed sources and fresh target identities
- append-only, time-partitioned `task_event` and `attempt_history`

## System context

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/system-context-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/system-context-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/system-context-dark.png">
  <img src="../../site/public/diagrams/system-context-light.png" width="960" alt="Every component reaches the durable state through SQL functions in PostgreSQL">
</picture>

PostgreSQL is the durable authority. A worker owns a task only while the active `task_runtime` row
matches its worker ID and fence token and has not expired.

### Connections and clients

`@stablemates/workhorse` exports node-postgres `Pool` as its default connection implementation.

- `Queue`, `Admin`, and schema operations accept that pool or another `Queryable` that an adapter
  supplies.
- `Worker` accepts a `Queue` or another `WorkerQueueApi`.

### Worker processes

Workers run in dedicated processes. Each process owns:

- its adapter
- its Workers
- an optional probe-only listener
- termination signals
- bounded drain
- final resource close

Web frameworks have no part in the worker lifecycle. See
[`worker-processes.md`](../worker-processes.md) and
[ADR 0012](../decisions/0012-dedicated-worker-processes.md).

### ORM adapters

`@stablemates/workhorse-drizzle`, `@stablemates/workhorse-prisma`, `@stablemates/workhorse-typeorm`,
`@stablemates/workhorse-kysely`, and `@stablemates/workhorse-knex` convert the database objects and
transaction objects of a provider into `Queryable`.

Each adapter finds the node-postgres pool differently:

| Factory                | How it finds the pool                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createDrizzleAdapter` | Accepts the option `pool`. Without it, discovers the retained node-postgres pool through `$client`.                                                                                   |
| `createTypeOrmAdapter` | Accepts the option `pool`. Without it, discovers `dataSource.driver.master`, which TypeORM's `PostgresDriver` creates on `initialize()`. The adapter finds it at worker construction. |
| `createPrismaAdapter`  | Accepts the option `pool`.                                                                                                                                                            |
| `createKyselyAdapter`  | Accepts the option `pool`. Kysely callers can pass the pool that `PostgresDialect` uses.                                                                                              |
| `createKnexAdapter`    | Accepts the option `pool`.                                                                                                                                                            |

In the Drizzle and TypeORM adapters, the option `pool` takes precedence over the pool of the ORM
(`createProviderAdapter` uses `pool ?? connectionPool`). The Prisma, Kysely, and Knex adapters find
no pool of their own. Without `pool`, their `createWorker()` throws an error that starts with the
adapter name, for example `Kysely adapter cannot create a worker`, and states the pool step.

Each adapter exposes `queue` and `admin`. `forTransaction` and `adminForTransaction` bind the
related client to a caller-owned transaction. Neither method commits, rolls back,
disconnects, or destroys that transaction.

Each adapter closes resources only through its configured `close` callback.
`WorkhorseAdapter.close()` calls that callback once.

#### Prisma and TypeORM queryables

`prismaQueryable` sends the statement and positional values through `$queryRawUnsafe`.
`typeOrmQueryable` sends them through `query`.

Both require a row array. Both create the `QueryResult` metadata that core does not read:

- an empty `command`
- the row-array length as `rowCount`
- zero as `oid`
- an empty `fields` array

`PrismaQueryError` and `TypeOrmQueryError` keep the statement and the original `cause`. Neither
copies parameter values into the message. Their error-code searches process at most 16 queued
entries. They accept only five-character uppercase alphanumeric codes.

- `PrismaQueryError` prefers `meta.code` over Prisma's outer raw-query code.
- On Prisma 7, the search follows `meta.driverAdapterError` to the `cause` of the driver adapter
  error. That object carries the SQLSTATE as `code` for the `postgres` kind and as `originalCode`
  for the other kinds. It also carries `detail` for the `postgres` kind.

Each adapter copies the discovered code to its wrapper's `code` property. Core uses it to preserve
typed SQL conflicts.

#### Drizzle queryable

`drizzleQueryable` rebuilds the statement as a Drizzle `SQL` value. Each positional `$N` becomes
`sql.param`, and the text between parameters becomes `sql.raw`.

The scan follows PostgreSQL's lexer. A `$N` stays text inside any of these:

- a string literal
- an `E''` escape string
- a quoted identifier
- a line comment
- a nested block comment
- a dollar-quoted body
- an identifier

Comment and continuation rules:

- A line comment ends at a line feed or a carriage return.
- If whitespace that contains a newline separates two literals, the literals form one constant.
  The continuation keeps the escape rules of the first segment.
- A line comment counts as that whitespace. Thus a quote in a line comment never starts a
  continuation.
- A block comment between two literals keeps them separate.

Thus the plpgsql bodies of a schema script get to PostgreSQL with no change. If a real `$N` has no
matching value, the result is a `RangeError`.

For a parameter-free script with several statements, node-postgres returns one result per
statement. `executeDrizzle` returns the rows of the last one.

#### Kysely queryable

`kyselyQueryable` builds a `CompiledQuery.raw` from the statement and positional values. It then
calls `executeQuery` on either a `Kysely` database or `Transaction`. It maps `QueryResult.rows` into
the same synthetic node-postgres metadata as the Prisma and TypeORM queryables.

Kysely applies the `transformResult` hook of each plugin to the result of `executeQuery`. For
example, `CamelCasePlugin` renames `task_id` to `taskId` and renames each nested key of a JSON
payload. Thus `kyselyQueryable` calls `withoutPlugins()` on the executor one time, and sends each
statement through the result. That executor uses the same connection and transaction, with no
plugin. `Kysely`, `Transaction`, and `ControlledTransaction` have `withoutPlugins()` in each release
of the supported peer range, `>=0.29 <0.30`. `KyselyExecutor` declares the method as optional, so a
structural executor without it receives the statements directly. The caller's executor keeps its
plugins for the caller's own queries.

Kysely 0.29.0 to 0.29.6 give the plugin-free copy of a `ControlledTransaction` its own completion
state. Thus that copy can run a statement after the caller commits or rolls back. Before each
statement, `kyselyQueryable` reads `isCommitted` and `isRolledBack` of the caller's executor. If
either is `true`, it refuses the statement with the error that Kysely raises, wrapped in
`KyselyQueryError`.

`KyselyQueryError`:

- keeps the statement and the original `cause`
- follows at most 16 nested causes
- accepts only five-character uppercase alphanumeric codes
- copies the discovered code to its wrapper

#### Knex queryable and Objection recipe

`knexQueryable` in `@stablemates/workhorse-knex` accepts a Knex database or transaction with
`client: "pg"`. It sends each statement through
`raw(statement).options({ text: statement, values: [...values] })`. The released fixture pins Knex
3.3.0, pg 8.23.1, and Objection 3.9.6. Other versions are not certified.

Knex rewrites question marks, also those in literals, comments, dollar quotes, and JSON operators.
The native `text` option restores the SQL after that rewrite. Repeated and out-of-order `$N`
parameters keep the native PostgreSQL semantics.

The adapter rejects `postProcessResponse` at adaptation and before every execution. It accepts only
one native result with object `rows`. Result arrays from multi-statement scripts fail, and
transformed rows also fail. Custom clients and listeners that change queries are outside the
verified boundary.

Rows keep the native values and order of pg. The shared provider creates the same metadata that the
earlier sections describe. `KnexQueryError` keeps `statement`, the original `cause`, and the
SQLSTATE `code` through the shared `QueryError` implementation.

The adapter does not extract connections. It does not bypass the Knex guard against completed
transactions. Callers own transactions, savepoints, and Knex destruction. The adapter does not
validate the database of a transaction against its base executor. The Objection call
`Model.query(transaction)` uses that same Knex transaction. It needs no additional package.

Workers use compatible pg pools that are configured separately. A Knex adapter accepts an explicit
`pool` for dedicated heartbeat sessions and listener sessions. It never extracts the internal pool
of Knex. Without `pool`, `createWorker()` throws.

### What an adapter must guarantee

`typescript/core/src/adapter.ts` owns the shared implementation of every guarantee below.
`@stablemates/workhorse` exports it as `QueryError`, `rowsToQueryResult`, `attachConnectionPool`,
`createProviderQueryable`, `createProviderAdapter`, and `createWorkhorseAdapter`. If an adapter uses
them, it supplies only the way that its ORM runs a statement. If an adapter does not use them, it
must still give the same guarantees.

1. **Statement execution.**
   - `query(text, values)` sends `text` unmodified with `values` as positional parameters.
   - It returns a `QueryResult` whose `rows` preserve result order.
   - `rowsToQueryResult` sets `rowCount` to the row-array length, `command` to the empty string,
     `oid` to zero, and `fields` to an empty array. Core reads only `rows`.
   - If a provider answers with a value that is not a row array, the query fails. The result is not
     an empty result.
2. **Transaction adaptation.**
   - `forTransaction(transaction)` returns a `Queue` bound to the caller's transaction.
   - `adminForTransaction(transaction)` returns the matching `Admin`.
   - Neither client commits, rolls back, disconnects, or destroys the transaction.
   - A claim through either client requires that the transaction runs at read committed. See
     [Claim](lifecycle.md#claim).
3. **Error translation.**
   - A failed statement throws an error extending `QueryError`. The error retains `statement` and
     the original `cause`, and copies the SQLSTATE to `code`.
   - The code comes from `databaseErrorCode` in `typescript/core/src/errors.ts`. It searches
     breadth-first over `cause`, `driverError`, `meta`, and `driverAdapterError`. It visits at most
     16 objects, and it is cycle-safe.
   - It accepts only five-character uppercase alphanumeric codes. It prefers a nested SQLSTATE over
     a Prisma `P\d{4}` code that carries `meta`.
   - Core uses this code through any ORM wrapper to raise these errors:
     - `EnqueueIdempotencyConflictError` for SQLSTATE `P1001`
     - `RedriveIdempotencyConflictError` for `P1002`
     - `DependencyCycleError` for `P1003`
     - `DependencyLimitExceededError` for `P1005`
   - Messages never copy parameter values.
4. **Failures that pass through untranslated.**
   - A `QueryError` is already translated. The adapter rethrows it as-is and does not nest it
     again.
   - A `RangeError` states that the statement itself is malformed. It has a placeholder with no
     matching value. That is an error of the caller, not of the database.
5. **Connection pool.**
   - An adapter gives workers a node-postgres pool through `attachConnectionPool`. It stores the
     pool, or a function that finds the pool, on the queryable under an internal symbol.
   - A value counts as a pool only if it has `connect()`. `options.max` gives its capacity.
   - The pool object is the sharing identity. Queryables built from one pool share one listener and
     one heartbeat connection.
   - Transaction queryables never carry a pool, because that session ends.
   - A TypeScript worker with the dedicated heartbeat connection also runs its claim statements on
     this pool, so that it reads its claim gate after the borrow
     ([Heartbeat readiness](lifecycle.md#heartbeat-readiness)).
   - Without a pool, the `Worker` constructor throws. A worker needs a pool with a known
     `options.max` of at least 3.
   - `connectionPoolOf(database)` resolves that pool for any caller. `@stablemates/workhorse`
     exports it with its `ConnectionPool` type. It checks in this order:
     1. an attached pool, calling the function when the adapter attached one
     2. the queryable itself, when it has `connect()`
     3. otherwise `undefined`
   - With the function form, TypeORM can attach the pool of its driver before the data source
     connects. Thus a caller resolves the pool at use, not once.
6. **Resource ownership.**
   - An adapter closes nothing it did not create.
   - `WorkhorseAdapter.close()` calls the configured `close` callback at most once, for any number
     of calls.

### Connection poolers

Every production statement is self-contained. No code path changes a session setting, holds a
cursor, or takes a session-level advisory lock. Two code paths set transaction-local values only:
a migration step takes its lock behind `SET LOCAL lock_timeout`, and a heartbeat round sets its
timeouts with `set_config(..., true)`. Those values end with the transaction. Thus
`pool_mode = transaction` serves every queue operation, if one condition is true. The driver must
send no named prepared statement, or the pooler must keep the prepared statements of each client
across its transactions. [Prepared statements](#prepared-statements) gives the condition for each
SDK.

Two kinds of session state are the other exceptions. `integration-pooling.test.ts` runs each pooler
and pool mode as a separate lane to prove the boundary. Only the TypeScript CI lanes run a pooler.
No CI lane runs a pooler with the other six SDKs.

#### `LISTEN` notifications

`LISTEN workhorse_tasks` is session state. The table gives the behavior of each pooler:

| Pooler and mode               | Behavior                                                                                                                                                                                                                                                              |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PgBouncer session mode        | Delivers `NOTIFY` normally.                                                                                                                                                                                                                                           |
| PgBouncer in transaction mode | Accepts `LISTEN`, returns success, and then releases the server connection. The pooler never delivers a notification, and no error gets to `onNotificationError`. The subscription reports that it listens, while the `Worker.run()` fallback poll does the dispatch. |
| PgCat, either pool mode       | Relays a buffered notification only with the next query result of the client. Thus an idle `LISTEN`ing worker gets no notification.                                                                                                                                   |

To restore wake hints, use a worker pool that connects to PostgreSQL without those poolers. An
example is the `pool` of an adapter. A worker always needs a pool, so a `Queue` whose queryable has no
`connect()` and no attached pool cannot create a worker.

#### Advisory locks

Session advisory locks (`pg_advisory_lock`, `pg_advisory_unlock`, `pg_try_advisory_lock`) stay
with the server session that ran them. They continue after the client checkout ends. Under
transaction pooling, a second client can acquire a key that the first client holds. Also, grants
leak onto pooled backends.

Every Workhorse advisory lock is transaction-scoped (`pg_advisory_xact_lock`,
`pg_try_advisory_xact_lock`, `pg_advisory_xact_lock_shared`). This includes the schema-migration
lock. No production path is affected. The session forms exist only in test harnesses.

#### Prepared statements

A named prepared statement is a statement that a server session parses one time and keeps under a
name. It stays on that server session. In transaction mode, the next transaction of the client can
run on another server session, which does not have the name. PostgreSQL then refuses the statement,
for example with SQLSTATE `26000`, and the transaction fails. Thus a named statement works in
transaction mode only if the pooler keeps the prepared statements of a client across its
transactions. [ADR 0077](../decisions/0077-add-a-fast-task-tier-that-records-one-outcome-row-per-task.md)
records that PgCat, and PgBouncer without prepared-statement support, do not.

| SDK             | Driver                                                                                  | Named statements that the SDK sends                                                                                                                                                                                                                      | Condition for transaction mode                                                                                                                         |
| --------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| TypeScript      | node-postgres (`pg`)                                                                    | None. The SDK gives no statement `name`, so node-postgres sends the unnamed statement.                                                                                                                                                                   | None. The CI lanes run this case.                                                                                                                      |
| Python, psycopg | psycopg 3                                                                               | Queue statements keep the `prepare_threshold` of the connection. With the psycopg default of 5, psycopg prepares a statement under a name after five executions. A heartbeat round sends its statements with `prepare=False`.                            | Set `prepare_threshold=None` on each connection of the pool, or use a pooler that keeps prepared statements.                                           |
| Python, asyncpg | asyncpg                                                                                 | While `statement_cache_size` is above 0 (the asyncpg default is 100), asyncpg names each statement that it caches. It also names the heartbeat statements that `AsyncpgExecutor.prepare` prepares.                                                       | Set `statement_cache_size=0` on the pool, or use a pooler that keeps prepared statements. With 0, asyncpg sends only the unnamed statement.            |
| Go              | pgx v5                                                                                  | The pgx default `default_query_exec_mode`, `cache_statement`, names each statement. The heartbeat connection also prepares `heartbeat_pool_v1` and the settings statement under names, in every exec mode.                                               | The pooler must keep prepared statements. A different exec mode does not change the heartbeat statements.                                              |
| Rust            | tokio-postgres, through deadpool-postgres. SQLx 0.8.6 for the `sqlx` enqueue transport. | tokio-postgres prepares each statement under a name before it runs it, and the heartbeat keeps `heartbeat_pool_v1` through `prepare_cached`. SQLx names each query of the transport, because the transport keeps the SQLx default of a persistent query. | The pooler must keep prepared statements. The SDK uses no driver call that sends the unnamed statement, so no setting of the application changes this. |
| Ruby            | pg                                                                                      | None. `exec_params` and `send_query_params` send the unnamed statement.                                                                                                                                                                                  | None.                                                                                                                                                  |
| JVM             | PgJDBC                                                                                  | After `prepareThreshold` executions of one statement (the PgJDBC default is 5), PgJDBC uses a named server-side statement.                                                                                                                               | Set `prepareThreshold=0` on the connection, or use a pooler that keeps prepared statements. With 0, PgJDBC sends each statement as unnamed.            |
| .NET            | Npgsql                                                                                  | None by default. The SDK prepares no statement. Npgsql prepares statements automatically only when `Max Auto Prepare` is above 0, and its default is 0.                                                                                                  | Keep `Max Auto Prepare` at 0, or use a pooler that keeps prepared statements.                                                                          |

The conditions come from the SDK source and the driver documentation. No CI lane runs a pooler
with an SDK other than TypeScript, so no test proves them.

#### Heartbeat connection

The reserved heartbeat connection of the TypeScript worker holds no session state. It runs only
`heartbeat_pool_v1`, one transaction for the rounds of the workers that share it
([Pool renewal](lifecycle.md#pool-renewal)). Each round has one deadline on the client,
and transaction-local server timeouts that end the heartbeat by the same deadline
([Heartbeat round deadline](lifecycle.md#heartbeat-round-deadline)). It works in every pool mode.

#### Connection budgets per language

Every SDK follows one connection budget rule (ADR 0071, SM-1565). The workers on one pool identity
share one listener connection and one heartbeat connection. A pool identity is the key that an SDK
uses to find the workers that share one pool. Before handlers and cohorts take connections, a pool
identity thus holds 2 connections, for any number of workers. The Rust listener connection is
outside the pool. A Rust pool thus holds 1 connection, and the server or the pooler must accept 1
more client.

For example, 4 workers on one pool of 20 leave 18 pooled connections for claims and handlers. In
Rust, 19 pooled connections remain, and the Rust workers open 1 more connection outside the pool.

| Language   | Pool identity                                                                                            | Listener connection                                                                                                                                                                              | Heartbeat connection                                                                                                                                           |
| ---------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript | The pool object that `connectionPoolOf` returns, such as a node-postgres `Pool`.                         | One `TaskNotificationHub` per pool in `notifications.ts`, holding one pooled connection. A worker always has a pool of at least 3, so the hub always starts.                                     | One shared heartbeat connection per pool in `heartbeat-connection.ts`. The last holder returns it to the pool.                                                 |
| Go         | The `*pgxpool.Pool` object.                                                                              | One `taskNotificationHub` per `*pgxpool.Pool`. None under `PollingOnly`.                                                                                                                         | `holdHeartbeatConnection` holds the shared heartbeat connection. When the last holder releases it, `closeAndRemove` closes it and removes it from the pool.    |
| Ruby       | The pool object, by identity.                                                                            | One `Worker::Listener.shared(pool)` per pool object, holding one pool connection. None under `polling_only`.                                                                                     | One `Worker::Heartbeat.dedicated(pool)` per pool object, held while any worker on it runs or a lease on it remains. Then the heartbeat returns it to the pool. |
| Python     | The pool object, in a weak registry, in each of three domains: psycopg sync, psycopg async, and asyncpg. | One `PoolHub` listener per pool object, holding one pool connection.                                                                                                                             | One `HeartbeatReservation` per pool object, in the same `PoolHub`. When the last worker leaves, the reservation gives the connection back to the pool.         |
| Rust       | The address that `Pool::manager()` returns, so clones of one pool share.                                 | One `shared::SharedListener` per pool identity, opened by `notifications::listen` from `WorkerOptions::listen_config`, outside the pool. None under `polling_only` or without a `listen_config`. | One `shared::HeartbeatConnection` per pool identity, from the pool. When the last run stops, the connection goes back to the pool.                             |
| JVM        | The `DataSource` object, by reference identity, never by `equals`.                                       | One `Listener.shared(dataSource)` per `DataSource` object, held while any worker runs. None under `pollingOnly(true)` or `runOnce`.                                                              | One `Heartbeat.dedicated(dataSource)` per `DataSource`, held while a worker or a task runs. Then the heartbeat returns it to the pool.                         |
| .NET       | The exact `NpgsqlDataSource` reference, in a `ConditionalWeakTable`.                                     | One `Listener.Shared(dataSource)` per `NpgsqlDataSource`, holding one pool connection while any worker subscribes. None under `PollingOnly` or `RunOnceAsync`.                                   | One `Heartbeat.Shared(dataSource)` per `NpgsqlDataSource`, held while a worker holds a reservation or a task runs. Then the heartbeat returns it to the pool.  |

Python keeps the three domains apart, also when two pools reach one database
([Schema and SQL protocol: Shared pool connections](schema-and-protocol.md#shared-pool-connections)).
Two Rust pools that the caller builds separately do not share. If two Rust workers on one pool give
different `listen_config` values, the second worker refuses to start.

On the JVM, a wrapper of a `DataSource` is a different `DataSource`. A wrapper is thus a pool
identity of its own, with its own listener connection and its own heartbeat connection. One worker
on a wrapper and one worker on its delegate hold 4 reserved connections of one physical pool. The
worker does not unwrap a `DataSource`, because wrappers can nest
([Schema and SQL protocol: JVM connections](schema-and-protocol.md#jvm-connections)).

In .NET, the `ConditionalWeakTable` compares data sources by reference and does not keep a data
source alive. Two `NpgsqlDataSource` objects are thus two pool identities
([Schema and SQL protocol: .NET connections](schema-and-protocol.md#net-connections)).

A failed heartbeat round that loses its connection does not return that connection to the pool.
The heartbeat discards it and asks the pool for a replacement.

##### Rules for the dedicated heartbeat connection

These rules apply to every worker on a Workhorse pool. 0.11.0 removed the heartbeat opt-out from
every SDK (ADR 0071, amendment of 2026-10-28), so every such worker reserves the dedicated heartbeat
connection. A TypeScript `WorkerQueueApi` that is not a `Queue` is the only exception: it chooses
its own transport, so the worker has no pool to check.

1. **Minimum pool.** Where the pool reports its maximum size, a pool identity needs at least 3
   connections. They are the listener connection, the heartbeat connection, and one statement. In
   Rust, the listener connection is outside the pool, so the 3 pool connections are the heartbeat
   connection and two statement connections (ADR 0074). A
   worker on a smaller pool fails at construction. TypeScript, Python, and Ruby also refuse a pool
   whose size is unknown. The error names the size that the worker found, the size that it needs,
   and the next step. A `DataSource` reports no size. If the caller declares the size with `poolMaxSize`,
   the JVM worker refuses a declared size below 3 when it builds. Otherwise, the JVM worker relies
   on the startup check in rule 2.
   The .NET worker reads `Max Pool Size` from the connection string of its `NpgsqlDataSource`. If
   the connection string sets `Pooling=false`, the size is unknown, and the .NET worker relies on
   the startup check in rule 2.
2. **Startup check.** The startup budget is the larger of the heartbeat interval and 5 s. One
   deadline bounds both steps, in this order:
   1. The worker reserves the heartbeat connection. A worker on a pool whose heartbeat connection
      another worker already holds uses that connection.
   2. The worker borrows one ordinary connection, runs the compatibility query on it, and returns
      it at once.

   If a step does not end within the budget, the worker refuses to start. The error describes the
   pool and names the budget. The listener is best effort and is not part of the
   check. The JVM and .NET workers wait for the listener between the two steps, and that wait does
   not count against the budget. The other SDKs do not wait for the listener at startup. The check
   proves only the headroom of the pool at that moment.

3. **Claim gate.** While the pool identity holds no usable heartbeat connection, no worker on it
   claims a task. The worker reads the gate again immediately before each attempt of a claim
   statement, a deadlock resend included. A fast-tier completion then runs with a claim limit of 0,
   so it settles its task and claims nothing. A failed renewal or a busy lease does not close the
   gate.
4. **Replacement.** The heartbeat asks for a replacement at once, also when no worker holds an
   active task. It retries after a backoff that grows to at most the heartbeat interval. In Python,
   a random factor from 0.9 to 1.1 multiplies each wait, and the cap applies after that factor. When
   the replacement is ready, each worker on the pool identity claims at once and does not wait for
   its next poll.

Workhorse borrows a pool connection for each statement. It does not reserve a connection for each
running handler. For handlers that run their statements on the same pool, the docs recommend a
starting pool of 3 connections plus the total concurrency of the workers on the pool identity. Then
every handler and the next claim can run a statement at the same time. For example, one worker with
concurrency 8 gets a pool of 11. In Rust, the listener connection is outside the pool, so a pool of
2 plus the total concurrency gives the same headroom.

Routines, registration writes, expiry requests, and application queries can use the pool at the
same time as the handlers. Thus the recommended size gives headroom, but statements can still wait
for a free connection. A smaller pool also works, with more waits. No SDK checks this
recommendation.

Some handlers run their statements on their own connections, such as Django ORM connections or a
TypeScript adapter whose statements use another transport. Budget those connections separately.
The worker pool can then be smaller, but never below the minimum of 3 in rule 1.

Each SDK sets the pool size through the setting of its pool library. Several library defaults are
smaller than the recommendation for a worker with concurrency 8, so set the size explicitly.

| SDK            | Pool and setting                                                   | Library default                 |
| -------------- | ------------------------------------------------------------------ | ------------------------------- |
| TypeScript     | node-postgres `Pool`, `max`                                        | 10                              |
| Python psycopg | `ConnectionPool` or `AsyncConnectionPool`, `max_size`              | `min_size`, which defaults to 4 |
| Python asyncpg | `asyncpg.create_pool`, `max_size`                                  | 10                              |
| Go             | `pgxpool.Config.MaxConns`, or `pool_max_conns` in the URL          | 4 or the CPU count, the larger  |
| Rust           | deadpool `PoolBuilder::max_size`                                   | 2 × the CPU count               |
| Ruby           | `ConnectionPool.new(size:)`                                        | 5                               |
| JVM            | HikariCP `maximumPoolSize`. Give the same value to `poolMaxSize`.  | 10                              |
| .NET           | `Max Pool Size` in the connection string of the `NpgsqlDataSource` | 100                             |

##### Polling warnings

A worker never polls because its pool is small. A worker on a pool below 3, or on a pool of
unknown size, fails at construction. Two pools are the exceptions: a JVM `DataSource` with no
declared `poolMaxSize`, and a .NET data source with `Pooling=false`. The startup check in rule 2 is
their guard. Before 0.11.0, a worker under the heartbeat opt-out polled on
such a pool (SM-1585). A worker still polls when the caller asks for it, or while its listener does
not listen yet.

A run without a notification subscription logs `workhorse.worker.polling_only` once, at warn severity, after
`workhorse.worker.started`. The seven SDKs use one rule. If a continuous run starts with no
notification subscription, or under the polling-only option of the SDK, the worker logs the event at
once. If a continuous run has a notification subscription, the worker waits up to a 5,000 ms
startup grace period for `LISTEN` to succeed. If the listener is still not listening after 5,000 ms,
the worker logs `workhorse.worker.polling_only` once for that outage. If the listener drops or stops
after it connected, the worker logs `workhorse.worker.polling_only` at once, once for each
disconnect. A one-pass run and a listener close during shutdown log nothing. The body is "Worker has
no notification listener and dispatches by polling". The record carries `workhorse.worker.id`,
`workhorse.worker.queues`, and `workhorse.worker.pool_max_size`, the size that the worker found or
`unknown`. The .NET record uses the same keys.

With a Workhorse `Queue`, the TypeScript pool always has room for the listener, so the TypeScript
event comes from a custom `WorkerQueueApi` that returns no subscription. Go also logs "PostgreSQL
notification listener unavailable; worker is using polling" when its listener fails after the
start.

The JVM worker trusts a declared `poolMaxSize`. If an operator makes the pool smaller than the
declared size, the readiness check proves only the headroom at the start of the run.

| Language   | Refusal of a small pool                                                                                          | Refusal at startup                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| TypeScript | The `Worker` constructor throws when the pool is missing, its size is unknown, or it is below 3.                 | `Worker.run()` rejects.                                       |
| Go         | `NewWorker` returns an error when `MaxConns` is below 3.                                                         | `Run` and `RunOnce` return an error.                          |
| Python     | `ValueError` when the capacity is unknown or below 3.                                                            | `TimeoutError`                                                |
| Ruby       | `ArgumentError` unless the pool `size` is an `Integer` of at least 3.                                            | `WorkerStartupError`                                          |
| Rust       | `Worker::new` returns `Error::InvalidArgument` when `max_size` is below 3.                                       | `run` returns an error.                                       |
| JVM        | `IllegalArgumentException` from `build()` when `poolMaxSize` is below 3. Otherwise none.                         | `WorkhorseException`                                          |
| .NET       | The `Worker` constructor throws `ArgumentException` when `Max Pool Size` is below 3. With `Pooling=false`, none. | `RunAsync` and `RunOnceAsync` throw `WorkerStartupException`. |

The error text at construction differs between SDKs. TypeScript has its own wording. The other six
SDKs use one wording, and Go and Rust write it as one lowercase sentence:

- TypeScript: "Worker cannot reserve a dedicated heartbeat connection: {problem}. Give the queue a
  node-postgres pool with a maximum size (max) of at least 3: the listener, the heartbeat
  connection, and one statement." The `{problem}` is "the pool allows N connection(s) and needs at
  least 3", "the pool reports no maximum size and needs a known size of at least 3", or "the
  queue's database has no connect() and no attached pool, and a worker needs a pool of at least 3
  connections".
- Python, Ruby, the JVM, and .NET: "Worker needs a pool with a known maximum size of at least 3
  connections (found N). Give the worker a pool with a maximum size of at least 3." Python and Ruby
  write `unknown` for N when the pool reports no size.
- Go and Rust: "worker needs a pool with a known maximum size of at least 3 connections (found N);
  give the worker a pool with a maximum size of at least 3".

A caller that still gives the removed opt-out gets a compile failure in Go, Rust, the JVM, and .NET.
TypeScript, Python, and Ruby raise an error that names the removal, and so do the Spring Boot
starter property and the `Workhorse.Hosting` configuration key. The SDK changelogs name each
removed option.

Other sections give the heartbeat connection, the gate, and the backoff of each SDK in detail:

- [Task lifecycle: Heartbeat readiness](lifecycle.md#heartbeat-readiness) for TypeScript, Go, Ruby,
  and Rust.
- [Schema and SQL protocol: Shared pool connections](schema-and-protocol.md#shared-pool-connections)
  for Python.
- [Schema and SQL protocol: JVM connections](schema-and-protocol.md#jvm-connections) for the JVM.
- [Schema and SQL protocol: .NET connections](schema-and-protocol.md#net-connections) for .NET.

#### Schema operations

Schema operations run under transaction pooling.

- `installSchema` sends `schema.sql` as one multi-statement simple query.
- Each migration step is one `BEGIN`…`COMMIT` script. It takes its transaction-scoped lock behind
  `SET LOCAL lock_timeout`.

### Queue module seams

`Queue` is the application and worker facade. `Admin` is the operator facade. Both constructors
call `createQueueModuleContext` and `createQueueModules`. `typescript/core/src/index.ts` exports
neither factory. Thus both clients share modules and do not expose the module graph.

`createQueueModuleContext` returns an immutable `QueueModuleContext`. The context contains the
`Queryable`, the default queue name, and the validated `QueueOptions`. Every internal module extends
`QueueModule`. `QueueModule` keeps the context for relocated behavior.

`createQueueModules` constructs nine receivers:

- `EnqueueContractsModule`
- `ClaimLeaseFenceModule`
- `CheckpointsProgressWaitsModule`
- `QueueAdministrationModule`
- `WorkerRegistryModule`
- `RetentionMaintenanceModule`
- `CronSchedulesModule`
- `OperatorReadsModule`
- `ChildTasksModule`, for fenced child creation and joining

#### `EnqueueContractsModule`

- `EnqueueContractsModule.enqueue` and `enqueueMany` own enqueue serialization, tracing,
  telemetry, and `P1001` conflict translation.
- `taskAcceptance` selects and validates the current payload contract for direct enqueue and
  schedule synchronization.
- `validateResult` validates completion against the contract version accepted by the claimed task.
- `validateQueueOptions` checks contract configuration before `Queue` creates the immutable module
  context.

`Queue.enqueue`, `enqueueMany`, `syncSchedules`, and `complete` delegate these operations without
changing their public signatures. `typescript/core/src/queue.ts` still re-exports the four public
error classes.

#### `ClaimLeaseFenceModule`

`ClaimLeaseFenceModule` owns `cancel`, `claim`, `heartbeat`, `heartbeatStatus`, `expireOwned`,
`acknowledgeCancel`, `complete`, `fail`, and `recoverExpired`. `Queue` delegates without changing
its public signatures.

- `FencedLease` converts a `ClaimedTask` and worker ID into the exact task ID, worker ID, and
  decimal fence token tuple. Every owned SQL transition in that module uses that tuple.
- `complete` calls the result-contract validation of the enqueue module before the fenced
  transition.
- `recordRecoveryTelemetry` stays shared with `Queue.tick`. `Queue.tick` reports the same recovery
  counters from the combined maintenance function.
- `rowTimestamp` and `nullableRowTimestamp` own PostgreSQL timestamp mapping for this module and
  for the row mappers that remain in `Queue`.

#### `Admin` and operator reads

`Admin` delegates these operations to those modules:

- task lookup, listing, and timelines
- dead letters, redrive, and lineage
- checkpoint and wait reads
- worker inspection
- queue controls

`Queue` does not expose those operator methods.

`OperatorReadsModule.validateTaskListQuery` and `validateTaskTimelineQuery` use
`validateTaskListQuery`, `validateTaskTimelineCursor`, and `validatePageLimit` from
`typescript/core/src/queue/filter-cursor.ts`. The validators enforce the limits exported as
`MAX_TASK_QUERY_PAGE_SIZE`, `MAX_TASK_QUERY_PAYLOAD_BYTES`, and `MAX_TASK_QUERY_REDACT_KEYS`.

### Python and Go admin clients

The Python package exports `Admin` over a caller-owned Psycopg connection. It exports `AsyncAdmin`
through `from_psycopg` or `from_asyncpg`. Both clients expose these methods:

- tasks: `list_tasks`, `get_task`, `get_task_timeline`
- dead letters: `list_dead_letters`, `redrive`, `redrive_many`
- checkpoints and progress: `get_checkpoint`, `list_checkpoints`, `get_progress`
- waits: `get_wait`, `list_waits`, `list_signal_waits`, `list_human_waits`
- workers: `list_workers`, `set_worker_paused`
- queues: `pause_queue`, `resume_queue`, `purge_queue`

`AdminAudit` carries `actor`, `reason`, and `request_id`. Every method uses the same versioned SQL
and row mappers for Psycopg and asyncpg. Neither client commits, rolls back, or closes the caller's
connection.

The Python dashboard backend creates `Admin` from its existing `SyncExecutor`. Thus shared wait
reads and audited queue or worker controls use the public client. They do not use a SQL path that
only the dashboard has.

The Go module exports `NewAdmin(Executor)` beside `NewQueue`. `Admin` uses the caller-owned pgx or
`database/sql` executor. It checks schema compatibility for every operation. It maps the same
versioned protocols:

- task, timeline, and dead-letter reads
- checkpoint, wait, and worker reads
- redrive
- queue pause, queue resume, and queue purge

`AdminAudit` carries `Actor`, `Reason`, and `RequestID` for every mutation. `go/dashboard`
constructs one `Admin` and sends queue and worker controls through it.

### Operator dashboard

The operator dashboard is a separate boundary from the worker fleet. It is a framework-neutral
request host. It reads everything it shows from PostgreSQL, including worker identity, runtime
state, and policy provenance. Thus a caller can mount it in a process that runs no workers.

- Mounting requires only a database connection.
- Policy mutation additionally requires `operator.mode
  === "writable"` and a `DashboardSettingsController`.
- Every call that mutates a policy carries an actor, a reason, a request ID, and an occurrence time
  that the server assigns.

#### Workspaces

`createDashboardHost` accepts exactly one of `database` and `workspaces`.

`workspaces` maps a name to `DashboardWorkspaceOptions`. Each entry carries its own `Queryable` and
optional overrides for:

- `environment`
- `configuredWorkers`
- `maintenanceLoops`
- `operator`
- the five controllers
- `projectDurability`

If an entry omits an override, the host-level option applies.

`DashboardWorkspaceOptions.databaseHost` and `DashboardWorkspaceOptions.databaseName` are optional
labels for display only. They give the host and the name of the backing database. The dashboard
host never derives them from the connection, because a `Queryable` carries no address.

The demo derives its labels from `DATABASE_URL_PRIMARY` and `DATABASE_URL_SECONDARY`:

- `demoDatabaseHostLabel` gives `hostname[:port]`, or the `host` query parameter when the URL names
  no network host.
- `demoDatabaseNameLabel` gives the URL path without its leading slash.

#### Workspace routing

Each workspace gets its own `Admin`, `Queue`, schema-compatibility probe, and RPC context.

- A workspace mounts at `{path}/{name}`, with its endpoint at `{path}/{name}/rpc`.
- The mount path answers a 302 redirect to `{path}/{defaultWorkspace}/tasks`. `defaultWorkspace`
  defaults to the first configured workspace.
- If the first segment names no workspace, the response is 404.
- A workspace name matches `/^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/i`. It is never `rpc`,
  `assets`, `login`, or `logout`.
- `authorize(request, workspace)` receives the resolved workspace name. It receives null in
  single-workspace mode and outside every workspace.
- Single-admin authentication stays host-wide at `{path}/login` and `{path}/logout`.

#### Workspace switcher

`DashboardRuntimeConfig` carries two fields so that the browser renders its switcher:

- `workspaces`: one `{ name, url, databaseHost?, databaseName? }` for each workspace that
  `authorize(request, workspace)` grants for this request. The database labels appear only when
  configured.
- `workspace`: the rendered one.

In single-workspace mode, the two fields are `[]` and `null`. The switcher menu shows
`databaseHost` and `databaseName` joined by `·` as a dimmed line under the workspace name.

#### Standalone entry point

The standalone entry point accepts `DashboardStandaloneTarget<Database>`. That is either a bare
database or `{ workspaces, defaultWorkspace }`.

`workhorse dashboard` builds one from two sources:

- repeatable `--workspace <name=url>` flags
- a `--config` JSON file whose entries state `url` or `urlEnv`

## Errors

### Error hierarchy

Every error that Workhorse raises on purpose extends `WorkhorseError`
(`typescript/core/src/errors.ts`). `WorkhorseError` extends `Error`, and each subclass sets `name`.

`instanceof WorkhorseError` therefore means "Workhorse rejected this call", not "this call failed".
These errors propagate with no change and do not carry the base:

- a PostgreSQL error
- a handler's own throw
- a driver connection failure

The exported subclasses include:

- `DependencyCycleError` and `DependencyLimitExceededError`, for dependency graph rejection
- `SchemaCompatibilityError`, for a startup refusal. Its `code` is a `SchemaCompatibilityCode`. Its
  `installedVersion` and `expectedVersion` name the two versions that disagree.

`typescript/core/src/index.ts` is the complete export inventory.

### Reading database error codes

An ORM can wrap a PostgreSQL failure. To recognize the failure, the code reads through each
wrapper.

- `databaseErrorCode(error)` returns the SQLSTATE.
- `databaseErrorDetails(error)` returns every `DETAIL` string along the chain.

Both walk breadth-first over `cause`, `driverError`, `meta`, and `driverAdapterError`. Both visit
at most 16 objects. Both record visited objects. Thus the walk stops on a cyclic `cause`.

A candidate SQLSTATE is the `code` of an object. If an object has no `code`, its `originalCode` is
the candidate, because a Prisma 7 driver adapter reports most SQLSTATEs there. A candidate SQLSTATE
must match `/^[0-9A-Z]{5}$/`. If an object carries `meta` and a Prisma code
that matches `/^P\d{4}$/`, the walk holds back that code. The walk returns it only when no nested
object supplies a real SQLSTATE. Prisma reports `P2010` on the same field and keeps the true
SQLSTATE under `meta`.

### SQLSTATE registry

Workhorse owns the following SQLSTATE registry. `schema-sqlstates.test.ts` scans every declaration
and fails if a code gains an unregistered meaning.

| SQLSTATE | Meaning                              | TypeScript result                                           |
| -------- | ------------------------------------ | ----------------------------------------------------------- |
| `P1001`  | Enqueue idempotency conflict         | `EnqueueIdempotencyConflictError`                           |
| `P1002`  | Redrive idempotency conflict         | `RedriveIdempotencyConflictError`                           |
| `P1003`  | Dependency cycle                     | `DependencyCycleError`                                      |
| `P1004`  | Child creation lost the parent lease | SQL changes it to the `stale` status of the child operation |
| `P1005`  | Dependency graph bound exceeded      | `DependencyLimitExceededError`                              |
| `P1006`  | Purge idempotency conflict           | `PurgeIdempotencyConflictError`                             |
| `P1007`  | Fast-tier queue rejects a feature    | `FastTierUnsupportedError`                                  |
| `P1008`  | Task group does not accept tasks     | `TaskGroupClosedError`                                      |
| `P1009`  | Task group member limit exceeded     | `TaskGroupLimitExceededError`                               |
| `P1010`  | Task group membership conflict       | `TaskGroupMembershipConflictError`                          |

`Queue` decodes the diagnostics of each exposed error from `DETAIL`.
[Rejected features and `P1007`](fast-tier.md#rejected-features-and-p1007) lists every feature text
and the matching Python, Go, Rust, and .NET errors.

If a payload fails shape validation, Workhorse discards it and uses sanitized placeholder details.
Workhorse does not propagate that payload. `DETAIL` is diagnostic text that an operator or an ORM
can also write.

### Errors in a caller's transaction

An enqueue through a caller's transaction runs its statements in that transaction. If PostgreSQL
raises an error for a statement, PostgreSQL aborts the transaction. Each later statement then fails
with SQLSTATE `25P02`, and PostgreSQL answers `COMMIT` with `ROLLBACK`. Thus the caller's own rows
in that transaction are not saved, also when the caller catches the error.

These enqueue errors come from a statement that PostgreSQL refused, so they abort the caller's
transaction:

- `EnqueueIdempotencyConflictError`, `DependencyCycleError`, `DependencyLimitExceededError`, and
  each other error of the SQLSTATE registry
- a `QueryError` of a provider adapter, for example `KyselyQueryError`, when PostgreSQL refused its
  statement. A driver or an ORM hook can also raise a `QueryError` after a successful statement.
  Then the transaction stays usable.

A TypeScript `Queue` raises these errors itself, after no statement or after successful statements
only. They abort nothing:

- `TypeError` and `RangeError` from `validateEnqueueOptions` and `validateEnqueueBatch` in
  `typescript/core/src/queue/enqueue-contracts.ts`. They check the options and the batch size before
  the compatibility check, so they send no statement.
- `TaskContractValidationError` and `TaskValueSizeLimitError`. The client validates the payload
  before it sends the enqueue statement. Before that, it can run the compatibility check and read
  the current contract. If `enqueue_many_v1` answers `contract_mismatch`, PostgreSQL wrote nothing.
  The client then reads the current contract and validates the payload again.
- `SchemaCompatibilityError`, when the compatibility query succeeded or the queue reuses an earlier
  answer. If that query failed in PostgreSQL, for example because the schema is not installed, the
  transaction is aborted. The `code` does not tell the two cases apart: `schema-not-installed` also
  comes from an empty version table.

An empty batch sends no statement and returns an empty array.

The provider transaction call reports the abort differently. The adapter conformance test
`loses the business row when the callback catches an enqueue conflict` pins each one at the
versions that the suite installs. The Knex, Drizzle, Prisma, and TypeORM transaction calls resolve
with no error. The Kysely `transaction().execute()` call rejects from Kysely 0.29.8, because Kysely
then checks the answer to `COMMIT`. Kysely 0.29.0 to 0.29.7 resolve it with no error.

### Missing rows

`expectOneRow(result, source)` takes the single row that a statement returns by definition. If the
result is empty, it throws `MissingRowError` with the name `source`.

If a set-returning function declares one row and returns an empty result, the installed schema and
this client disagree.

## Tenancy

Workhorse has no tenant object. It documents two tiers. [ADR
0069](../decisions/0069-isolate-tenants-by-database-and-carry-tenant-identity-as-task-metadata.md)
records the decision.

### Isolated tenancy

_Isolated tenancy_ installs the schema into one database per tenant. PostgreSQL enforces the
boundary.

- Every table, policy, budget, schedule, retention window, and dashboard session is separate,
  because each tenant has a separate database.
- Each database runs `workhorse schema migrate` independently.
- Each `Worker` binds to one database.

### Shared tenancy

_Shared tenancy_ carries the tenant on three task fields that already exist:

| Field                                    | Bounds                                                           | Role                                                                                                                                                                                                                                                                            |
| ---------------------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task.concurrency_key`                   | 1 through 256 UTF-8 bytes, queue-scoped                          | `concurrency_policy.max_active_per_key` and the `rate_limit_policy` per-key bucket give the tenant fair share inside one queue.                                                                                                                                                 |
| `task.budget_name`                       | 1 through 256 UTF-8 bytes                                        | One `budget` row per tenant limits the active tasks or the start rate of that tenant across every queue. `sync_budgets_v1` accepts at most 10,000 definitions per call. On the benchmark host, one budget per tenant is a deployment cost of about 130 microseconds per tenant. |
| One `tenant:<id>` element of `task.tags` | `task.tags` holds at most 20 tags of at most 100 characters each | `task_tags_gin_idx` serves the `&&` and `@>` filters in `list_dead_letters_v1`, `redrive_many_v1`, `dashboard_tasks_v1`, `dashboard_tasks_cursor_v1`, and `dashboard_activity_v1`. The dashboard wire validator accepts at most 20 selected tags.                               |

What shared tenancy does not scope:

- `schedule_definition` retains `concurrency_key` and carries neither tags nor a budget.
- `namespace` on schedules, policies, and budgets identifies the owning deployment, not a tenant.
- `retention_policy` is a singleton, so retention windows are per installation.
- Metric attributes never include a key or tag.
- Spans carry `workhorse.task.id` and `workhorse.task.type` rather than the key or tags.
- No function scopes a read or an operator action to a tenant. Tag filters narrow a result, but
  they do not enforce a boundary.

### Admission cost

Admission cost is independent of tenant count. `claim_v1` counts one key through
`task_runtime_active_queue_key_expiry_idx` and one budget through
`task_runtime_active_budget_expiry_idx`. If a per-key limit or budget can skip saturated work, the
claim checks at most 100 candidates per round. It can [retry once without full budgets](lifecycle.md#key-limits-and-the-policy-window).

`pnpm benchmark:tenant-cardinality` loads one queue with 100 through 100,000 tenants. Each tenant
has a key, a tag, and optionally its own budget. The queue has 80 saturated rows at the head of the
window.

Results across the whole ladder:

- Median claim latency measured 2.2 through 3.5 ms without budgets.
- Median claim latency measured 3.7 through 4.4 ms with budgets.
- Each admission count used three buffer hits.
- The dashboard task list filtered by tag grew from 1 ms to 94 ms. It materializes the whole task
  projection before it filters.
- `queue_health_v1` reached 2.7 s at 200,000 ready rows.

Both of the last two track total rows, not tenants
([analysis](../benchmarks/2026-09-16-tenant-cardinality-analysis.md)).
