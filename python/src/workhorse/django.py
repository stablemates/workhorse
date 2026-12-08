"""Enqueue Workhorse tasks through the connection that Django already uses.

``enqueue()`` and ``enqueue_in_atomic()`` support Django 5.2 and 6.x. ``WorkhorseTaskBackend``, the
Django Tasks backend, needs Django 6.1. This module imports ``django.tasks`` only when a caller
asks for the backend.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, cast
from weakref import WeakSet

import django as _django
import psycopg
from django.core.exceptions import ImproperlyConfigured
from django.db import connections
from django.db.transaction import TransactionManagementError
from psycopg.pq import TransactionStatus

from ._compatibility import CachedCompatibilityCheck as _CachedCompatibilityCheck
from .client import Queue
from .types import EnqueueOptions, EnqueueResult, Json

if TYPE_CHECKING:
    from django.db.backends.base.base import BaseDatabaseWrapper

    from ._django_tasks import WorkhorseTaskBackend

__all__ = ["WorkhorseTaskBackend", "enqueue", "enqueue_in_atomic"]

# The first Django release whose Tasks interface the backend implements (ADR 0087).
_TASKS_BACKEND_MINIMUM = (6, 1)


def __getattr__(name: str) -> Any:
    # The backend subclasses Django's BaseTaskBackend, so its module imports django.tasks. Load it
    # only on request, so that the enqueue helpers stay usable on Django 5.2.
    if name == "WorkhorseTaskBackend":
        if _django.VERSION[:2] < _TASKS_BACKEND_MINIMUM:
            raise ImproperlyConfigured(
                "WorkhorseTaskBackend requires Django 6.1 or newer, and Django "
                f"{_django.get_version()} is installed. enqueue() and enqueue_in_atomic() of "
                "workhorse.django support Django 5.2."
            )
        from ._django_tasks import WorkhorseTaskBackend  # noqa: PLC0415

        return WorkhorseTaskBackend
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


# The Django connections whose Workhorse schema answered the compatibility query. A reconnect gives
# a new connection object, which asks again.
_COMPATIBLE_CONNECTIONS: WeakSet[psycopg.Connection[Any]] = WeakSet()


class _ConnectionCompatibility:
    """Ask a connection for compatibility one time, and remember an answer that accepts it.

    Each enqueue makes a new ``Queue``, so the cache of the queue alone asks again on each call. A
    refusal is not remembered, so the next call reports it again.
    """

    def __init__(self, connection: psycopg.Connection[Any], check: _CachedCompatibilityCheck):
        self._connection = connection
        self._check = check

    def assert_compatible(self, executor: Any = None) -> None:
        if self._connection in _COMPATIBLE_CONNECTIONS:
            return
        self._check.assert_compatible(executor)
        _COMPATIBLE_CONNECTIONS.add(self._connection)


def _enqueue_on(
    database: BaseDatabaseWrapper,
    task_type: str,
    payload: Json,
    options: EnqueueOptions | None,
    helper: str,
) -> EnqueueResult:
    """Check the raw connection of ``database``, then enqueue on it with a short-lived queue."""
    connection = database.connection
    if not isinstance(connection, psycopg.Connection):
        raise TypeError(f"{helper} requires Django's PostgreSQL Psycopg 3 backend")
    if connection.closed or database.closed_in_transaction:
        raise TransactionManagementError(
            "Django's atomic connection is closed"
            if database.in_atomic_block
            else "Django's connection is closed"
        )
    database.validate_no_broken_transaction()
    queue = Queue(connection)
    queue._compatibility = cast(
        _CachedCompatibilityCheck, _ConnectionCompatibility(connection, queue._compatibility)
    )
    return queue.enqueue_with_result(task_type, payload, options)


def _require_atomic(database: BaseDatabaseWrapper, helper: str) -> None:
    if not database.in_atomic_block or database.get_autocommit():
        raise TransactionManagementError(f"{helper} requires transaction.atomic(using=alias)")


def enqueue_in_atomic(
    task_type: str,
    payload: Json,
    *,
    using: str,
    options: EnqueueOptions | None = None,
) -> EnqueueResult:
    """Borrow the selected atomic block's connection for this enqueue only.

    Outside ``transaction.atomic(using=using)``, raise ``TransactionManagementError``.
    """
    database = connections[using]
    database.validate_thread_sharing()
    _require_atomic(database, "enqueue_in_atomic")
    return _enqueue_on(database, task_type, payload, options, "enqueue_in_atomic")


def enqueue(
    task_type: str,
    payload: Json,
    *,
    using: str = "default",
    options: EnqueueOptions | None = None,
) -> EnqueueResult:
    """Enqueue on the connection of the Django database alias ``using``.

    Inside ``transaction.atomic(using=using)``, behave as ``enqueue_in_atomic()``: the task commits
    or rolls back with the atomic block. Outside an atomic block, enqueue in autocommit, so the task
    commits at once.
    """
    database = connections[using]
    database.validate_thread_sharing()
    if database.in_atomic_block:
        _require_atomic(database, "enqueue")
    elif not database.get_autocommit():
        raise TransactionManagementError(
            "enqueue requires autocommit or transaction.atomic(using=alias)"
        )
    else:
        return _enqueue_standalone(database, task_type, payload, options)
    return _enqueue_on(database, task_type, payload, options, "enqueue")


def _refuse_an_open_transaction(database: BaseDatabaseWrapper) -> None:
    """Refuse a transaction that SQL began, such as a cursor that ran BEGIN.

    Django stays in autocommit outside an atomic block then. An enqueue there would roll back with
    that transaction.
    """
    raw = database.connection
    if (
        isinstance(raw, psycopg.Connection)
        and not raw.closed
        and raw.info.transaction_status != TransactionStatus.IDLE
    ):
        raise TransactionManagementError(
            "enqueue outside transaction.atomic(using=alias) requires a connection with no open "
            "transaction"
        )


def _enqueue_standalone(
    database: BaseDatabaseWrapper,
    task_type: str,
    payload: Json,
    options: EnqueueOptions | None,
) -> EnqueueResult:
    """Enqueue outside an atomic block, so the task commits at once.

    Django's cursor path runs the ``CONN_HEALTH_CHECKS`` check and replaces a connection that
    PostgreSQL closed. This path borrows the raw connection, so it does the same first. A failed
    statement is not sent again. A later call gets a new connection.
    """
    if database.connection is not None and not isinstance(database.connection, psycopg.Connection):
        # _enqueue_on names the backend that this helper requires.
        return _enqueue_on(database, task_type, payload, options, "enqueue")
    # The transaction check comes before the health check. A failed statement in a transaction
    # that SQL began fails the health probe too, and the probe would close the caller's
    # transaction instead of refusing.
    _refuse_an_open_transaction(database)
    if database.connection is not None and database.connection.closed:
        database.close()
    database.close_if_health_check_failed()
    database.ensure_connection()
    # A replacement connection takes the AUTOCOMMIT setting of the alias, which can differ from
    # the mode the caller set on the connection that it replaced.
    if not database.get_autocommit():
        raise TransactionManagementError(
            "enqueue requires autocommit or transaction.atomic(using=alias)"
        )
    _refuse_an_open_transaction(database)
    try:
        return _enqueue_on(database, task_type, payload, options, "enqueue")
    except psycopg.Error:
        # Django checks the connection at the end of the request only after an error.
        database.errors_occurred = True
        raise
