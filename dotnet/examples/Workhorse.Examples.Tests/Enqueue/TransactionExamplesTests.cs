using Microsoft.EntityFrameworkCore;
using Npgsql;
using Workhorse.Examples.Enqueue;
using Workhorse.Examples.Readme;
using Workhorse.Examples.Tests.Testing;
using Workhorse.Tests.Testing;

namespace Workhorse.Examples.Tests.Enqueue;

/// <summary>
/// Runs the C# snippets that enqueue in the transaction of the caller. Each test has its own
/// database with an <c>account</c> table. The unique email is checked at commit, so a second
/// account with the same email fails at <c>COMMIT</c>, after the enqueue ran in the transaction.
/// </summary>
public sealed class TransactionExamplesTests(ScratchDatabase scratch)
{
    private static CancellationToken Token => TestContext.Current.CancellationToken;

    [Fact]
    public async Task TheShortFormCommitsTheAccountAndTheTaskTogether()
    {
        await using var db = await AccountDatabaseAsync();
        var id = $"csharp-{Guid.NewGuid()}";
        await using (var connection = await db.DataSource.OpenConnectionAsync(Token))
        {
            await Examples(db).EnqueueInTransactionAsync(connection, id, $"{id}@example.com");
        }

        Assert.Equal(1L, await AccountsAsync(db, id));
        Assert.Single(await db.TasksAsync("account.created", "accountId", id));
    }

    [Fact]
    public async Task TheNpgsqlTransactionCommitsTheAccountAndTheTaskTogether()
    {
        await using var db = await AccountDatabaseAsync();
        var id = $"csharp-{Guid.NewGuid()}";
        await Examples(db).CreateAccountAsync(id, $"{id}@example.com", Token);

        Assert.Equal(1L, await AccountsAsync(db, id));
        Assert.Single(await db.TasksAsync("account.created", "accountId", id));
    }

    [Fact]
    public async Task TheNpgsqlTransactionRollsBackTheTaskWithTheAccount()
    {
        await using var db = await AccountDatabaseAsync();
        var email = $"csharp-{Guid.NewGuid()}@example.com";
        await Examples(db).CreateAccountAsync($"csharp-{Guid.NewGuid()}", email, Token);

        var id = $"csharp-{Guid.NewGuid()}";
        var error = await Assert.ThrowsAsync<PostgresException>(() => Examples(db).CreateAccountAsync(id, email, Token));
        Assert.Equal(PostgresErrorCodes.UniqueViolation, error.SqlState);
        Assert.Equal(0L, await AccountsAsync(db, id));
        Assert.Empty(await db.TasksAsync("account.created", "accountId", id));
    }

    [Fact]
    public async Task TheEfCoreTransactionCommitsTheAccountAndTheTaskTogether()
    {
        await using var db = await AccountDatabaseAsync();
        var id = $"csharp-{Guid.NewGuid()}";
        await using (var context = Context(db))
        {
            await Examples(db).CreateAccountAsync(context, id, $"{id}@example.com", Token);
        }

        Assert.Equal(1L, await AccountsAsync(db, id));
        Assert.Single(await db.TasksAsync("account.created", "accountId", id));
    }

    [Fact]
    public async Task TheEfCoreTransactionRollsBackTheTaskWithTheAccount()
    {
        await using var db = await AccountDatabaseAsync();
        var email = $"csharp-{Guid.NewGuid()}@example.com";
        await using (var context = Context(db))
        {
            await Examples(db).CreateAccountAsync(context, $"csharp-{Guid.NewGuid()}", email, Token);
        }

        var id = $"csharp-{Guid.NewGuid()}";
        await using (var context = Context(db))
        {
            var error = await Assert.ThrowsAsync<PostgresException>(
                () => Examples(db).CreateAccountAsync(context, id, email, Token));
            Assert.Equal(PostgresErrorCodes.UniqueViolation, error.SqlState);
        }

        Assert.Equal(0L, await AccountsAsync(db, id));
        Assert.Empty(await db.TasksAsync("account.created", "accountId", id));
    }

    // EF Core: a retrying execution strategy accepts BeginTransactionAsync outside the strategy, but
    // the first SaveChangesAsync in that transaction throws, before any Workhorse call runs.
    [Fact]
    public async Task ARetryingStrategyRefusesTheSaveInATransactionBegunOutsideTheStrategy()
    {
        await using var db = await AccountDatabaseAsync();
        var id = $"csharp-{Guid.NewGuid()}";
        await using (var context = RetryingContext(db))
        {
            await using var transaction = await context.Database.BeginTransactionAsync(Token);
            context.Accounts.Add(new Account { Id = id, Email = $"{id}@example.com" });
            await Assert.ThrowsAsync<InvalidOperationException>(() => context.SaveChangesAsync(Token));
        }

        Assert.Equal(0L, await AccountsAsync(db, id));
        Assert.Empty(await db.TasksAsync("account.created", "accountId", id));
    }

    [Fact]
    public async Task TheExecutionStrategyCommitsTheAccountAndTheTaskTogether()
    {
        await using var db = await AccountDatabaseAsync();
        var id = $"csharp-{Guid.NewGuid()}";
        await using (var context = RetryingContext(db))
        {
            await Examples(db).CreateAccountWithRetriesAsync(context, id, $"{id}@example.com", Token);
        }

        Assert.Equal(1L, await AccountsAsync(db, id));
        Assert.Single(await db.TasksAsync("account.created", "accountId", id));
    }

