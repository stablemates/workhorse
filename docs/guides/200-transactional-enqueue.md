# How do I enqueue a task in the same transaction as my data?

<!-- scenario-names: acc-7, account.created -->

Your application often writes data and enqueues a task for the same request. For example, it
inserts an account and enqueues a task that sends a welcome email. If the two writes commit
separately, one write can occur without the other. Then you get an account with no email, or an
email for an account that does not exist.

A task is a row in your own PostgreSQL database, so you can enqueue it in your open transaction.
Then PostgreSQL commits the account and the task together, or it rolls back both. You do not need
an outbox, a separate table of records that a second process sends.

## Enqueue a task in your transaction

**Example.** A signup request creates the account `acc-7`. It also enqueues an `account.created`
task.

1. The app server inserts the row for `acc-7` in an open transaction.
2. The app server enqueues `account.created` in the same transaction. No worker can see the task
   yet, because the transaction is not committed.
3. The app server commits. The account row and the task become visible at the same time.
4. PostgreSQL sends a wake-up notification to the workers that listen. A worker claims the task.

To enqueue in your transaction, give the open transaction to the enqueue call. Then commit one
time.

```ts
await client.query("BEGIN");
await client.query("INSERT INTO account (id, email) VALUES ($1, $2)", [id, email]);
await queue.enqueue("account.created", { accountId: id }, {}, client);
await client.query("COMMIT");
```

Each SDK takes the transaction in a different way. The sections below show each SDK.

<details>
<summary>Reference: what one enqueue writes</summary>

- One `enqueue_batch_v1` call writes `task`, optional `task_dependency` edges, `task_runtime` or a
  policy-selected terminal outcome, and acceptance events. It writes all of them in the transaction
  of the caller.
- PostgreSQL delivers `NOTIFY workhorse_tasks` at commit. Workhorse coalesces it to one
  notification for each distinct queue that gained ready work.
- A batch holds at most 1,000 requests.

