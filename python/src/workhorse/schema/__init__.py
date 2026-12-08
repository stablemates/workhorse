"""Install and migrate the Workhorse schema without Node.js.

The runner sends the queries of the schema plan that this package embeds
(``workhorse/schema-plan.json``), as ADR 0128 records. Run it as a deployment step, from the
``workhorse-schema`` command or from these functions. The application never installs or migrates
the schema at startup. ``workhorse schema status`` and ``workhorse schema contract`` stay in the
Node.js CLI of ``@stablemates/workhorse``.

The functions are synchronous. A run is one deployment step that owns one dedicated connection, so
an asynchronous program calls them with ``asyncio.to_thread``.
"""

from __future__ import annotations

from typing import Any

import psycopg

from ._runner import (
    SchemaConnectionError,
    SchemaError,
    SchemaMigration,
    SchemaMigrationStepError,
    check_connection as _check_connection,
    check_format as _check_format,
    check_lock_timeout as _check_lock_timeout,
    connect as _connect,
    embedded_schema_plan as _embedded_schema_plan,
    install as _install,
    migrate as _migrate,
)


def install_schema(database: str | psycopg.Connection[Any]) -> None:
    """Install the current schema into a clean database.

    ``database`` is a connection string, or a psycopg connection in autocommit mode and outside a
    transaction. With a connection string, the function opens one connection and closes it after
    the run. If it cannot open the connection, it raises `SchemaConnectionError`, whose message
    holds no text of the connection string. A database that already holds the current schema is
    left unchanged. A database with another schema raises `SchemaError`, whose message is the
    sentence of the refusal. If the install script fails, the function ends the transaction of the
    script and raises the driver error, so the connection of the caller is usable again.
    """
    plan = _embedded_schema_plan()
    _check_format(plan)
    if isinstance(database, str):
        with _connect(database) as connection:
            _install(connection, plan)
        return
    _check_connection(database)
    _install(database, plan)


def migrate_schema(
    database: str | psycopg.Connection[Any], *, lock_timeout_ms: int | None = None
) -> SchemaMigration:
    """Apply the additive migrations from the installed version, and stop before a contract step.

    ``database`` is as for `install_schema`. ``lock_timeout_ms`` bounds how long one statement of
    a step waits for a table lock, in milliseconds. The default is the plan's default, 5000. A step
    that fails raises `SchemaMigrationStepError`, with the driver error as its ``__cause__``. A
    contract step is not applied: the result names it in ``contract_stop``, and
    ``workhorse schema contract`` applies it.
    """
    plan = _embedded_schema_plan()
    _check_format(plan)
    if lock_timeout_ms is not None:
        _check_lock_timeout(lock_timeout_ms)
    if isinstance(database, str):
        with _connect(database) as connection:
            return _migrate(connection, plan, lock_timeout_ms)
    _check_connection(database)
    return _migrate(database, plan, lock_timeout_ms)


__all__ = [
    "SchemaConnectionError",
    "SchemaError",
    "SchemaMigration",
    "SchemaMigrationStepError",
    "install_schema",
    "migrate_schema",
]
