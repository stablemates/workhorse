from __future__ import annotations

import contextlib
import json
from collections.abc import Callable, Mapping, Sequence
from typing import Any, Protocol, cast
from weakref import WeakKeyDictionary

from psycopg.pq import TransactionStatus
from psycopg.rows import tuple_row

from ._statements import SQL_STATEMENTS, STATEMENTS, DriverDialect, DriverStatement

Row = Mapping[str, object]


class SyncCursor(Protocol):
    description: Sequence[Sequence[object]] | None

    def __enter__(self) -> SyncCursor: ...

    def __exit__(self, *args: object) -> object: ...

    def execute(
        self, sql: str, parameters: Sequence[object] = (), *, prepare: bool | None = None
    ) -> object: ...

    def fetchall(self) -> Sequence[Sequence[object]]: ...


class PsycopgConnection(Protocol):
    def cursor(self, *, row_factory: Any) -> SyncCursor: ...


class AsyncPsycopgCursor(Protocol):
    description: Sequence[Sequence[object]] | None

    async def __aenter__(self) -> AsyncPsycopgCursor: ...

    async def __aexit__(self, *args: object) -> object: ...

    async def execute(
        self, sql: str, parameters: Sequence[object] = (), *, prepare: bool | None = None
    ) -> object: ...

    async def fetchall(self) -> Sequence[Sequence[object]]: ...


class AsyncPsycopgConnection(Protocol):
    autocommit: bool

    def cursor(self, *, row_factory: Any) -> AsyncPsycopgCursor: ...


class AsyncpgPreparedStatement(Protocol):
    async def fetch(self, *args: object) -> Sequence[Mapping[str, object]]: ...


class AsyncpgConnection(Protocol):
    async def fetch(self, query: str, *args: object) -> Sequence[Mapping[str, object]]: ...

    async def execute(self, query: str, *args: object) -> str: ...

    async def prepare(self, query: str) -> AsyncpgPreparedStatement: ...

    def is_in_transaction(self) -> bool: ...


class PsycopgPool(Protocol):
    @property
    def max_size(self) -> int: ...

    def connection(self, timeout: float | None = None) -> Any: ...


class AsyncPsycopgPool(Protocol):
    @property
    def max_size(self) -> int: ...

    def connection(self, timeout: float | None = None) -> Any: ...


class AsyncpgPool(Protocol):
    # The signature of asyncpg.Pool.acquire.
    async def acquire(self, *, timeout: float | None = None) -> Any: ...  # noqa: ASYNC109

    async def release(self, connection: Any) -> None: ...

    def get_max_size(self) -> int: ...


# The wait for one asyncpg connection when nothing shorter applies. asyncpg has no default wait,
# so without a timeout a full pool holds the caller indefinitely. psycopg's default is the same.
ASYNCPG_ACQUIRE_TIMEOUT_SECONDS = 30.0


# Runs after the executor borrowed its connection and before each statement it sends. It returns
# the parameters to send, or raises to send nothing.
StatementCheck = Callable[[Sequence[object]], Sequence[object]]


def pool_connection(pool: PsycopgPool | AsyncPsycopgPool, timeout: float | None) -> Any:
    """The connection context of a psycopg pool. ``None`` keeps the pool's own timeout."""
    return pool.connection() if timeout is None else pool.connection(timeout=timeout)


def _execute_options(prepare: bool | None) -> dict[str, bool]:
    # Without a value, the call stays as before, so a cursor class that does not take prepare works.
    return {} if prepare is None else {"prepare": prepare}


def _require_permit_autocommit(connection: Any) -> None:
    if not connection.autocommit or connection.info.transaction_status != TransactionStatus.IDLE:
        raise ValueError("Checkpoint permits require an idle autocommit connection")


class SyncExecutor:
    """Run statements on one psycopg connection.

    With ``prepare=False``, psycopg never prepares a statement in a cycle of its own. PostgreSQL
    then parses each statement in the cycle that runs it, under its ``statement_timeout``.
    ``None`` keeps the connection's ``prepare_threshold``.
    """

    dialect: DriverDialect = "psycopg"

    def __init__(self, connection: PsycopgConnection, *, prepare: bool | None = None) -> None:
        self.connection = connection
        self._options = _execute_options(prepare)

    def rows(self, statement: DriverStatement, parameters: Sequence[object] = ()) -> list[Row]:
        if statement is STATEMENTS.checkpoint_permit:
            _require_permit_autocommit(self.connection)
        # The caller may configure any row factory; the SDK reads positional rows.
        with self.connection.cursor(row_factory=tuple_row) as cursor:
            cursor.execute(statement.for_dialect(self.dialect), parameters, **self._options)
            return _mapping_rows(cursor.description, cursor.fetchall())

    def command(self, statement: DriverStatement, parameters: Sequence[object] = ()) -> None:
        """Send a statement that returns no rows, such as BEGIN."""
        with self.connection.cursor(row_factory=tuple_row) as cursor:
            cursor.execute(statement.for_dialect(self.dialect), parameters, **self._options)