More detail: [Task lifecycle: Batch write order](../architecture/lifecycle.md#batch-write-order) and [Task lifecycle: Batch validation](../architecture/lifecycle.md#batch-validation).

</details>

## Roll back the task with your data

**Example.** A signup request for `acc-7` does the same steps, but a later statement fails.

1. The app server inserts the row for `acc-7` and enqueues `account.created` in one transaction.
2. A later statement in the same transaction fails.
3. The app server rolls back the transaction. PostgreSQL discards the account row and the task
   together.
4. No worker sees the task, so no email goes to an account that does not exist.

If the app server uses two separate commits, the result is different. The app server commits
`acc-7`, and then its process stops before the enqueue. The account exists, but no task sends its
email.

<picture>
  <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="../../site/public/diagrams/enqueue-outcomes-narrow-dark.png">
  <source media="(max-width: 600px)" srcset="../../site/public/diagrams/enqueue-outcomes-narrow-light.png">
  <source media="(prefers-color-scheme: dark)" srcset="../../site/public/diagrams/enqueue-outcomes-dark.png">
  <img src="../../site/public/diagrams/enqueue-outcomes-light.png" width="960" alt="One transaction keeps the account and its task together">
</picture>

Workhorse does not commit or roll back your transaction. Your code controls the transaction, so
your rollback also removes the task.

<details>
<summary>Reference: rollback and ownership</summary>

- Any invalid member rolls back the entire batch.
- No Workhorse client commits, rolls back, or closes a transaction, connection, or pool that it
  receives.

More detail: [Task lifecycle: Batch validation](../architecture/lifecycle.md#batch-validation) and [Overview: What an adapter must guarantee](../architecture/overview.md#what-an-adapter-must-guarantee).

</details>

## Catch an enqueue error outside the transaction

**Example.** A signup request for `acc-7` arrives two times, and the second enqueue conflicts.

1. The app server inserts the row for `acc-7` in a transaction.
2. In the same transaction, it enqueues `account.created` with the idempotency key `signup:acc-7`.
   An earlier request stored that key with a different payload.
3. PostgreSQL refuses the enqueue with an idempotency conflict. This aborts the transaction.
4. The code catches the error in the transaction callback and returns, so the ORM sends `COMMIT`.
5. PostgreSQL answers with `ROLLBACK`. The row for `acc-7` is not saved, and Knex, Drizzle, Prisma,
   and TypeORM report no error.

If PostgreSQL refuses a statement, it aborts the full transaction. Each later statement fails, and
the commit becomes a rollback. Thus do not catch a Workhorse error in the transaction and continue.
Use one of these patterns:

- Let the error leave the transaction callback. Catch the error outside the transaction.
- To keep the outer transaction, put the enqueue in a savepoint. A savepoint is a named point in a
  transaction. If the enqueue fails, roll back to the savepoint, and the outer transaction stays
  usable.

Some errors come from a check that the SDK makes itself, with no refused statement. Examples are an
invalid option and a payload that its payload contract rejects. These errors do not abort the
transaction. The reference block lists them for TypeScript. For another SDK, treat each enqueue
error as an aborted transaction.

<details>
<summary>Reference: errors in a caller's transaction</summary>

| TypeScript error                                                                             | Source                                                              | Caller's transaction |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- | -------------------- |
| `EnqueueIdempotencyConflictError`, `DependencyCycleError`, `DependencyLimitExceededError`    | PostgreSQL                                                          | Aborted              |
| A provider `QueryError`, such as `KyselyQueryError`, for a statement that PostgreSQL refused | PostgreSQL                                                          | Aborted              |
| `SchemaCompatibilityError` after a failed compatibility query                                | PostgreSQL                                                          | Aborted              |
| `SchemaCompatibilityError` after a successful or earlier compatibility answer                | `Queue`                                                             | Usable               |
| `TypeError` or `RangeError` from the option and batch checks                                 | `Queue`, before any statement                                       | Usable               |
| `TaskContractValidationError`, `TaskValueSizeLimitError`                                     | `Queue`, after read-only statements or a `contract_mismatch` answer | Usable               |

- After an abort, each statement fails with SQLSTATE `25P02`, and PostgreSQL answers `COMMIT` with
  `ROLLBACK`.
- Knex, Drizzle, Prisma, TypeORM, and Kysely 0.29.0 to 0.29.7 resolve the transaction call with no
  error. From Kysely 0.29.8, `transaction().execute()` rejects.
- A `schema-not-installed` code does not show which case occurred.
- An empty batch sends no statement.

More detail: [Overview: Errors in a caller's transaction](../architecture/overview.md#errors-in-a-callers-transaction).

</details>

## Retry an enqueue at repeatable read or serializable

**Example.** A signup request for `acc-7` runs at the repeatable read isolation level. During the
request, an operator moves the queue of `account.created` to the fast tier.

1. The app server starts a repeatable read transaction and inserts the row for `acc-7`. PostgreSQL
   takes the snapshot of the transaction at this first statement.
2. The operator changes the tier of the queue, and the change commits.
3. The app server enqueues `account.created`. The snapshot is older than the tier change, so
   PostgreSQL refuses the enqueue with a serialization failure.
4. The app server rolls back the transaction and runs the request again. The new transaction sees
   the fast tier, and the enqueue succeeds.

The tier of a queue decides which table holds its tasks. At the read committed level, which is the
PostgreSQL default, each enqueue reads the current tier. At repeatable read or serializable, the
enqueue reads the tier from the snapshot of the transaction. Thus Workhorse locks the queue
settings of each queue in the request. If the tier changed after the snapshot, the enqueue fails
and aborts the transaction.

At these two levels, retry the whole transaction after a serialization failure. This is the same
retry that PostgreSQL requires for any other serialization failure. The first enqueue to a new
queue also writes its queue settings. Thus two such enqueues to one new queue can make one of them
fail, and its retry succeeds. Claims and tier changes do not accept these levels.

<details>
<summary>Reference: isolation levels</summary>

| Isolation level                  | Enqueue                                                                    |
| -------------------------------- | -------------------------------------------------------------------------- |
| Read committed, read uncommitted | Reads `queue_control.tier` after the shared tier lock. Takes no row lock.  |
| Repeatable read, serializable    | Inserts each missing `queue_control` row, then locks each row `FOR SHARE`. |

- At repeatable read or serializable, the enqueue fails with SQLSTATE `40001` if a tier change
  updated the `queue_control` row after the snapshot, or if another transaction inserted the row
  after it.
- Every claim entry point and `set_queue_tier_v1` raise SQLSTATE `0A000` outside read committed.

More detail: [Task lifecycle: Isolation requirement](../architecture/lifecycle.md#isolation-requirement).

</details>

## Pass a node-postgres transaction client

`Queue.enqueue` accepts your open transaction client as its last argument. Any object with a
pg-compatible `query` method can be this argument. Thus a `PoolClient` in an explicit transaction
is sufficient.

To enqueue in a node-postgres transaction:

1. Get a `PoolClient` from your pool.
2. Run `BEGIN` on the client.
3. Insert the account row through the client.
4. Give the same client to `Queue.enqueue`.
5. Run `COMMIT`. If a step throws an error, run `ROLLBACK` instead.
6. Release the client in all cases.

```ts
const client = await pool.connect();

try {
  await client.query("BEGIN");
  await client.query("INSERT INTO account (id, email) VALUES ($1, $2)", [id, email]);
  await queue.enqueue("account.created", { accountId: id }, {}, client);
  await client.query("COMMIT");
} catch (error) {
  await client.query("ROLLBACK");
  throw error;
} finally {
  client.release();
}
```

`Queue.enqueueMany` takes the same transaction argument. Thus a group of tasks from one request
commits or rolls back together with the row that caused it.

<details>
<summary>Reference: TypeScript transaction argument</summary>

| Method                                                   | Last argument                                                                 |
| -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `enqueue(type, payload, options, transaction)`           | `transaction: Queryable`; defaults to the database the `Queue` was built with |
| `enqueueWithResult(type, payload, options, transaction)` | Same                                                                          |
| `enqueueMany(requests, transaction)`                     | Same                                                                          |
| `enqueueManyWithResults(requests, transaction)`          | Same                                                                          |

`Queryable` is the structural contract that `pg` `Pool` and `PoolClient` share. It has one
`query(text, values)` method.

More detail: [Overview: Connections and clients](../architecture/overview.md#connections-and-clients).

</details>

## Enqueue on a Psycopg connection in a transaction

Python has no transaction argument. `Queue` binds the connection that you give it, and the
transaction belongs to that connection. Thus a `Queue` on the same connection shares your
transaction.

To enqueue in a Psycopg transaction:

1. Open `connection.transaction()`.
2. Insert the account row on the connection.
3. Enqueue through `Queue(connection)`, on the same connection.

```python
with connection.transaction():
    connection.execute("INSERT INTO account (id, email) VALUES (%s, %s)", (id, email))
    Queue(connection).enqueue("account.created", {"accountId": id})
```

When the `with` block ends, Psycopg commits both writes. If the block raises an exception, Psycopg
rolls back both writes.

A worker takes a connection pool, not a connection.
Python's `Worker` takes a Psycopg `ConnectionPool` whose connections use autocommit mode.
`AsyncWorker.from_psycopg` and `AsyncWorker.from_asyncpg` take the matching async pools. The worker borrows a connection for each
statement and then returns it. The worker also [keeps some pool connections for
itself](390-connection-pooling.md#budget-the-connections-that-each-worker-holds). Make the pool large enough for these
connections.

Your enqueue code can borrow a connection from the same pool. Open the transaction on the borrowed
connection, and build the `Queue` on it, as the code shows. Autocommit mode does not prevent an
explicit transaction. `connection.transaction()` opens a real transaction block on an autocommit
connection.

<details>
<summary>Reference: Python clients and pools</summary>

| Python client              | Takes                                                              |
| -------------------------- | ------------------------------------------------------------------ |
| `Queue`                    | A caller-owned Psycopg connection                                  |
| `AsyncQueue`               | A Psycopg `AsyncConnection` or an asyncpg `Connection`             |
| `Worker`                   | A Psycopg `ConnectionPool` whose connections use `autocommit=True` |
| `AsyncWorker.from_psycopg` | A Psycopg `AsyncConnectionPool`                                    |
| `AsyncWorker.from_asyncpg` | An asyncpg `Pool`                                                  |

- The clients never call `commit`, `rollback`, or `close`.
- `Worker` borrows one connection for each statement and returns it after the statement.
- A worker reserves one pool connection for heartbeat rounds.
- The listener holds another pool connection while it listens.
- If a Psycopg heartbeat or listener connection lacks `autocommit=True`, the worker raises
  `ValueError`.

More detail: [Schema and SQL protocol: Synchronous worker](../architecture/schema-and-protocol.md#synchronous-worker) and [Schema and SQL protocol: Pool connections](../architecture/schema-and-protocol.md#pool-connections).

</details>

## Wrap a pgx transaction in an executor

Go has no transaction argument. An executor wraps the database handle that you already have.
`NewPGXExecutor` accepts a `pgx.Tx`, and it also accepts a pool.

To enqueue in a pgx transaction:

1. Start a transaction on your pool.
2. Insert the account row through the transaction.
3. Wrap the transaction with `NewPGXExecutor`.
4. Build a queue on the executor with `NewQueue`.
5. Enqueue the task through that queue.
6. Commit the transaction.

```go
func createAccount(ctx context.Context, pool *pgxpool.Pool, id, email string) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	if _, err := tx.Exec(ctx, "INSERT INTO account (id, email) VALUES ($1, $2)", id, email); err != nil {
		return err
	}
	queue := workhorse.NewQueue(workhorse.NewPGXExecutor(tx), "default")
	if _, err := queue.Enqueue(ctx, "account.created", map[string]any{"accountId": id}); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
```

If a step fails, the function returns before `Commit`. Then the deferred `Rollback` discards the
account row and the task together.

`NewSQLExecutor` does the same for the standard library. It accepts a `*sql.Tx`. With both
executors, the queue reads and writes through the handle that you give it. Thus your commit
includes the task.

<details>
<summary>Reference: Go executors</summary>

| Constructor      | Accepts                                |
| ---------------- | -------------------------------------- |
| `NewPGXExecutor` | `pgx.Tx`, `*pgx.Conn`, `*pgxpool.Pool` |
| `NewSQLExecutor` | `*sql.Tx`, `*sql.Conn`, `*sql.DB`      |

Both executors close the result rows that they open. They never commit, roll back, or close a
caller-owned transaction, connection, pool, or database.

More detail: [Schema and SQL protocol: Module and executors](../architecture/schema-and-protocol.md#module-and-executors).

</details>

## Build a queue on a tokio-postgres transaction

Rust has no transaction argument. `Queue::new` accepts a `tokio_postgres` client or transaction. It
also accepts the matching `deadpool_postgres` types.

To enqueue in a tokio-postgres transaction:

1. Open a transaction on your client.
2. Insert the account row through the transaction.
3. Build a queue on the transaction with `Queue::new`.
4. Enqueue the task through that queue.
5. Commit the transaction.

```rust
let transaction = client.transaction().await?;
transaction.execute("INSERT INTO account (id, email) VALUES ($1, $2)", &[&id, &email]).await?;
Queue::new(&transaction, "default")
    .enqueue("account.created", &json!({ "accountId": id }), EnqueueOptions::default())
    .await?;
transaction.commit().await?;
```

If an error returns before `commit`, your code drops the transaction. The drop rolls back the
transaction, so the account row and the task disappear together.

<details>
<summary>Reference: Rust executors</summary>

The sealed `Executor` trait covers:

- `tokio_postgres::Client` and `tokio_postgres::Transaction`;
- `deadpool_postgres::Pool`, `deadpool_postgres::Object`, and `deadpool_postgres::Transaction`;
- a reference to any of them.

A transaction executor makes every call part of the transaction of the caller. The client never
commits, rolls back, or closes what the caller owns.

More detail: [Schema and SQL protocol: Crate and executors](../architecture/schema-and-protocol.md#crate-and-executors).

</details>

## Build a queue on a pg transaction in Ruby

Ruby has no transaction argument. `Queue.new` accepts a `PG::Connection`, a `ConnectionPool`, or
the connection in a `transaction` block.

To enqueue in a pg transaction:

1. Open a `transaction` block on your connection.
2. In the block, insert the account row.
3. Build a queue on the transaction connection with `Queue.new`.
4. Enqueue the task through that queue.

```ruby
connection.transaction do |transaction|
  transaction.exec_params("INSERT INTO account (id, email) VALUES ($1, $2)", [id, email])
  Stablemates::Workhorse::Queue.new(transaction).enqueue("account.created", {"accountId" => id})
end
```

When the block ends, the `pg` gem commits both writes. If the block raises an exception, the `pg`
gem rolls back the transaction, and the task disappears with your row.

A Rails application can give an `ActiveRecordExecutor` to the queue instead. Then the queue joins
the open Active Record transaction.

<details>
<summary>Reference: Ruby executors</summary>

- `Queue.new(executor, default_queue: "default")` accepts a `PG::Connection`, a `ConnectionPool` of
  them, or any object whose `with` yields a `PG::Connection`.
- `ActiveRecordExecutor.new(model)` runs statements on the connection that the model holds. Inside
  a `transaction`, that is the connection that holds the transaction.
- The Active Job adapter uses `ActiveRecordExecutor.new(ActiveRecord::Base)` when it receives no
  executor. Its enqueue joins the transaction of the caller when `enqueue_after_transaction_commit`
  is false.

More detail: [Schema and SQL protocol: Active Job adapter](../architecture/schema-and-protocol.md#active-job-adapter).

</details>

## Pass a JDBC connection in Java

Java has a transaction argument. Each `Queue` method has a caller form that takes a
`java.sql.Connection` first. The queue runs on that connection, in your open transaction.

To enqueue in a JDBC transaction:

1. Get a `Connection` from your `DataSource`.
2. Turn off autocommit on the connection.
3. Insert the account row through the connection.
4. Give the same connection to `Queue.enqueue` as its first argument.
5. Commit. If a step throws an exception, roll back instead.

```java
void createAccount(String id, String email) throws SQLException {
  try (Connection connection = dataSource.getConnection()) {
    connection.setAutoCommit(false);
    try {
      try (PreparedStatement insert =
          connection.prepareStatement("INSERT INTO account (id, email) VALUES (?, ?)")) {
        insert.setString(1, id);
        insert.setString(2, email);
        insert.executeUpdate();
      }
      queue.enqueue(connection, "account.created", Map.of("accountId", id));
      connection.commit();
    } catch (SQLException | RuntimeException error) {
      connection.rollback();
      throw error;
    }
  }
}
```

The queue in this example is `new Queue(ConnectionSource.of(dataSource))`. The `catch` clause also
catches the unchecked Workhorse exceptions. If the code rolls back, the
account row and the task disappear together.

The caller form does not refuse a connection with autocommit on. If autocommit is on, the caller
form runs the enqueue in autocommit. The task then commits at once, and a later rollback does not
remove it. Thus turn off autocommit before the first write of the transaction.

Kotlin uses the same caller form through the `workhorse-kotlin` module. Give the connection to the
suspend wrapper as the named `connection` argument.

```kotlin
suspend fun createAccount(dataSource: DataSource, queue: Queue, id: String, email: String) {
  dataSource.connection.use { connection ->
    connection.autoCommit = false
    try {
      connection.prepareStatement("INSERT INTO account (id, email) VALUES (?, ?)").use { insert ->
        insert.setString(1, id)
        insert.setString(2, email)
        insert.executeUpdate()
      }
      queue.enqueueSuspend("account.created", mapOf("accountId" to id), connection = connection)
      connection.commit()
    } catch (error: Throwable) {
      connection.rollback()
      throw error
    }
  }
}
```

If PostgreSQL refuses an enqueue, it aborts your transaction, also when you catch the error. Read
[Catch an enqueue error outside the transaction](#catch-an-enqueue-error-outside-the-transaction).

<details>
<summary>Reference: JVM connection sources</summary>

| Form        | Call                                                           | Connection                                              |
| ----------- | -------------------------------------------------------------- | ------------------------------------------------------- |
| Caller form | `queue.enqueue(connection, type, payload)`                     | Your `Connection`, in your transaction                  |
| Source form | `queue.enqueue(type, payload)`                                 | One connection from the `ConnectionSource` for the call |
| Kotlin      | `queue.enqueueSuspend(type, payload, connection = connection)` | The caller form when `connection` is set                |

- Each Workhorse exception extends the unchecked `WorkhorseException`, a `RuntimeException`.
- The caller form only reads `getAutoCommit()`. It never begins, commits, rolls back, or closes,
  and it changes no session state.
- If autocommit is on, the caller form runs the call in autocommit. It does not refuse the
  connection.
- `ConnectionSource.of(DataSource)` runs each call in autocommit. If the pool gives a connection
  with autocommit off, it turns autocommit on for the call and then restores it.
- `Admin` has the same two forms.

More detail: [Schema and SQL protocol: JVM connection sources](../architecture/schema-and-protocol.md#jvm-connection-sources), [Schema and SQL protocol: Kotlin module](../architecture/schema-and-protocol.md#kotlin-module), and [Schema and SQL protocol: JVM SDK](../architecture/schema-and-protocol.md#jvm-sdk).

</details>

## Enqueue inside `@Transactional` with Spring Boot

A Spring Boot application uses the `workhorse-spring-boot-starter` module. The starter builds a
`Queue` bean on a connection source that joins the active Spring transaction. Thus the source form
of `Queue.enqueue` joins your `@Transactional` method.

```java
@Service
class Accounts {
  private final JdbcTemplate jdbc;
  private final Queue queue;

  Accounts(JdbcTemplate jdbc, Queue queue) {
    this.jdbc = jdbc;
    this.queue = queue;
  }

  @Transactional
  public void create(String id, String email) {
    jdbc.update("INSERT INTO account (id, email) VALUES (?, ?)", id, email);
    queue.enqueue("account.created", Map.of("accountId", id));
  }
}
```

If `create` throws an exception, Spring rolls back the transaction, and the task disappears with
your row. Outside a transaction, each enqueue commits at once.

In Kotlin, enqueue from a `@Transactional` function that does not suspend. Spring binds a
transaction to its thread. Inside that function, a suspend wrapper with no connection, such as
`enqueueSuspend` in `runBlocking`, runs on the calling thread. Thus it joins the transaction.

Do not mark a `suspend` function `@Transactional` when the transaction manager uses JDBC. With a
`DataSourceTransactionManager`, Spring commits that transaction at the first suspension point. Thus
the rest of the function runs outside the transaction.

If PostgreSQL refuses an enqueue, it aborts your transaction, also when you catch the error. Read
[Catch an enqueue error outside the transaction](#catch-an-enqueue-error-outside-the-transaction).

<details>
<summary>Reference: Spring Boot transactions</summary>

- The starter's `ConnectionSource` bean is a `TransactionAwareConnectionSource`. It acquires
  through `DataSourceUtils.getConnection`.
- Inside a Spring transaction of this `DataSource`, it returns the connection that holds the
  transaction. The SDK does not commit it. `DataSourceTransactionManager`, `JpaTransactionManager`,
  and `HibernateTransactionManager` begin such a transaction.
- Outside such a transaction, it runs the call in autocommit. This includes a transaction of
  another transaction manager, such as one of a second `DataSource`.
- Two calls can overlap on one connection under `SUPPORTS`. The source restores the autocommit value
  of the pool only when the outermost call releases the connection.
- The source unwraps a `TransactionAwareDataSourceProxy` to its target `DataSource`, as the
  transaction managers of Spring do.
- The starter uses the `DataSource` bean that `workhorse.data-source` names. Without that property,
  it uses the only `DataSource` candidate or the `@Primary` one. With several candidates and no
  selection, it builds no bean and logs a warning.
- Spring takes its coroutine transaction path only for a `ReactiveTransactionManager`.
- With a `DataSourceTransactionManager`, a `suspend` `@Transactional` method commits at its first
  suspension point.

More detail: [Schema and SQL protocol: Spring Boot starter](../architecture/schema-and-protocol.md#spring-boot-starter) and [Schema and SQL protocol: Kotlin module](../architecture/schema-and-protocol.md#kotlin-module).

</details>

## Enqueue in an Npgsql transaction with .NET

The .NET SDK runs every statement on an `NpgsqlConnection`. A `Queue` has two forms. The source form
is the `Queue` that you build on an `NpgsqlDataSource`. It opens a connection for each call and runs
the call in autocommit. The caller form is the `Queue` that `queue.Using(connection)` returns. It
runs every call on your open connection, in your transaction.

To enqueue in an Npgsql transaction:

1. Open a connection from your `NpgsqlDataSource`.
2. Begin a transaction on the connection.
3. Insert the account row on the connection.
4. Enqueue the task through `queue.Using(connection)`.
5. Commit the transaction.

```csharp
public async Task CreateAccountAsync(string id, string email, CancellationToken cancellationToken)
{
    await using var connection = await dataSource.OpenConnectionAsync(cancellationToken);
    await using var transaction = await connection.BeginTransactionAsync(cancellationToken);
    await using (var insert = new NpgsqlCommand(
        "INSERT INTO account (id, email) VALUES ($1, $2)", connection))
    {
        insert.Parameters.AddWithValue(id);
        insert.Parameters.AddWithValue(email);
        await insert.ExecuteNonQueryAsync(cancellationToken);
    }

    await queue.Using(connection)
        .EnqueueAsync("account.created", new { accountId = id }, cancellationToken);
    await transaction.CommitAsync(cancellationToken);
}
```

The queue in this example is `new Queue(dataSource)`. If a step throws an exception before the
commit, `await using` disposes the transaction. Npgsql then rolls back the transaction, so the account
row and the task disappear together.

The caller form gives your `CancellationToken` to Npgsql. If you cancel the token while a statement
runs, Npgsql asks PostgreSQL to cancel the statement. The statement fails, and PostgreSQL aborts
your transaction.

An ambient `TransactionScope` does not change a call of the source form. That call always runs in
autocommit. To enqueue in a transaction, use the caller form.

If PostgreSQL refuses an enqueue, it aborts your transaction, also when you catch the error. Read
[Catch an enqueue error outside the transaction](#catch-an-enqueue-error-outside-the-transaction).

## Enqueue in an EF Core transaction with .NET

An application that uses EF Core with the Npgsql provider uses the `Workhorse.EntityFrameworkCore`
package. Its extension method `GetWorkhorseConnection` returns the connection of the `DbContext`.
Give that connection to `queue.Using`.

To enqueue in an EF Core transaction:

1. Begin a transaction with `db.Database.BeginTransactionAsync`.
2. Add the account, and call `SaveChangesAsync`.
3. Enqueue the task through `queue.Using(db.Database.GetWorkhorseConnection())`.
4. Commit the transaction.

```csharp
public async Task CreateAccountAsync(
    AccountsDbContext db, string id, string email, CancellationToken cancellationToken)
{
    await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
    db.Accounts.Add(new Account { Id = id, Email = email });
    await db.SaveChangesAsync(cancellationToken);
    await queue.Using(db.Database.GetWorkhorseConnection())
        .EnqueueAsync("account.created", new { accountId = id }, cancellationToken);
    await transaction.CommitAsync(cancellationToken);
}
```

Npgsql runs the enqueue inside the transaction that EF Core began. If the code does not commit, the
transaction rolls back, and the task disappears with the account row.

`GetWorkhorseConnection` does not refuse an open connection with no transaction. For example, the
application can open the connection with `Database.OpenConnection()` and begin no transaction. Then
the enqueue runs in autocommit. The task commits at once, and a later rollback does not remove it.
Thus begin the transaction before the enqueue.

If the context uses a retrying execution strategy, such as `EnableRetryOnFailure()`, EF Core
refuses a transaction that your code begins outside the strategy. The first `SaveChangesAsync` in
that transaction then throws `InvalidOperationException` before any Workhorse call. Put the whole
block in
`db.Database.CreateExecutionStrategy().ExecuteAsync(...)`. The strategy can run the block again
after a transient failure, so each run must start with no tracked rows.

```csharp
public async Task CreateAccountWithRetriesAsync(
    AccountsDbContext db, string id, string email, CancellationToken cancellationToken)
{
    var strategy = db.Database.CreateExecutionStrategy();
    await strategy.ExecuteAsync(async () =>
    {
        // The strategy can run the block again, so each run starts with no tracked rows.
        db.ChangeTracker.Clear();
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        db.Accounts.Add(new Account { Id = id, Email = email });
        await db.SaveChangesAsync(cancellationToken);
        await queue.Using(db.Database.GetWorkhorseConnection())
            .EnqueueAsync("account.created", new { accountId = id }, cancellationToken);
        await transaction.CommitAsync(cancellationToken);
    });
}
```

The strategy runs the block again only for an exception that it classifies as transient. It reads
the `InnerException` of a `DbUpdateException` from `SaveChangesAsync`, but not of other exceptions.
If the enqueue fails, `EnqueueAsync` throws `DatabaseException`,
with the `NpgsqlException` as `InnerException`. Thus the default strategy does not run the block
again after a transient failure during `EnqueueAsync`. The transaction rolls back, and your code
gets the `DatabaseException`.

`DatabaseException.IsTransient` is `true` when Npgsql marks the `InnerException` as transient. To
run the block again after a transient enqueue failure, derive a strategy from
`NpgsqlRetryingExecutionStrategy` and accept that exception in `ShouldRetryOn`:

```csharp
public sealed class WorkhorseRetryingExecutionStrategy(ExecutionStrategyDependencies dependencies)
    : NpgsqlRetryingExecutionStrategy(dependencies)
{
    protected override bool ShouldRetryOn(Exception? exception) =>
        exception is DatabaseException { IsTransient: true } || base.ShouldRetryOn(exception);
}
```

Then give the strategy to the context in place of `EnableRetryOnFailure()`:

```csharp
var options = new DbContextOptionsBuilder<AccountsDbContext>()
    .UseNpgsql(dataSource, npgsql => npgsql.ExecutionStrategy(
        dependencies => new WorkhorseRetryingExecutionStrategy(dependencies)))
    .Options;
```

If PostgreSQL refuses an enqueue, it aborts your transaction, also when you catch the error. Read
[Catch an enqueue error outside the transaction](#catch-an-enqueue-error-outside-the-transaction).

<details>
<summary>Reference: .NET connection forms</summary>

| Form        | Call                                                  | Connection                                              |
| ----------- | ----------------------------------------------------- | ------------------------------------------------------- |
| Caller form | `queue.Using(connection).EnqueueAsync(type, payload)` | Your open `NpgsqlConnection`, in your transaction       |
| Source form | `queue.EnqueueAsync(type, payload)`                   | One connection from the `NpgsqlDataSource` for the call |
| EF Core     | `queue.Using(db.Database.GetWorkhorseConnection())`   | The connection of the `DbContext`, in its transaction   |

- The caller form never opens, closes, begins, commits, or rolls back the connection. It changes no
  session state.
- If the connection of the caller form is closed, the first call throws `InvalidOperationException`.
- `GetWorkhorseConnection` throws `InvalidOperationException` if the provider is not Npgsql or if
  the connection is not open.
- `GetWorkhorseConnection` does not require a current transaction. On an open connection with no
  transaction, the enqueue runs in autocommit.
- Under a retrying execution strategy, a transaction that begins outside
  `CreateExecutionStrategy().ExecuteAsync` makes `SaveChangesAsync` throw
  `InvalidOperationException`.
- Under the default retrying execution strategy, a transient failure during `EnqueueAsync` does
  not make the strategy run the block again. `DatabaseException` derives from `WorkhorseException`,
  not from `NpgsqlException`. A strategy that accepts `DatabaseException.IsTransient` in
  `ShouldRetryOn` runs the block again.
- The source form opens each connection inside a suppressed `TransactionScope`, so an ambient scope
  never changes its autocommit call.
- The caller form passes the `CancellationToken` of the caller to Npgsql. A cancellation fails the
  statement, and PostgreSQL then aborts the transaction.
- Each Workhorse exception derives from `WorkhorseException`. Any other `NpgsqlException` becomes
  `DatabaseException`, with the original as `InnerException`.
- `Admin` has the same two forms.

More detail: [Schema and SQL protocol: .NET connections](../architecture/schema-and-protocol.md#net-connections), [Schema and SQL protocol: .NET EF Core transactions](../architecture/schema-and-protocol.md#net-ef-core-transactions), and [Schema and SQL protocol: .NET errors](../architecture/schema-and-protocol.md#net-errors).

</details>

## Use the Workhorse package for your ORM

If your TypeScript application uses an ORM to access PostgreSQL, use the Workhorse package for that
ORM. Do not manage a separate raw client next to the ORM. Python, Go, Rust, Ruby, Java, and Kotlin
have no such package. In these languages, give your own connection or transaction, as the sections
above show. A Spring Boot application uses the starter, and a .NET application with EF Core uses
`Workhorse.EntityFrameworkCore`, as the sections above show.

Each provider wraps the database object that you already have. Its `forTransaction` method returns
a `Queue` bound to your open transaction. The provider does not commit, roll back, or close that
transaction. Your ORM controls the transaction, and Workhorse runs on the connection of the
transaction.

To enqueue in an ORM transaction:

1. Open a transaction through the ORM.
2. Insert the account row through the ORM.
3. Get a queue from `forTransaction` with the transaction.
4. Enqueue the task through that queue.
5. Return from the callback, so that the ORM commits both writes.

Drizzle, with `createDrizzleAdapter` from `@stablemates/workhorse-drizzle`:

```ts
const db = drizzle({ client: pool });
const workhorse = createDrizzleAdapter(db, { close: () => pool.end() });

await db.transaction(async (tx) => {
  await tx.insert(accounts).values({ id, email });
  await workhorse.forTransaction(tx).enqueue("account.created", { accountId: id });
});
```

Prisma, with `createPrismaAdapter` from `@stablemates/workhorse-prisma`:

```ts
const prisma = new PrismaClient();
const workhorse = createPrismaAdapter(prisma, { close: () => prisma.$disconnect() });

await prisma.$transaction(async (tx) => {
  await tx.account.create({ data: { id, email } });
  await workhorse.forTransaction(tx).enqueue("account.created", { accountId: id });
});
```

TypeORM, with `createTypeOrmAdapter` from `@stablemates/workhorse-typeorm`:

```ts
const workhorse = createTypeOrmAdapter(dataSource, { close: () => dataSource.destroy() });

await dataSource.transaction(async (manager) => {
  await manager.insert(Account, { id, email });
  await workhorse.forTransaction(manager).enqueue("account.created", { accountId: id });
});
```

Kysely, with `createKyselyAdapter` from `@stablemates/workhorse-kysely`:

```ts
const workhorse = createKyselyAdapter(db, { close: () => db.destroy() });

await db.transaction().execute(async (trx) => {
  await trx.insertInto("account").values({ id, email }).execute();
  await workhorse.forTransaction(trx).enqueue("account.created", { accountId: id });
});
```

If the transaction callback throws an error, the ORM rolls back, and the task disappears with your
data. If the ORM commits, the task is durable, and a worker can claim it.

<details>
<summary>Reference: ORM adapters</summary>

| Package                          | Factory                |
| -------------------------------- | ---------------------- |
| `@stablemates/workhorse-drizzle` | `createDrizzleAdapter` |
| `@stablemates/workhorse-prisma`  | `createPrismaAdapter`  |
| `@stablemates/workhorse-typeorm` | `createTypeOrmAdapter` |
| `@stablemates/workhorse-kysely`  | `createKyselyAdapter`  |
| `@stablemates/workhorse-knex`    | `createKnexAdapter`    |

Each adapter exposes `queue` and `admin`.

- `forTransaction(transaction)` returns a `Queue` bound to the transaction of the caller.
- `adminForTransaction(transaction)` returns the matching `Admin`.
- Neither commits, rolls back, disconnects, or destroys the transaction.
- A failed statement throws an error that extends `QueryError`. It keeps `statement`, the original
  `cause`, and the SQLSTATE in `code`. Core uses that code to raise typed errors such as
  `EnqueueIdempotencyConflictError`.

More detail: [Overview: What an adapter must guarantee](../architecture/overview.md#what-an-adapter-must-guarantee).

</details>

## Close the resources that you own

An adapter closes nothing that it did not create. Your database, pool, or client stays open until
you close it. You can also give the adapter a `close` callback. Then call `close` on the adapter to
close your resources.

<details>
<summary>Reference: resource ownership</summary>

- An adapter closes nothing that it did not create.
- `WorkhorseAdapter.close()` calls the configured `close` callback at most once, however many
  times it is called.
- Without a `close` callback, `close()` does nothing.

More detail: [Overview: What an adapter must guarantee](../architecture/overview.md#what-an-adapter-must-guarantee).

</details>

## Protect the effects of the handler separately

The transaction makes the task durable. It does not make the work of the handler occur one time
only.

**Example.** The signup for `acc-7` commits, and the `account.created` task is durable.

1. Later, a worker claims the task, outside any application transaction.
2. The worker sends the welcome email.
3. The worker stops before it completes the task.
4. After the lease of the first worker expires, another worker claims the task. It sends the
   email again.

The transaction covers only the durable acceptance of the task. The external effects of the
handler need their own protection. [Delivery guarantees](030-delivery-guarantees.md) describe this
protection.

<details>
<summary>Reference: delivery after commit</summary>

- Workhorse provides durable at-least-once execution. Enqueue idempotency does not make handler
  execution or external effects exactly once.
- A process can stop after an external effect but before completion commits.
- `recover_expired_v1` locks expired active rows. If the retry policy selects another attempt, it
  requeues the task, and another worker can run the handler again.

More detail: [Task lifecycle: Delivery semantics](../architecture/lifecycle.md#delivery-semantics) and [Task lifecycle: Expired-lease recovery](../architecture/lifecycle.md#expired-lease-recovery).

</details>

## Next

- [210-enqueue-idempotency.md](210-enqueue-idempotency.md) — prevent a repeated request from creating a second task
- [030-delivery-guarantees.md](030-delivery-guarantees.md) — learn why the handler still needs idempotency
- [010-tasks-and-state.md](010-tasks-and-state.md) — learn what the committed row is

---

The architecture reference states the exact adapter guarantees, the error translation, and the
notification wiring:
[`architecture/overview.md`](../architecture/overview.md#what-an-adapter-must-guarantee).
