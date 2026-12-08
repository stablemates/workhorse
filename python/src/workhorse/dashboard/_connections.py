"""The connections that the dashboard host lends to each procedure."""

from __future__ import annotations

import contextlib
from collections.abc import Callable, Iterator
from contextvars import ContextVar
from threading import Lock
from typing import Any, Protocol, cast

from psycopg.pq import TransactionStatus
from psycopg_pool import ConnectionPool

from .._drivers import PsycopgConnection, SyncExecutor, _execute_options


class ConnectionSource(Protocol):
    def lend(self) -> contextlib.AbstractContextManager[PsycopgConnection]: ...


class _UnusableConnectionError(RuntimeError):
    """A factory or pool connection does not use autocommit or is not idle.

    The host finds this before a procedure or check uses the connection, or after a procedure
    returns normally.
    """


class _ConnectionWaitTimeoutError(RuntimeError):
    """A request waited for the factory connection longer than the bound of the host.

    Another request holds the lock: it runs a procedure, or the factory does not return. The
    request fails without a connection, so the host does not send its procedure.
    """


def _require_usable(connection: object, source: str) -> None:
    """Refuse a factory or pool connection before each procedure or check that uses it.

    A connection inside a transaction would hold each statement of the procedure in that
    transaction. If the transaction then rolls back, a mutation that answered 200 has no effect.
    """
    if getattr(connection, "autocommit", None) is not True:
        raise _UnusableConnectionError(
            f"dashboard {source} must give connections with autocommit=True"
        )
    if not _reusable(connection):
        raise _UnusableConnectionError(
            f"dashboard {source} gave a connection that is closed, broken, or inside a transaction"
        )


class _OneConnection:
    """The one connection that the application gave. The host never replaces it."""

    def __init__(self, connection: PsycopgConnection) -> None:
        self._connection = connection
        # A read runs as several statements in one transaction on the shared connection. The host
        # runs one procedure at a time, so a statement of another request cannot run inside that
        # transaction.
        self._lock = Lock()

    @contextlib.contextmanager
    def lend(self) -> Iterator[PsycopgConnection]:
        with self._lock:
            yield self._connection


def _require_usable_after(connection: object) -> None:
    """Refuse the result of a procedure that left its connection unusable.

    A procedure that starts a transaction and returns leaves its statements uncommitted. The host
    never commits a transaction of the procedure and never sends the procedure again, so the
    request fails.
    """
    if getattr(connection, "autocommit", None) is not True or not _reusable(connection):
        raise _UnusableConnectionError(
            "a dashboard procedure left its connection closed, broken, without autocommit, "
            "or inside a transaction"
        )


def _reusable(connection: object) -> bool:
    """Whether a connection that the host owns can run the next procedure.

    The host ends each transaction of its own before a procedure returns. A connection that is
    closed, broken, or still inside a transaction is in a state that the host does not know.
    """
    if getattr(connection, "closed", False) or getattr(connection, "broken", False):
        return False
    status = getattr(getattr(connection, "info", None), "transaction_status", None)
    return status is None or status == TransactionStatus.IDLE


class FactoryConnections:
    """One connection at a time from a factory, replaced after the host loses it.

    The host opens the first connection when a request first needs one. Before each use, the host
    checks the connection again, because the application can change a kept connection between two
    requests. If the connection does not use autocommit or is not idle, or if a procedure ends with
    the connection closed, broken, or not idle, the host closes it, and the next request gets a new
    connection. If a procedure returns normally and leaves the connection in such a state, its
    request also fails, because a transaction of the procedure did not commit. The host never sends
    a procedure again on the new connection.

    A request waits for the lock at most `wait_timeout_ms`, and then fails with
    `_ConnectionWaitTimeoutError`. Thus a factory that does not return, for example during a network
    outage, holds only the request that called it. The request that holds the lock is the only one
    that can replace the connection.

    A new connection can reach a different database. `generation` changes with each new connection,
    so the host checks compatibility on each new connection before a procedure uses it, and it does
    not use a health document that it read on an earlier connection. Call `generation`, `unchecked`
    and `checked` only while the connection is lent, because the lock of the lend protects them.
    """

    def __init__(self, factory: Callable[[], object], *, wait_timeout_ms: int) -> None:
        self._factory = factory
        self._wait_timeout_s = wait_timeout_ms / 1000
        self._connection: PsycopgConnection | None = None
        self._generation = 0
        self._checked_generation = 0
        self._lock = Lock()

    def generation(self) -> int:
        """The number of the lent connection. Each new connection from the factory adds one."""
        return self._generation

    def unchecked(self) -> bool:
        """Whether the lent connection has not passed the compatibility check."""
        return self._checked_generation != self._generation

    def checked(self) -> None:
        """Record that the lent connection passed the compatibility check."""
        self._checked_generation = self._generation

    @contextlib.contextmanager
    def lend(self) -> Iterator[PsycopgConnection]:
        if not self._lock.acquire(timeout=self._wait_timeout_s):
            raise _ConnectionWaitTimeoutError(
                "the dashboard host waited too long for its factory connection, because another "
                "request held it"
            )
        try:
            if self._connection is None:
                self._connection = cast(PsycopgConnection, self._factory())
                self._generation += 1
            connection = self._connection
            try:
                _require_usable(connection, "connection factory")
            except BaseException:
                self._connection = None
                _close(connection)
                raise
            try:
                yield connection
            except BaseException:
                # The error of the procedure stays the error of the request.
                if not _reusable(connection):
                    self._connection = None
                    _close(connection)
                raise
            try:
                _require_usable_after(connection)
            except _UnusableConnectionError:
                # The close ends the open transaction with no commit.
                self._connection = None
                _close(connection)
                raise
        finally:
            self._lock.release()