class AsyncPsycopgExecutor:
    """Run statements on one async psycopg connection. ``prepare`` is as for `SyncExecutor`."""

    dialect: DriverDialect = "psycopg"

    def __init__(self, connection: AsyncPsycopgConnection, *, prepare: bool | None = None) -> None:
        self.connection = connection
        self._options = _execute_options(prepare)

    async def rows(
        self, statement: DriverStatement, parameters: Sequence[object] = ()
    ) -> list[Row]:
        if statement is STATEMENTS.checkpoint_permit:
            _require_permit_autocommit(self.connection)
        async with self.connection.cursor(row_factory=tuple_row) as cursor:
            await cursor.execute(statement.for_dialect(self.dialect), parameters, **self._options)
            return _mapping_rows(cursor.description, await cursor.fetchall())

    async def command(self, statement: DriverStatement, parameters: Sequence[object] = ()) -> None:
        """Send a statement that returns no rows, such as BEGIN."""
        async with self.connection.cursor(row_factory=tuple_row) as cursor:
            await cursor.execute(statement.for_dialect(self.dialect), parameters, **self._options)


class AsyncpgExecutor:
    dialect: DriverDialect = "asyncpg"

    def __init__(self, connection: AsyncpgConnection) -> None:
        self.connection = connection
        self._prepared: dict[str, AsyncpgPreparedStatement] = {}

    async def command(self, statement: DriverStatement, parameters: Sequence[object] = ()) -> None:
        """Send a statement that returns no rows, such as BEGIN."""
        sql = statement.for_dialect(self.dialect)
        if parameters:
            await self.connection.fetch(sql, *parameters)
        else:
            # Without arguments, asyncpg sends a simple query, which it does not prepare first.
            await self.connection.execute(sql)

    async def prepare(self, statement: DriverStatement) -> None:
        """Prepare `statement` now, so that `rows` runs it without a preparation of its own.

        asyncpg otherwise prepares a statement in a cycle of its own on its first use on each
        connection, and on every use without a statement cache. A heartbeat round calls this
        before it sets its server budgets. The statement stays prepared on this connection.
        """
        sql = statement.for_dialect(self.dialect)
        if sql not in self._prepared:
            self._prepared[sql] = await self.connection.prepare(sql)

    async def rows(
        self, statement: DriverStatement, parameters: Sequence[object] = ()
    ) -> list[Row]:
        if statement is STATEMENTS.checkpoint_permit and self.connection.is_in_transaction():
            raise ValueError("Checkpoint permits require an idle asyncpg connection")
        sql = statement.for_dialect(self.dialect)
        prepared = self._prepared.get(sql)
        records = await (
            prepared.fetch(*parameters)
            if prepared is not None
            else self.connection.fetch(sql, *parameters)
        )
        if not records:
            return []
        json_columns = _JSON_COLUMNS.intersection(records[0].keys())
        if statement is STATEMENTS.get_task_state:
            json_columns |= {"state"}
        if statement.asyncpg in _TEXT_RESULT_STATEMENTS:
            json_columns -= {"result"}
        rows = [dict(record.items()) for record in records]
        texts = [
            (row, column) for row in rows for column in json_columns if isinstance(row[column], str)
        ]
        if texts and not await self._jsonb_decoded(rows, json_columns):
            for row, column in texts:
                row[column] = json.loads(cast(str, row[column]))
        return cast(list[Row], rows)

    async def _jsonb_decoded(self, rows: Sequence[Row], json_columns: frozenset[str]) -> bool:
        """Report whether the connection has a ``jsonb`` codec that decodes each value.

        asyncpg gives ``jsonb`` as JSON text by default. With a decoding codec, a JSON string comes
        back as its decoded ``str``, and a second decode would fail or change it. A non-text value
        in the rows proves a codec. Otherwise one query on each connection asks for a JSON string.
        """
        if any(
            row[column] is not None and not isinstance(row[column], str)
            for row in rows
            for column in json_columns
        ):
            return True
        key = getattr(self.connection, "_con", None) or self.connection
        try:
            known = _JSONB_DECODED.get(key)
        except TypeError:
            known = None
        if known is not None:
            return known
        probe = await self.connection.fetch(_JSONB_PROBE)
        decoded = probe[0]["value"] != _JSONB_PROBE_TEXT
        # A connection that does not take a weak reference asks again on the next statement.
        with contextlib.suppress(TypeError):
            _JSONB_DECODED[key] = decoded
        return decoded