    [Fact]
    public async Task TheExecutionStrategyRollsBackTheTaskWithTheAccount()
    {
        await using var db = await AccountDatabaseAsync();
        var email = $"csharp-{Guid.NewGuid()}@example.com";
        await using (var context = RetryingContext(db))
        {
            await Examples(db).CreateAccountWithRetriesAsync(context, $"csharp-{Guid.NewGuid()}", email, Token);
        }

        var id = $"csharp-{Guid.NewGuid()}";
        await using (var context = RetryingContext(db))
        {
            var error = await Assert.ThrowsAsync<PostgresException>(
                () => Examples(db).CreateAccountWithRetriesAsync(context, id, email, Token));
            Assert.Equal(PostgresErrorCodes.UniqueViolation, error.SqlState);
        }

        Assert.Equal(0L, await AccountsAsync(db, id));
        Assert.Empty(await db.TasksAsync("account.created", "accountId", id));
    }

    // SM-2014: the caller form of Queue gives an NpgsqlException to the application as a
    // DatabaseException, with the original as InnerException. The retrying strategy of Npgsql reads
    // only the exception that the block throws.
    [Fact]
    public async Task TheExecutionStrategyDoesNotRunTheBlockAgainAfterATransientEnqueueFailure()
    {
        await using var db = await AccountDatabaseAsync();
        await FailFirstEnqueueAsync(db);
        var id = $"csharp-{Guid.NewGuid()}";
        await using (var context = RetryingContext(db))
        {
            var error = await Assert.ThrowsAsync<DatabaseException>(
                () => Examples(db).CreateAccountWithRetriesAsync(context, id, $"{id}@example.com", Token));
            var driver = Assert.IsType<PostgresException>(error.InnerException);
            Assert.Equal(PostgresErrorCodes.SerializationFailure, driver.SqlState);
            Assert.True(driver.IsTransient);
            Assert.True(error.IsTransient);
        }

        // Each run of the block reaches the trigger once. The strategy does not read InnerException,
        // so it does not run the block a second time.
        Assert.Equal(1L, await db.ScalarAsync<long>("SELECT last_value FROM enqueue_failures"));
        Assert.Equal(0L, await AccountsAsync(db, id));
        Assert.Empty(await db.TasksAsync("account.created", "accountId", id));
    }

    // SM-2055: a strategy that accepts DatabaseException.IsTransient runs the block again after the
    // same injected failure. The second run commits one account and one task.
    [Fact]
    public async Task TheWorkhorseStrategyRunsTheBlockAgainAfterATransientEnqueueFailure()
    {
        await using var db = await AccountDatabaseAsync();
        await FailFirstEnqueueAsync(db);
        var id = $"csharp-{Guid.NewGuid()}";
        await using (var context = new AccountsDbContext(ReadmeExamples.WorkhorseRetryOptions(db.DataSource)))
        {
            await Examples(db).CreateAccountWithRetriesAsync(context, id, $"{id}@example.com", Token);
        }

        Assert.Equal(2L, await db.ScalarAsync<long>("SELECT last_value FROM enqueue_failures"));
        Assert.Equal(1L, await AccountsAsync(db, id));
        Assert.Single(await db.TasksAsync("account.created", "accountId", id));
    }

    // A trigger makes the first enqueue fail one time with serialization_failure, which Npgsql marks
    // as transient. The sequence counts each enqueue that reaches the trigger.
    private static Task FailFirstEnqueueAsync(ExampleDatabase db) => db.ExecuteAsync("""
        CREATE SEQUENCE enqueue_failures;
        CREATE FUNCTION fail_first_enqueue() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF nextval('enqueue_failures') = 1 THEN
            RAISE EXCEPTION 'injected transient failure' USING ERRCODE = 'serialization_failure';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER fail_first_enqueue BEFORE INSERT ON workhorse.task
          FOR EACH ROW EXECUTE FUNCTION fail_first_enqueue();
        """);

    private static TransactionExamples Examples(ExampleDatabase db) => new(db.DataSource, db.Queue);

    private static AccountsDbContext RetryingContext(ExampleDatabase db) =>
        new(new DbContextOptionsBuilder<AccountsDbContext>()
            .UseNpgsql(db.DataSource, npgsql => npgsql.EnableRetryOnFailure())
            .Options);

    private static AccountsDbContext Context(ExampleDatabase db) =>
        new(new DbContextOptionsBuilder<AccountsDbContext>().UseNpgsql(db.DataSource).Options);

    private static Task<long> AccountsAsync(ExampleDatabase db, string id) =>
        db.ScalarAsync<long>("SELECT count(*) FROM account WHERE id = $1", id);

    private async Task<ExampleDatabase> AccountDatabaseAsync()
    {
        var db = await ExampleDatabase.CreateIsolatedAsync(scratch);
        await db.ExecuteAsync(
            "CREATE TABLE account (id text PRIMARY KEY, email text NOT NULL UNIQUE DEFERRABLE INITIALLY DEFERRED)");
        return db;
    }
}