def _close(connection: object) -> None:
    close = getattr(connection, "close", None)
    if callable(close):
        # The connection is lost or in an unknown state, so an error of its close adds nothing.
        with contextlib.suppress(Exception):
            close()


class _PooledConnections:
    """One connection from the pool for each procedure, returned on every path.

    The pool decides what to do with a returned connection. psycopg_pool discards a connection that
    is closed or broken and opens another one. On a normal return, `pool.connection()` commits a
    transaction that is open on the connection. Thus, if a procedure returns normally and leaves the
    connection without autocommit or not idle, the host closes the connection before the pool gets
    it back, and the request fails. The pool then replaces the connection.
    """

    def __init__(self, pool: ConnectionPool[Any]) -> None:
        self._pool = pool

    @contextlib.contextmanager
    def lend(self) -> Iterator[PsycopgConnection]:
        with self._pool.connection() as connection:
            _require_usable(connection, "connection pool")
            # If the procedure raises, the pool rolls back a transaction that is open.
            yield cast(PsycopgConnection, connection)
            try:
                _require_usable_after(connection)
            except _UnusableConnectionError:
                # The close ends the open transaction with no commit.
                _close(connection)
                raise


def connection_source(connection: object, *, wait_timeout_ms: int) -> ConnectionSource:
    """Read the first argument of the host as a pool, a connection factory, or one connection.

    `wait_timeout_ms` bounds the wait of a request for a factory connection.
    """
    if isinstance(connection, ConnectionPool):
        return _PooledConnections(connection)
    # A psycopg connection is not callable. A factory, such as a function or a
    # functools.partial of psycopg.connect, has no cursor.
    if callable(connection) and not hasattr(connection, "cursor"):
        return FactoryConnections(connection, wait_timeout_ms=wait_timeout_ms)
    if getattr(connection, "autocommit", None) is not True:
        raise ValueError("dashboard connection must use autocommit=True")
    return _OneConnection(cast(PsycopgConnection, connection))


# The connection lent to the procedure that runs in this context, with the executor that lent it.
_LENT: ContextVar[tuple[LentExecutor, PsycopgConnection] | None] = ContextVar(
    "workhorse_dashboard_connection", default=None
)


class LentExecutor(SyncExecutor):
    """A `SyncExecutor` that runs each statement on the connection lent to the current procedure.

    With a pool, procedures of different requests run at the same time, each on its own connection.
    A context variable keeps each one on its own connection.
    """

    def __init__(self, source: ConnectionSource) -> None:
        # The connection changes for each procedure, so SyncExecutor.__init__ does not apply.
        self._options = _execute_options(None)
        self._source = source

    @property
    def source(self) -> ConnectionSource:
        return self._source

    @property
    def connection(self) -> PsycopgConnection:
        lent = _LENT.get()
        if lent is None or lent[0] is not self:
            raise RuntimeError("the dashboard host lent no connection to this procedure")
        return lent[1]

    @connection.setter
    def connection(self, _value: PsycopgConnection) -> None:
        raise AttributeError("the dashboard host lends the connection of each procedure")

    @contextlib.contextmanager
    def lend(self) -> Iterator[None]:
        """Lend a connection to the statements that run in this block."""
        with self._source.lend() as connection:
            token = _LENT.set((self, connection))
            try:
                yield
            finally:
                _LENT.reset(token)