class PooledSyncExecutor:
    """Run each statement on a connection from a psycopg pool.

    ``timeout`` bounds the wait for that connection, in seconds. ``None`` keeps the pool's own
    timeout.
    """

    dialect: DriverDialect = "psycopg"

    def __init__(
        self,
        pool: PsycopgPool,
        *,
        timeout: float | None = None,
        check: StatementCheck | None = None,
    ) -> None:
        self.pool = pool
        self.timeout = timeout
        self.check = check

    def within(self, timeout: float) -> PooledSyncExecutor:
        """This executor, with each wait for a connection bounded by ``timeout`` seconds."""
        return PooledSyncExecutor(self.pool, timeout=timeout, check=self.check)

    def checked(self, check: StatementCheck) -> PooledSyncExecutor:
        """This executor, which runs `check` after each borrow and before each statement."""
        return PooledSyncExecutor(self.pool, timeout=self.timeout, check=check)

    def rows(self, statement: DriverStatement, parameters: Sequence[object] = ()) -> list[Row]:
        with pool_connection(self.pool, self.timeout) as connection:
            if self.check is not None:
                parameters = self.check(parameters)
            return SyncExecutor(connection).rows(statement, parameters)


class PooledAsyncPsycopgExecutor:
    """Run each statement on a connection from an async psycopg pool. ``timeout`` is as for
    `PooledSyncExecutor`."""

    dialect: DriverDialect = "psycopg"

    def __init__(
        self,
        pool: AsyncPsycopgPool,
        *,
        timeout: float | None = None,
        check: StatementCheck | None = None,
    ) -> None:
        self.pool = pool
        self.timeout = timeout
        self.check = check

    def within(self, timeout: float) -> PooledAsyncPsycopgExecutor:
        """This executor, with each wait for a connection bounded by ``timeout`` seconds."""
        return PooledAsyncPsycopgExecutor(self.pool, timeout=timeout, check=self.check)

    def checked(self, check: StatementCheck) -> PooledAsyncPsycopgExecutor:
        """This executor, which runs `check` after each borrow and before each statement."""
        return PooledAsyncPsycopgExecutor(self.pool, timeout=self.timeout, check=check)

    async def rows(
        self, statement: DriverStatement, parameters: Sequence[object] = ()
    ) -> list[Row]:
        async with pool_connection(self.pool, self.timeout) as connection:
            if self.check is not None:
                parameters = self.check(parameters)
            return await AsyncPsycopgExecutor(connection).rows(statement, parameters)


class PooledAsyncpgExecutor:
    """Run each statement on a connection from an asyncpg pool.

    Every ``acquire()`` gets an explicit timeout, ``ASYNCPG_ACQUIRE_TIMEOUT_SECONDS`` unless
    ``within`` gives a shorter one.
    """

    dialect: DriverDialect = "asyncpg"

    def __init__(
        self,
        pool: AsyncpgPool,
        *,
        timeout: float = ASYNCPG_ACQUIRE_TIMEOUT_SECONDS,
        check: StatementCheck | None = None,
    ) -> None:
        self.pool = pool
        self.timeout = timeout
        self.check = check

    def within(self, timeout: float) -> PooledAsyncpgExecutor:
        """This executor, with each wait for a connection bounded by ``timeout`` seconds."""
        return PooledAsyncpgExecutor(self.pool, timeout=timeout, check=self.check)

    def checked(self, check: StatementCheck) -> PooledAsyncpgExecutor:
        """This executor, which runs `check` after each borrow and before each statement."""
        return PooledAsyncpgExecutor(self.pool, timeout=self.timeout, check=check)

    async def rows(
        self, statement: DriverStatement, parameters: Sequence[object] = ()
    ) -> list[Row]:
        connection = await self.pool.acquire(timeout=self.timeout)
        try:
            if self.check is not None:
                parameters = self.check(parameters)
            return await AsyncpgExecutor(connection).rows(statement, parameters)
        finally:
            await self.pool.release(connection)


# What asyncpg gives for the JSON string "x" with its default ``jsonb`` codec.
_JSONB_PROBE_TEXT = '"x"'
_JSONB_PROBE = f"SELECT '{_JSONB_PROBE_TEXT}'::jsonb AS value"
# For each asyncpg connection, whether its ``jsonb`` codec decodes values. A pool connection is
# keyed by the connection it wraps, so each physical connection asks one time.
_JSONB_DECODED: WeakKeyDictionary[object, bool] = WeakKeyDictionary()

_JSON_COLUMNS = frozenset(
    {
        "checkpoint_value",
        "children",
        "context",
        "details",
        "error",
        "input",
        "payload",
        "progress_value",
        "result",
        "results",
        "retry_dimensions",
        "retry_policy",
        "trace_context",
    }
)

# Statements whose result column is text, not JSON: the result of a task group snapshot.
_TEXT_RESULT_STATEMENTS = frozenset(
    SQL_STATEMENTS[name][1]
    for name in (
        "cancel_task_group_v2",
        "get_task_group_v2",
        "seal_task_group_v2",
        "task_group_for_task_v2",
    )
)


def _mapping_rows(
    description: Sequence[Sequence[object]] | None,
    rows: Sequence[Sequence[object]],
) -> list[Row]:
    columns = [str(column[0]) for column in description or ()]
    return [dict(zip(columns, cast(Sequence[Any], row), strict=True)) for row in rows]
