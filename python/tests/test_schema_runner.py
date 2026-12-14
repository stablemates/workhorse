"""Unit and command tests of the schema runner. The conformance scenarios are in
``test_schema_runner_conformance.py``."""

from __future__ import annotations

import codecs
import io
import ipaddress
import json
import os
import select
import socket
import ssl
import struct
import subprocess
import sys
import threading
import time
import traceback
import zipfile
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast
from urllib.parse import urlsplit, urlunsplit

import psycopg
import pytest
import tomli

import workhorse.schema
from workhorse.schema import (
    SchemaConnectionError,
    SchemaError,
    SchemaMigration,
    _cli,
    _runner,
    install_schema,
    migrate_schema,
)
from workhorse.schema._runner import (
    PLAN_FORMAT_UNSUPPORTED,
    SchemaPlan,
    SchemaPlanStep,
    embedded_schema_plan,
    fill,
)

REPOSITORY = Path(__file__).parents[2]
PLAN = embedded_schema_plan()
FIXTURE: dict[str, Any] = json.loads((REPOSITORY / "protocol/v1/schema-runner.json").read_text())


# Placeholder rendering


def test_fill_writes_integers_as_decimal_digits() -> None:
    assert fill("v{a} v{b} v{c}", {"a": 109, "b": -1, "c": 0}) == "v109 v-1 v0"


def test_fill_writes_a_string_without_quotes_and_none_as_null() -> None:
    template = "{file} finished at version {finishedVersion} instead of {toVersion}"
    assert (
        fill(template, {"file": "0102-x.sql", "finishedVersion": None, "toVersion": 110})
        == "0102-x.sql finished at version null instead of 110"
    )


def test_fill_refuses_a_missing_value_and_a_bool() -> None:
    with pytest.raises(KeyError, match=r"no value for \{version\}"):
        fill("No step starts at {version}", {})
    with pytest.raises(TypeError):
        fill("{flag}", {"flag": True})


def test_fill_gives_each_sentence_of_the_plan_its_values() -> None:
    messages = PLAN["messages"]
    assert (
        fill(
            messages["stepFinishedShort"],
            {"file": "f.sql", "finishedVersion": None, "toVersion": 7},
        )
        == "Workhorse migration f.sql finished at version null instead of 7"
    )
    assert (
        fill(messages["stepLockTimeout"], {"lockTimeoutMs": 250})
        == " because it waited longer than 250ms for a lock. Another transaction holds the table;"
        " end it and rerun the migration"
    )


# The format refusal


def test_the_runner_holds_the_format_refusal_of_the_plan_that_it_embeds() -> None:
    assert PLAN["messages"]["planFormatUnsupported"] == PLAN_FORMAT_UNSUPPORTED


def test_the_embedded_plan_is_the_schema_plan_of_the_repository() -> None:
    assert json.loads((REPOSITORY / "sql/schema-plan.json").read_text()) == PLAN
    assert PLAN["formatVersion"] == 1


class RecordingConnection:
    """A connection that records each query and gives the rows that ``answer`` gives."""

    def __init__(self, answer: Callable[[str], list[dict[str, Any]]] | None = None) -> None:
        self.sent: list[str] = []
        self.answer = answer

    def send(self, query: str) -> list[dict[str, Any]]:
        self.sent.append(query)
        if self.answer is None:
            raise AssertionError(f"the runner sent a query: {query[:60]}")
        return self.answer(query)


@pytest.fixture
def recording(monkeypatch: pytest.MonkeyPatch) -> Iterator[RecordingConnection]:
    connection = RecordingConnection()
    monkeypatch.setattr(_runner, "send", lambda _connection, query: connection.send(query))
    yield connection


def with_format(version: object) -> SchemaPlan:
    plan = cast(dict[str, Any], dict(PLAN))
    if version is None:
        del plan["formatVersion"]
    else:
        plan["formatVersion"] = version
    return cast(SchemaPlan, plan)


@pytest.mark.parametrize(
    ("version", "text"),
    [(2, "2"), ("1", '"1"'), (True, "true"), (None, "null"), (2.0, "2"), (1.5, "1.5")],
)
def test_a_plan_in_another_format_is_refused_before_any_query(
    monkeypatch: pytest.MonkeyPatch,
    recording: RecordingConnection,
    version: object,
    text: str,
) -> None:
    refusal = f"Workhorse schema plan format {text} is not supported. This runner reads format 1."
    plan = with_format(version)
    connection = cast(psycopg.Connection[Any], recording)
    with pytest.raises(SchemaError, match=f"^{refusal.replace('.', r'\.')}$"):
        _runner.install(connection, plan)
    with pytest.raises(SchemaError, match="is not supported"):
        _runner.migrate(connection, plan, None)
    with pytest.raises(SchemaError, match="is not supported"):
        _runner.apply_step(connection, plan, 24)

    # The public functions refuse it before they connect.
    def no_connection(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("the runner connected")

    monkeypatch.setattr(psycopg, "connect", no_connection)
    monkeypatch.setattr(workhorse.schema, "_embedded_schema_plan", lambda: plan)
    with pytest.raises(SchemaError, match="is not supported"):
        install_schema("postgresql://localhost/none")
    with pytest.raises(SchemaError, match="is not supported"):
        migrate_schema("postgresql://localhost/none")
    assert recording.sent == []


def test_a_json_number_one_is_the_format_one() -> None:
    _runner.check_format(with_format(1.0))


# The lock timeout


def step_from(version: int) -> SchemaPlanStep:
    return next(step for step in PLAN["steps"] if step["fromVersion"] == version)


def answering_versions(versions: Iterator[int]) -> Callable[[str], list[dict[str, Any]]]:
    """Answer the support query, the version reads, and each step."""

    def answer(query: str) -> list[dict[str, Any]]:
        if query == PLAN["postgres"]["supportQuery"]["sql"]:
            return [{"number": "170000", "version": "17.0"}]
        if query == PLAN["reads"]["schemaVersion"]["sql"]:
            return [{"version": next(versions)}]
        return []

    return answer


def test_each_step_query_gets_the_lock_timeout_in_place_of_the_placeholder(
    recording: RecordingConnection,
) -> None:
    current = PLAN["currentVersion"]
    start = current - 3
    recording.answer = answering_versions(iter(range(start, current + 1)))
    connection = cast(psycopg.Connection[Any], recording)
    result = _runner.migrate(connection, PLAN, 250)

    assert result == SchemaMigration(
        start_version=start, finished_version=current, contract_stop=None
    )
    placeholder = PLAN["migrate"]["lockTimeout"]["placeholder"]
    expected = [
        query.replace(placeholder, "250")
        for version in range(start, current)
        for query in step_from(version)["queries"]
    ]
    assert any("SET LOCAL lock_timeout = 250;" in query for query in expected)
    assert [query for query in recording.sent if query in expected] == expected
    assert all(placeholder not in query for query in recording.sent)


def versions_from_last_transactional_step() -> Iterator[int]:
    start = next(
        step["fromVersion"]
        for step in reversed(PLAN["steps"])
        if step["execution"] == "transactional"
    )
    return iter(range(start, PLAN["currentVersion"] + 1))


def test_the_default_lock_timeout_is_the_default_of_the_plan(
    recording: RecordingConnection,
) -> None:
    recording.answer = answering_versions(versions_from_last_transactional_step())
    _runner.migrate(cast(psycopg.Connection[Any], recording), PLAN, None)
    default = PLAN["migrate"]["lockTimeout"]["defaultMs"]
    assert default == 5000
    assert any(f"SET LOCAL lock_timeout = {default};" in query for query in recording.sent)


def test_a_lock_timeout_of_zero_sends_no_limit(
    monkeypatch: pytest.MonkeyPatch, recording: RecordingConnection
) -> None:
    # 0 is not the default: as `lockTimeoutMs: 0` of TypeScript, it sets no limit.
    recording.answer = answering_versions(versions_from_last_transactional_step())
    monkeypatch.setattr(workhorse.schema, "_check_connection", lambda _connection: None)
    migrate_schema(cast(psycopg.Connection[Any], recording), lock_timeout_ms=0)
    steps = [query for query in recording.sent if query.startswith("BEGIN")]
    assert steps
    assert all("SET LOCAL lock_timeout = 0;" in query for query in steps)


@pytest.mark.parametrize("timeout", [-1, True, "250", 2.5])
def test_a_lock_timeout_that_is_not_a_whole_number_of_milliseconds_is_refused(
    monkeypatch: pytest.MonkeyPatch, timeout: object
) -> None:
    def no_connection(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("the runner connected")

    monkeypatch.setattr(psycopg, "connect", no_connection)
    with pytest.raises(ValueError, match="lock_timeout_ms"):
        migrate_schema("postgresql://localhost/none", lock_timeout_ms=cast(int, timeout))


def test_a_contract_step_stops_the_run_and_is_not_applied(
    recording: RecordingConnection,
) -> None:
    recording.answer = answering_versions(iter([23, 24]))
    result = _runner.migrate(cast(psycopg.Connection[Any], recording), PLAN, None)
    stop = step_from(24)
    assert result == SchemaMigration(
        start_version=23, finished_version=24, contract_stop=stop["contractStop"]
    )
    assert stop["queries"][0] not in recording.sent
    assert _runner.migrate_report(PLAN, result) == (
        f"Migrated Workhorse schema v23 to v24. {stop['contractStop']}"
    )


# The simple query protocol


def test_a_script_with_more_than_one_statement_goes_as_one_simple_query(
    database_url: str,
) -> None:
    # `prepare_threshold=0` prepares each statement that psycopg may prepare, and a prepared
    # statement holds one statement only. A client-side cursor factory does not change the path.
    with psycopg.connect(
        database_url, autocommit=True, prepare_threshold=0, cursor_factory=psycopg.ClientCursor
    ) as connection:
        for _ in range(3):
            rows = _runner.send(
                connection,
                "CREATE TEMP TABLE IF NOT EXISTS probe (value text); "
                "INSERT INTO probe VALUES (format('%I', 'a')); SELECT 1 AS one",
            )
            assert rows == [] or rows == [{"one": 1}]
        assert connection.execute("SELECT count(*) FROM pg_prepared_statements").fetchone() == (0,)
        assert connection.execute("SELECT count(*), min(value) FROM probe").fetchone() == (3, "a")


def test_a_caller_connection_must_be_in_autocommit_mode_and_outside_a_transaction(
    database_url: str,
) -> None:
    with psycopg.connect(database_url) as connection:
        with pytest.raises(ValueError, match="autocommit"):
            migrate_schema(connection)
        with pytest.raises(ValueError, match="autocommit"):
            install_schema(connection)
    with psycopg.connect(database_url, autocommit=True) as connection:
        connection.execute("BEGIN")
        with pytest.raises(ValueError, match="inside a transaction"):
            migrate_schema(connection)
        connection.execute("ROLLBACK")
        result = migrate_schema(connection)
        assert result == SchemaMigration(
            start_version=PLAN["currentVersion"],
            finished_version=PLAN["currentVersion"],
            contract_stop=None,
        )
        # The run leaves the connection of the caller open and outside a transaction.
        assert not connection.closed
        assert connection.info.transaction_status == psycopg.pq.TransactionStatus.IDLE


def test_the_runner_uses_utf8_whatever_client_encoding_the_url_sets(database_url: str) -> None:
    separator = "&" if "?" in database_url else "?"
    latin1_url = f"{database_url}{separator}client_encoding=LATIN1"
    with psycopg.connect(latin1_url, autocommit=True) as connection:
        assert connection.info.encoding != "utf-8"
        connection.execute("DROP SCHEMA workhorse CASCADE")
        # A caller connection in another encoding is refused before any step.
        with pytest.raises(ValueError, match="client encoding"):
            install_schema(connection)
        with pytest.raises(ValueError, match="client encoding"):
            migrate_schema(connection)
    # With a URL, the runner opens its session in UTF8.
    install_schema(latin1_url)
    with psycopg.connect(database_url) as connection:
        assert connection.execute("SELECT version FROM workhorse.schema_version").fetchall() == [
            (PLAN["currentVersion"],)
        ]


def test_a_caller_connection_in_another_unicode_encoding_still_works(database_url: str) -> None:
    with psycopg.connect(database_url, autocommit=True, client_encoding="GB18030") as connection:
        assert connection.info.encoding != "utf-8"
        connection.execute("DROP SCHEMA workhorse CASCADE")
        install_schema(connection)
        assert connection.execute("SELECT version FROM workhorse.schema_version").fetchall() == [
            (PLAN["currentVersion"],)
        ]


def test_a_failed_install_leaves_the_connection_of_the_caller_usable(database_url: str) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        connection.execute("DROP SCHEMA workhorse CASCADE")
        # The install script starts its transaction, and its first statement that writes fails.
        connection.execute("SET default_transaction_read_only = on")
        with pytest.raises(psycopg.errors.ReadOnlySqlTransaction):
            install_schema(connection)
        assert connection.info.transaction_status == psycopg.pq.TransactionStatus.IDLE
        connection.execute("SET default_transaction_read_only = off")
        install_schema(connection)
        assert connection.execute("SELECT version FROM workhorse.schema_version").fetchall() == [
            (PLAN["currentVersion"],)
        ]


# The command line


def run_command(args: list[str], environment: dict[str, str] | None = None) -> tuple[int, str, str]:
    stdout = io.StringIO()
    stderr = io.StringIO()
    code = _cli.run(args, environment=environment or {}, stdout=stdout, stderr=stderr)
    return code, stdout.getvalue(), stderr.getvalue()


def test_the_command_prints_its_help() -> None:
    assert run_command([]) == (0, _cli.SCHEMA_HELP, "")
    assert run_command(["--help"]) == (0, _cli.SCHEMA_HELP, "")
    assert run_command(["-h"]) == (0, _cli.SCHEMA_HELP, "")
    assert run_command(["install", "--help"]) == (0, _cli.SCHEMA_INSTALL_HELP, "")
    assert run_command(["migrate", "-h"]) == (0, _cli.SCHEMA_MIGRATE_HELP, "")


@pytest.mark.parametrize(
    ("args", "message"),
    [
        (["upgrade"], _cli.UNKNOWN_COMMAND),
        # An empty command word, as `workhorse schema ''` of Node.js.
        ([""], "Unexpected schema argument: argument"),
        (["migrate", ""], "Unexpected schema migrate argument: argument"),
        (["--verbose"], _cli.UNKNOWN_COMMAND),
        # A usage error never repeats an argument. Node.js does not repeat it either.
        (["--help", "install"], "Unexpected schema argument: argument"),
        (["install", "now"], "Unexpected schema install argument: argument"),
        (["install", "--", "now"], "Unexpected schema install argument: argument"),
        (["migrate", "--yes"], "Unknown schema migrate option: --yes"),
        (["migrate", "-x"], "Unknown schema migrate option: -x"),
        (["migrate", "--database-url"], "--database-url requires a value"),
        (["migrate", "--database-url", "--help"], "--database-url requires a value"),
        (["migrate", "--database-url="], "--database-url requires a value"),
        # Node.js names the option as its declaration "-h, --help" starts.
        (["migrate", "--help=yes"], "-h requires a value"),
        (["migrate", "--help="], "-h requires a value"),
        # Node.js names an option by the start that matches `--?[\w-]+`, else by "option".
        (["migrate", "-h=yes"], "Unknown schema migrate option: option"),
        (["migrate", "--a.b=c"], "Unknown schema migrate option: --a"),
        (["migrate", "-hd"], "Unknown schema migrate option: -d"),
        (
            ["migrate"],
            "No database URL. Pass --database-url, or set WORKHORSE_DATABASE_URL or DATABASE_URL.",
        ),
        (
            ["status"],
            'The schema status command is only in the Node.js CLI. Run "workhorse schema status"'
            " from @stablemates/workhorse.",
        ),
        (
            ["contract", "--yes"],
            'The schema contract command is only in the Node.js CLI. Run "workhorse schema'
            ' contract" from @stablemates/workhorse.',
        ),
    ],
)
def test_a_usage_error_exits_with_the_usage_code(args: list[str], message: str) -> None:
    assert run_command(args) == (64, "", f"Error: {message}\n")


def test_an_empty_workhorse_database_url_wins_over_database_url() -> None:
    environment = {"WORKHORSE_DATABASE_URL": "", "DATABASE_URL": "postgresql://localhost/x"}
    code, _, stderr = run_command(["install"], environment)
    assert code == 64
    assert stderr.startswith("Error: No database URL.")


def unreachable_url(database_url: str) -> str:
    parsed = urlsplit(database_url)
    return urlunsplit(parsed._replace(netloc=f"{parsed.username}@127.0.0.1:1"))


@pytest.mark.parametrize(
    ("args", "environment", "source"),
    [
        (["--database-url", "URL"], {}, "the --database-url option"),
        (["--database-url=URL"], {}, "the --database-url option"),
        ([], {"WORKHORSE_DATABASE_URL": "URL", "DATABASE_URL": "x"}, "$WORKHORSE_DATABASE_URL"),
        ([], {"DATABASE_URL": "URL"}, "$DATABASE_URL"),
    ],
)
def test_a_failed_connection_names_the_source_of_the_url(
    args: list[str], environment: dict[str, str], source: str
) -> None:
    url = unreachable_url("postgresql://workhorse@localhost:5432/workhorse")
    code, stdout, stderr = run_command(
        ["migrate", *(arg.replace("URL", url) for arg in args)],
        {name: value.replace("URL", url) for name, value in environment.items()},
    )
    assert (code, stdout) == (1, "")
    assert stderr == (
        "Error: Could not reach PostgreSQL at 127.0.0.1:1 (ECONNREFUSED)."
        f" The database URL came from {source}.\n"
    )


MARKER = "pw-6d1f0c-marker"
"""A password that the command must never print."""


def with_password(database_url: str, password: str) -> str:
    parsed = urlsplit(database_url)
    return urlunsplit(
        parsed._replace(netloc=f"{parsed.username}:{password}@{parsed.hostname}:{parsed.port}")
    )


INVALID = "Could not connect to PostgreSQL: the database URL is not valid."

CONNECTION_FAILURES = pytest.mark.parametrize(
    ("url", "sentence"),
    [
        (f"postgresql://workhorse:{MARKER}%ZZ@localhost/db", INVALID),
        (f"postgresql:/workhorse:{MARKER}@localhost/db", INVALID),
        (f"postgresql://workhorse:{MARKER}@localhost:99999/db", INVALID),
        (f"postgresql://workhorse:{MARKER}@localhost:abc/db", INVALID),
        (f"postgresql://workhorse:{MARKER}@localhost/db?sslmode={MARKER}", INVALID),
        # A missing "@" makes the password the port.
        (f"postgresql://workhorse:{MARKER}/db", INVALID),
        (f"postgresql://{MARKER}@localhost/db?password=%00", INVALID),
        (
            f"postgresql://workhorse:{MARKER}@{MARKER}.invalid/db",
            "Could not reach PostgreSQL (ENOTFOUND).",
        ),
        (f"host=/nonexistent password={MARKER}", "Could not reach PostgreSQL (ENOENT)."),
        (
            "BAD_PASSWORD",
            "PostgreSQL refused the connection: password authentication failed (28P01).",
        ),
    ],
)
"""Connection strings that put the password into the text of the driver error."""


@CONNECTION_FAILURES
@pytest.mark.parametrize("variable", ["--database-url", "DATABASE_URL"])
def test_a_failed_connection_never_prints_the_url_or_the_password(
    database_url: str, url: str, sentence: str, variable: str, tmp_path: Path
) -> None:
    if url == "BAD_PASSWORD":
        url = with_password(database_url, MARKER)
    environment = {
        name: value
        for name, value in os.environ.items()
        if name not in {"WORKHORSE_DATABASE_URL", "DATABASE_URL"}
    }
    args = ["migrate"]
    if variable == "DATABASE_URL":
        environment["DATABASE_URL"] = url
        source = "$DATABASE_URL"
    else:
        args += ["--database-url", url]
        source = "the --database-url option"
    result = subprocess.run(
        [sys.executable, "-m", "workhorse.schema", *args],
        check=False,
        cwd=tmp_path,
        env=environment,
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert MARKER not in result.stdout
    assert MARKER not in result.stderr
    assert (result.returncode, result.stdout, result.stderr) == (
        1,
        "",
        f"Error: {sentence} The database URL came from {source}.\n",
    )


def assert_no_marker_in(error: SchemaConnectionError, marker: str) -> None:
    """The marker is not in the text, the representation, or the traceback of ``error``."""
    assert marker not in str(error)
    assert marker not in repr(error)
    assert marker not in "".join(traceback.format_exception(error))
    assert error.__cause__ is None
    assert error.__context__ is None
    # The driver error is still there for a caller that needs it.
    assert isinstance(error.driver_error, psycopg.Error)


@CONNECTION_FAILURES
def test_the_public_functions_never_put_the_password_into_a_connection_error(
    database_url: str, url: str, sentence: str
) -> None:
    if url == "BAD_PASSWORD":
        url = with_password(database_url, MARKER)
    with pytest.raises(SchemaConnectionError) as installed:
        install_schema(url)
    with pytest.raises(SchemaConnectionError) as migrated:
        migrate_schema(url)
    for error in (installed.value, migrated.value):
        assert str(error) == sentence
        assert_no_marker_in(error, MARKER)
        assert isinstance(error, SchemaError)


STARTUP_MARKER = "pw-startup-91c3-marker"


def _read_exactly(connection: socket.socket, size: int) -> bytes:
    data = b""
    while len(data) < size:
        chunk = connection.recv(size - len(data))
        if not chunk:
            raise EOFError
        data += chunk
    return data


@pytest.fixture
def refusing_server(request: pytest.FixtureRequest) -> Iterator[int]:
    """A PostgreSQL protocol stub that answers each startup with an ErrorResponse.

    The message of the response quotes the password, as a proxy can do. ``request.param`` is the
    SQLSTATE of the response, or ``None`` for a response without one. Give the port.
    """
    sqlstate = cast(str | None, request.param)
    fields = b"SFATAL\0"
    if sqlstate is not None:
        fields += b"C" + sqlstate.encode() + b"\0"
    fields += b"Mproxy rejected password=" + STARTUP_MARKER.encode() + b"\x1b[31m\0\0"
    response = b"E" + struct.pack("!I", len(fields) + 4) + fields
    encryption_requests = (struct.pack("!I", 80877103), struct.pack("!I", 80877104))
    server = socket.create_server(("127.0.0.1", 0))
    server.settimeout(10)

    def answer() -> None:
        while True:
            try:
                connection, _ = server.accept()
            except OSError:
                return
            with connection:
                connection.settimeout(10)
                try:
                    while True:
                        (size,) = struct.unpack("!I", _read_exactly(connection, 4))
                        body = _read_exactly(connection, size - 4)
                        if body[:4] not in encryption_requests:
                            break
                        # Refuse SSL and GSS encryption, so that libpq sends the startup message.
                        connection.sendall(b"N")
                    connection.sendall(response)
                except (OSError, EOFError):
                    continue

    thread = threading.Thread(target=answer, daemon=True)
    thread.start()
    try:
        yield server.getsockname()[1]
    finally:
        server.close()
        thread.join(timeout=10)


STARTUP_SQLSTATES = pytest.mark.parametrize(
    "refusing_server", ["28P01", "57P03", "XX000", "ZZ999", None], indirect=True
)
"""Startup refusals with a known, an unknown, and no SQLSTATE."""


@STARTUP_SQLSTATES
def test_a_startup_error_of_the_server_never_reaches_a_connection_error(
    refusing_server: int,
) -> None:
    url = f"postgresql://workhorse:{STARTUP_MARKER}@127.0.0.1:{refusing_server}/db?sslmode=prefer"
    with pytest.raises(SchemaConnectionError) as installed:
        install_schema(url)
    with pytest.raises(SchemaConnectionError) as migrated:
        migrate_schema(url)
    for error in (installed.value, migrated.value):
        assert str(error) == "Could not connect to PostgreSQL."
        assert_no_marker_in(error, STARTUP_MARKER)
        # The marker is in the driver error, so the stub did quote the password.
        assert STARTUP_MARKER in str(error.driver_error)


@STARTUP_SQLSTATES
def test_the_command_never_prints_a_startup_error_of_the_server(
    refusing_server: int, tmp_path: Path
) -> None:
    url = f"postgresql://workhorse:{STARTUP_MARKER}@127.0.0.1:{refusing_server}/db"
    result = subprocess.run(
        [sys.executable, "-m", "workhorse.schema", "install", "--database-url", url],
        check=False,
        cwd=tmp_path,
        env={name: value for name, value in os.environ.items() if name != "DATABASE_URL"},
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert STARTUP_MARKER not in result.stdout + result.stderr
    assert (result.returncode, result.stdout, result.stderr) == (
        1,
        "",
        "Error: Could not connect to PostgreSQL. The database URL came from the --database-url"
        " option.\n",
    )


ZONE_MARKER = "pw-zone-4e2a7b-marker"
"""An IPv6 scope ID (zone) that the runner must never print."""

REFUSED_TAIL = (
    " failed: Connection refused\n\tIs the server running on that host and accepting TCP/IP"
    " connections?"
)


@pytest.mark.parametrize(
    ("server", "address"),
    [
        (f'"fe80::1%{ZONE_MARKER}", port 5432', "fe80::1:5432"),
        (f'"db.example" (fe80::1%{ZONE_MARKER}), port 5432', "fe80::1:5432"),
        ('"fe80::1%000000000002", port 1', "fe80::1:1"),
        ('"127.0.0.1", port 1', "127.0.0.1:1"),
    ],
)
def test_the_address_of_a_refused_connection_has_no_zone(server: str, address: str) -> None:
    # The text of libpq 14 and later for a refused TCP connection. libpq writes the zone of the
    # host or the hostaddr as the connection string gives it.
    error = psycopg.OperationalError(
        f"connection failed: connection to server at {server}{REFUSED_TAIL}"
    )
    sentence = _runner.describe_connection_failure(error)
    assert sentence == f"Could not reach PostgreSQL at {address} (ECONNREFUSED)."
    assert "%" not in sentence


def test_the_public_functions_never_put_a_zone_into_a_connection_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    message = (
        f'connection failed: connection to server at "fe80::1%{ZONE_MARKER}", port 1{REFUSED_TAIL}'
    )

    def refuse(*_args: object, **_kwargs: object) -> psycopg.Connection[Any]:
        raise psycopg.OperationalError(message)

    monkeypatch.setattr(_runner.psycopg, "connect", refuse)
    url = f"postgresql://workhorse:{ZONE_MARKER}@[fe80::1%25{ZONE_MARKER}]:1/db"
    with pytest.raises(SchemaConnectionError) as installed:
        install_schema(url)
    with pytest.raises(SchemaConnectionError) as migrated:
        migrate_schema(url)
    for error in (installed.value, migrated.value):
        assert str(error) == "Could not reach PostgreSQL at fe80::1:1 (ECONNREFUSED)."
        assert_no_marker_in(error, ZONE_MARKER)
        assert ZONE_MARKER in str(error.driver_error)


def _link_local_with_refusal() -> tuple[str, int] | None:
    """A link-local IPv6 address of this host and the index of its interface, or ``None``.

    The address must refuse a TCP connection to port 1, so that libpq reports a refusal.
    """
    try:
        lines = Path("/proc/net/if_inet6").read_text().splitlines()
    except OSError:
        return None
    for line in lines:
        fields = line.split()
        # The fields are the address, the interface index, the prefix length, the scope, the
        # flags, and the interface name. Scope 0x20 is link-local.
        if len(fields) != 6 or fields[3] != "20":
            continue
        address = str(ipaddress.IPv6Address(bytes.fromhex(fields[0])))
        index = int(fields[1], 16)
        with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as probe:
            probe.settimeout(2)
            try:
                probe.connect((address, 1, 0, index))
            except ConnectionRefusedError:
                return address, index
            except OSError:
                continue
    return None


@pytest.fixture
def zoned_refusal() -> tuple[str, str]:
    """A connection string to a closed port at a zoned link-local address, and the address.

    The zone is the interface index with leading zeros. libpq accepts it and writes it as given,
    so the zone is a marker.
    """
    found = _link_local_with_refusal()
    if found is None:
        pytest.skip("this host has no link-local IPv6 address that refuses a connection")
    address, index = found
    zone = f"{index:016d}"
    return f"postgresql://workhorse:{MARKER}@[{address}%25{zone}]:1/db?connect_timeout=5", address


def test_a_real_refusal_at_a_zoned_address_never_shows_the_zone(
    zoned_refusal: tuple[str, str],
) -> None:
    url, address = zoned_refusal
    zone = url.split("%25", 1)[1].split("]", 1)[0]
    with pytest.raises(SchemaConnectionError) as installed:
        install_schema(url)
    with pytest.raises(SchemaConnectionError) as migrated:
        migrate_schema(url)
    for error in (installed.value, migrated.value):
        # libpq wrote the zone, so the test reached the code that prints the address.
        assert f"%{zone}" in str(error.driver_error)
        assert str(error) == f"Could not reach PostgreSQL at {address}:1 (ECONNREFUSED)."
        assert_no_marker_in(error, zone)
        assert_no_marker_in(error, MARKER)


def test_the_command_never_prints_the_zone_of_a_refused_connection(
    zoned_refusal: tuple[str, str], tmp_path: Path
) -> None:
    url, address = zoned_refusal
    zone = url.split("%25", 1)[1].split("]", 1)[0]
    result = subprocess.run(
        [sys.executable, "-m", "workhorse.schema", "migrate", "--database-url", url],
        check=False,
        cwd=tmp_path,
        env={name: value for name, value in os.environ.items() if name != "DATABASE_URL"},
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert zone not in result.stdout + result.stderr
    assert MARKER not in result.stdout + result.stderr
    assert (result.returncode, result.stdout, result.stderr) == (
        1,
        "",
        f"Error: Could not reach PostgreSQL at {address}:1 (ECONNREFUSED). The database URL came"
        " from the --database-url option.\n",
    )


@pytest.mark.parametrize(
    ("args", "message"),
    [
        (["URL"], _cli.UNKNOWN_COMMAND),
        (["--help", "URL"], "Unexpected schema argument: argument"),
        (["install", "URL"], "Unexpected schema install argument: argument"),
        (["migrate", "--", "URL"], "Unexpected schema migrate argument: argument"),
        (
            ["migrate", "--database-url", "URL", "URL"],
            "Unexpected schema migrate argument: argument",
        ),
        (["migrate", "--yes", "URL"], "Unknown schema migrate option: --yes"),
        (["migrate", "--yes=URL"], "Unknown schema migrate option: --yes"),
        (["migrate", "-x", "URL"], "Unknown schema migrate option: -x"),
        (["migrate", "--database-url=URL", "URL"], "Unexpected schema migrate argument: argument"),
        (["migrate", "URL", "--database-url=URL"], "Unexpected schema migrate argument: argument"),
    ],
)
def test_a_usage_error_never_repeats_the_url(args: list[str], message: str) -> None:
    url = f"postgresql://workhorse:{MARKER}@localhost/db"
    code, stdout, stderr = run_command([arg.replace("URL", url) for arg in args])
    assert MARKER not in stdout + stderr
    assert (code, stdout, stderr) == (64, "", f"Error: {message}\n")


def with_options(database_url: str, **options: str) -> str:
    """``database_url`` with each option added to its query."""
    parsed = urlsplit(database_url)
    added = "&".join(f"{name}={value}" for name, value in options.items())
    return urlunsplit(parsed._replace(query=f"{parsed.query}&{added}" if parsed.query else added))


def plain_text(database_url: str) -> str:
    """``database_url`` with ``sslmode=disable``. A test that compares the standard error exactly
    uses it, because a local server with TLS gives the TLS warning for the default ``prefer``."""
    return with_options(database_url, sslmode="disable")


def test_the_command_installs_and_migrates(database_url: str) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        connection.execute("DROP SCHEMA workhorse CASCADE")
    current = PLAN["currentVersion"]
    environment = {"DATABASE_URL": plain_text(database_url)}
    assert run_command(["migrate"], environment) == (
        1,
        "",
        "Error: Workhorse schema is not installed. Run installSchema for a fresh database.\n"
        'Cause: relation "workhorse.schema_version" does not exist (SQLSTATE 42P01)\n',
    )
    assert run_command(["install"], environment) == (
        0,
        f"Installed Workhorse schema v{current}.\n",
        "",
    )
    assert run_command(["migrate"], environment) == (
        0,
        f"Workhorse schema v{current} is already current.\n",
        "",
    )


def test_a_failed_step_names_the_step_and_its_cause(
    database_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    lock_probe = cast(dict[str, Any], dict(PLAN))
    lock_probe.update(FIXTURE["plans"]["lock-probe"])
    monkeypatch.setattr(_cli, "embedded_schema_plan", lambda: lock_probe)
    with psycopg.connect(database_url, autocommit=True) as blocker:
        blocker.execute("BEGIN")
        blocker.execute("SELECT version FROM workhorse.protocol_version")
        monkeypatch.setitem(
            lock_probe["migrate"], "lockTimeout", {**PLAN["migrate"]["lockTimeout"]}
        )
        code, stdout, stderr = run_command(["migrate", "--database-url", plain_text(database_url)])
        blocker.execute("ROLLBACK")
    assert (code, stdout) == (1, "")
    assert stderr == (
        "Error: Workhorse migration schema-runner-lock-probe.sql failed and was rolled back"
        " because it waited longer than 5000ms for a lock. Another transaction holds the table;"
        " end it and rerun the migration\n"
        "Cause: canceling statement due to lock timeout (SQLSTATE 55P03)\n"
    )


# The TLS warning of the command


def self_signed_certificate(directory: Path) -> tuple[Path, Path]:
    """A certificate for 127.0.0.1 and localhost, and its key. The certificate is its own root."""
    certificate = directory / "server.pem"
    key = directory / "server.key"
    subprocess.run(
        [
            "openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
            "-nodes", "-days", "2", "-subj", "/CN=localhost",
            "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
            "-keyout", str(key), "-out", str(certificate),
        ],
        check=True,
        capture_output=True,
        timeout=30,
    )  # fmt: skip
    return certificate, key


def _relay(client: socket.socket, upstream: socket.socket) -> None:
    """Copy the bytes in the two directions until one side closes."""
    sockets = [client, upstream]
    while True:
        pending = [side for side in sockets if isinstance(side, ssl.SSLSocket) and side.pending()]
        ready = pending or select.select(sockets, [], [], 30)[0]
        if not ready:
            return
        for side in ready:
            data = side.recv(65536)
            if not data:
                return
            (upstream if side is client else client).sendall(data)


@contextmanager
def tls_proxy(
    database_url: str, certificate: Path, key: Path, *, accept_tls: bool = True
) -> Iterator[int]:
    """A TLS stub in front of the test database. Give its port on 127.0.0.1.

    The stub accepts an SSLRequest, does the TLS handshake with ``certificate``, and then copies the
    bytes of the session to the database without TLS. It refuses a GSSENCRequest. A startup
    without TLS goes to the database unchanged. Thus a run through the stub uses TLS whatever the
    TLS setting of the test database is. With ``accept_tls=False``, the stub refuses each
    SSLRequest, as a server without TLS does.
    """
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(certificate, key)
    parsed = urlsplit(database_url)
    upstream_address = (parsed.hostname or "localhost", parsed.port or 5432)
    server = socket.create_server(("127.0.0.1", 0))
    workers: list[threading.Thread] = []

    def session(client: socket.socket) -> None:
        try:
            client.settimeout(30)
            while True:
                (size,) = struct.unpack("!I", _read_exactly(client, 4))
                body = _read_exactly(client, size - 4)
                code = body[:4]
                if code == struct.pack("!I", 80877104) or (
                    code == struct.pack("!I", 80877103) and not accept_tls
                ):
                    client.sendall(b"N")
                    continue
                with socket.create_connection(upstream_address, timeout=30) as upstream:
                    if code == struct.pack("!I", 80877103):
                        client.sendall(b"S")
                        client = context.wrap_socket(client, server_side=True)
                    else:
                        upstream.sendall(struct.pack("!I", size) + body)
                    _relay(client, upstream)
                return
        except (OSError, EOFError):
            return
        finally:
            client.close()

    def accept() -> None:
        while True:
            try:
                client, _ = server.accept()
            except OSError:
                return
            worker = threading.Thread(target=session, args=(client,), daemon=True)
            workers.append(worker)
            worker.start()

    acceptor = threading.Thread(target=accept, daemon=True)
    acceptor.start()
    try:
        yield server.getsockname()[1]
    finally:
        # The shutdown wakes the blocked accept at once. A close alone does not wake it on Linux.
        with suppress(OSError):
            server.shutdown(socket.SHUT_RDWR)
        server.close()
        acceptor.join(timeout=10)
        for worker in workers:
            worker.join(timeout=10)


def through(database_url: str, port: int, **options: str) -> str:
    """``database_url`` with the address of the stub and each option."""
    parsed = urlsplit(database_url)
    netloc = parsed.netloc.rsplit("@", 1)[0] + f"@127.0.0.1:{port}"
    return with_options(urlunsplit(parsed._replace(netloc=netloc)), **options)


def test_the_command_warns_once_for_tls_that_does_not_verify_the_server(
    database_url: str, tmp_path: Path
) -> None:
    certificate, key = self_signed_certificate(tmp_path)
    current = PLAN["currentVersion"]
    report = f"Workhorse schema v{current} is already current.\n"
    warning = f"{_cli.UNVERIFIED_TLS_WARNING}\n"
    # A file that does not exist, so that a ~/.postgresql/root.crt of the machine has no effect.
    no_root = str(tmp_path / "no-root.crt")
    with tls_proxy(database_url, certificate, key) as port:
        for options, expected in [
            ({"sslmode": "require", "sslrootcert": no_root}, warning),
            ({"sslrootcert": no_root}, warning),
            ({"sslmode": "verify-full", "sslrootcert": str(certificate)}, ""),
            ({"sslmode": "verify-ca", "sslrootcert": str(certificate)}, ""),
            # As libpq does, a root certificate file makes require verify the chain.
            ({"sslmode": "require", "sslrootcert": str(certificate)}, ""),
            ({"sslmode": "disable"}, ""),
        ]:
            url = through(database_url, port, **options)
            assert run_command(["migrate", "--database-url", url]) == (0, report, expected), options
        # A connection that failed gives no warning.
        missing = through(database_url, port, sslmode="require", sslrootcert=no_root)
        missing = urlunsplit(urlsplit(missing)._replace(path="/workhorse_schema_tls_missing"))
        assert run_command(["install"], {"DATABASE_URL": missing}) == (
            1,
            "",
            "Error: PostgreSQL refused the connection: the database does not exist (3D000)."
            " The database URL came from $DATABASE_URL.\n",
        )
    # A prefer connection to a server that refuses TLS has no TLS, and gives no warning.
    with tls_proxy(database_url, certificate, key, accept_tls=False) as port:
        url = through(database_url, port, sslmode="prefer", sslrootcert=no_root)
        assert run_command(["migrate", "--database-url", url]) == (0, report, "")
        url = through(database_url, port, sslmode="require", sslrootcert=no_root)
        assert run_command(["migrate", "--database-url", url])[0] == 1
    assert run_command(["migrate", "--database-url", plain_text(database_url)]) == (0, report, "")


def test_the_tls_proxy_stops_at_once(database_url: str, tmp_path: Path) -> None:
    certificate, key = self_signed_certificate(tmp_path)
    with tls_proxy(database_url, certificate, key):
        start = time.monotonic()
    assert time.monotonic() - start < 2


@pytest.mark.skipif(
    sys.platform not in ("linux", "freebsd"), reason="the file system must accept a non-UTF-8 name"
)
def test_a_root_certificate_path_that_is_not_utf_8_verifies_the_chain(
    database_url: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """libpq reads the bytes of the ``PGSSLROOTCERT`` path. The command must check the same file,
    so it gives no warning for a chain that libpq verified. psycopg refuses such a path in the
    URL, so only the environment can give it."""
    certificate, key = self_signed_certificate(tmp_path)
    root = tmp_path / os.fsdecode(b"root-\xff.crt")
    root.write_bytes(certificate.read_bytes())
    monkeypatch.setenv("PGSSLROOTCERT", str(root))
    report = f"Workhorse schema v{PLAN['currentVersion']} is already current.\n"
    with tls_proxy(database_url, certificate, key) as port:
        # With verify-ca, libpq refuses the connection if it cannot read the file.
        verify = through(database_url, port, sslmode="verify-ca")
        assert run_command(["migrate", "--database-url", verify]) == (0, report, "")
        url = through(database_url, port, sslmode="require")
        assert run_command(["migrate", "--database-url", url]) == (0, report, "")


def _tls_connection(**options: bytes) -> Any:
    """A stand-in for a connection that uses TLS, with the options that libpq reports."""
    info = [SimpleNamespace(keyword=name.encode(), val=value) for name, value in options.items()]
    return SimpleNamespace(pgconn=SimpleNamespace(ssl_in_use=True, info=info))


def test_windows_reads_the_root_certificate_from_the_folder_that_windows_reports(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """libpq on Windows asks Windows for the application data folder and does not read APPDATA.
    A file in the working directory, or in an APPDATA folder that Windows does not report, must
    not count, and a file in the reported folder must count."""
    monkeypatch.chdir(tmp_path)
    reported = tmp_path / "reported"
    elsewhere = tmp_path / "elsewhere"
    for folder in (tmp_path, reported, elsewhere):
        (folder / "postgresql").mkdir(parents=True)
        (folder / "postgresql" / "root.crt").write_text("root")
    monkeypatch.setenv("APPDATA", str(elsewhere))
    assert _cli._default_root_certificate("nt", lambda: None) is None
    assert _cli._default_root_certificate("nt", lambda: str(reported)) == (
        reported / "postgresql" / "root.crt"
    )
    real = _cli._default_root_certificate
    monkeypatch.setattr(
        _cli, "_default_root_certificate", lambda _platform: real("nt", lambda: None)
    )
    assert _cli._unverified_tls(_tls_connection(sslmode=b"require", sslrootcert=b""))
    monkeypatch.setattr(
        _cli, "_default_root_certificate", lambda _platform: real("nt", lambda: str(reported))
    )
    assert not _cli._unverified_tls(_tls_connection(sslmode=b"require", sslrootcert=b""))


def test_the_windows_folder_comes_from_the_ansi_lookup_that_libpq_uses() -> None:
    """libpq calls SHGetFolderPathA. A folder name outside the active code page reaches libpq with
    ``?`` in place of the character, so the function reads the same ANSI bytes and decodes them."""
    calls: list[str] = []

    def ansi(_owner: None, csidl: int, _token: None, _flags: int, buffer: Any) -> int:
        calls.append(f"A:{csidl:#x}")
        buffer.value = "C:\\Users\\J?rg\\AppData\\Roaming".encode("cp1252")
        return 0

    fake = SimpleNamespace(
        create_string_buffer=lambda _size: SimpleNamespace(value=b""),
        windll=SimpleNamespace(shell32=SimpleNamespace(SHGetFolderPathA=ansi)),
    )
    assert _cli._ansi_folder(fake, "cp1252") == "C:\\Users\\J?rg\\AppData\\Roaming"
    assert calls == ["A:0x1a"]

    failing = SimpleNamespace(
        create_string_buffer=lambda _size: SimpleNamespace(value=b""),
        windll=SimpleNamespace(
            shell32=SimpleNamespace(SHGetFolderPathA=lambda *_args: -2147467259)
        ),
    )
    assert _cli._ansi_folder(failing, "cp1252") is None


@pytest.mark.parametrize(
    ("libpq_version", "system_file", "unverified"),
    [(160000, False, False), (170002, False, False), (150008, False, True), (150008, True, False)],
)
def test_sslrootcert_system_verifies_only_with_libpq_16(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    libpq_version: int,
    system_file: bool,
    unverified: bool,
) -> None:
    """libpq 16 and later read ``sslrootcert=system`` as the root certificates of the system. An
    earlier libpq reads a file with the name ``system`` in the working directory."""
    monkeypatch.chdir(tmp_path)
    if system_file:
        (tmp_path / "system").write_text("root")
    monkeypatch.setattr(psycopg.pq, "version", lambda: libpq_version)
    connection = _tls_connection(sslmode=b"require", sslrootcert=b"system")
    assert _cli._unverified_tls(connection) == unverified


class _UnwritableStream(io.StringIO):
    """A standard error that fails each write, as /dev/full does."""

    def write(self, text: str) -> int:
        raise OSError(28, f"No space left on device for {len(text)} characters")


def test_a_warning_that_cannot_be_written_does_not_stop_the_command(
    database_url: str, tmp_path: Path
) -> None:
    certificate, key = self_signed_certificate(tmp_path)
    current = PLAN["currentVersion"]
    no_root = str(tmp_path / "no-root.crt")
    with tls_proxy(database_url, certificate, key) as port:
        url = through(database_url, port, sslmode="require", sslrootcert=no_root)
        stdout = io.StringIO()
        code = _cli.run(
            ["migrate", "--database-url", url],
            environment={},
            stdout=stdout,
            stderr=_UnwritableStream(),
        )
    assert (code, stdout.getvalue()) == (0, f"Workhorse schema v{current} is already current.\n")


@pytest.mark.parametrize("stderr_setting", ["/dev/full", "closed"])
def test_the_console_command_keeps_its_exit_code_when_the_warning_cannot_be_written(
    database_url: str, tmp_path: Path, stderr_setting: str
) -> None:
    if not Path("/dev/full").exists():
        pytest.skip("this system has no /dev/full")
    certificate, key = self_signed_certificate(tmp_path)
    current = PLAN["currentVersion"]
    no_root = str(tmp_path / "no-root.crt")
    environment = {
        name: value
        for name, value in os.environ.items()
        if name not in {"WORKHORSE_DATABASE_URL", "DATABASE_URL", "PYTHONUNBUFFERED"}
    }
    with tls_proxy(database_url, certificate, key) as port:
        environment["DATABASE_URL"] = through(
            database_url, port, sslmode="require", sslrootcert=no_root
        )
        redirect = "2>/dev/full" if stderr_setting == "/dev/full" else "2>&-"
        result = subprocess.run(
            ["sh", "-c", f'exec "$0" -m workhorse.schema migrate {redirect}', sys.executable],
            check=False,
            cwd=tmp_path,
            env=environment,
            stdout=subprocess.PIPE,
            text=True,
            timeout=60,
        )
    assert (result.returncode, result.stdout) == (
        0,
        f"Workhorse schema v{current} is already current.\n",
    )


def test_the_console_warning_uses_the_encoding_of_standard_error(
    database_url: str, tmp_path: Path
) -> None:
    certificate, key = self_signed_certificate(tmp_path)
    no_root = str(tmp_path / "no-root.crt")
    environment = {
        name: value
        for name, value in os.environ.items()
        if name not in {"WORKHORSE_DATABASE_URL", "DATABASE_URL", "PYTHONUNBUFFERED"}
    }
    environment["PYTHONIOENCODING"] = "utf-16-le"
    with tls_proxy(database_url, certificate, key) as port:
        environment["DATABASE_URL"] = through(
            database_url, port, sslmode="require", sslrootcert=no_root
        )
        result = subprocess.run(
            [sys.executable, "-m", "workhorse.schema", "migrate"],
            check=False,
            cwd=tmp_path,
            env=environment,
            capture_output=True,
            timeout=60,
        )
    assert result.returncode == 0
    assert result.stderr.decode("utf-16-le") == f"{_cli.UNVERIFIED_TLS_WARNING}\n"


def _console_stderr(
    command: list[str], environment: dict[str, str], cwd: Path, target: str
) -> tuple[int, bytes]:
    """Run ``command``, and give its exit code and the bytes on standard error.

    ``target`` is ``pipe`` or ``file``: the kind of file that standard error is.
    """
    output = cwd / "stderr.bin"
    with output.open("wb") as file:
        result = subprocess.run(
            command,
            check=False,
            cwd=cwd,
            env=environment,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE if target == "pipe" else file,
            timeout=60,
        )
    return result.returncode, result.stderr if target == "pipe" else output.read_bytes()


@pytest.mark.parametrize("target", ["pipe", "file"])
@pytest.mark.parametrize(
    ("encoding", "mark"), [("utf-16", codecs.BOM_UTF16), ("utf-8-sig", codecs.BOM_UTF8)]
)
@pytest.mark.parametrize("installed", [True, False])
def test_the_console_warning_keeps_the_byte_order_mark_of_the_stream(
    database_url: str, tmp_path: Path, target: str, encoding: str, mark: bytes, installed: bool
) -> None:
    """With an encoding that has a byte order mark, standard error holds the bytes that the stream
    of Python writes for the same text: one mark at byte 0, or no mark. CPython writes no mark for
    UTF-16 on a pipe, because it cannot know that the pipe is at its start.

    Without the schema, ``migrate`` fails, so its ``Error:`` lines come after the warning.
    """
    certificate, key = self_signed_certificate(tmp_path)
    no_root = str(tmp_path / "no-root.crt")
    if not installed:
        with psycopg.connect(database_url, autocommit=True) as connection:
            connection.execute("DROP SCHEMA workhorse CASCADE")
    environment = {
        name: value
        for name, value in os.environ.items()
        if name not in {"WORKHORSE_DATABASE_URL", "DATABASE_URL", "PYTHONUNBUFFERED"}
    }
    # The lines after the warning, from the same run without TLS.
    environment["DATABASE_URL"] = with_options(database_url, sslmode="disable")
    environment["PYTHONIOENCODING"] = "utf-8"
    command = [sys.executable, "-m", "workhorse.schema", "migrate"]
    reference_code, reference = _console_stderr(command, environment, tmp_path, "pipe")
    expected = f"{_cli.UNVERIFIED_TLS_WARNING}\n{reference.decode('utf-8')}"
    assert installed == ("Error:" not in expected)
    environment["PYTHONIOENCODING"] = encoding
    # The bytes that the stream of Python writes for the expected text.
    _, stream = _console_stderr(
        [sys.executable, "-c", "import sys; sys.stderr.write(sys.argv[1])", expected],
        environment,
        tmp_path,
        target,
    )
    with tls_proxy(database_url, certificate, key) as port:
        environment["DATABASE_URL"] = through(
            database_url, port, sslmode="require", sslrootcert=no_root
        )
        code, raw = _console_stderr(command, environment, tmp_path, target)
    assert code == reference_code
    assert raw == stream
    assert raw.count(mark) == (0 if (encoding, target) == ("utf-16", "pipe") else 1)
    assert raw.find(mark) <= 0
    # Without a mark, UTF-16 is in the byte order of the machine.
    decoding = encoding if raw.startswith(mark) else f"utf-16-{sys.byteorder[0]}e"
    assert io.TextIOWrapper(io.BytesIO(raw), encoding=decoding, newline="").read() == expected


def plan_with(**fields: object) -> dict[str, Any]:
    plan = cast(dict[str, Any], dict(PLAN))
    plan.update(fields)
    return plan


def one_step_plan(query: str) -> dict[str, Any]:
    """A plan with one transactional step after the current version, which sends ``query``."""
    current = PLAN["currentVersion"]
    step = {
        "fromVersion": current,
        "toVersion": current + 1,
        "file": "schema-runner-test.sql",
        "kind": "additive",
        "execution": "transactional",
        "queries": [f"BEGIN; {query}; COMMIT;"],
    }
    return plan_with(currentVersion=current + 1, steps=[step])


SENSITIVE = "row-value-4c2e"
"""A value of a row or an input that the command must not print."""


@pytest.mark.parametrize(
    ("query", "cause"),
    [
        (
            "CREATE TEMP TABLE schema_runner_row (value text UNIQUE); "
            f"INSERT INTO schema_runner_row VALUES ('{SENSITIVE}'), ('{SENSITIVE}')",
            'Cause: duplicate key value violates unique constraint "schema_runner_row_value_key"'
            " (SQLSTATE 23505)\n"
            "Detail: withheld, because it can quote the values of a row or an input\n",
        ),
        (
            f"SELECT '{SENSITIVE}'::integer",
            "Cause: withheld, because it can quote the values of a row or an input"
            " (SQLSTATE 22P02)\n",
        ),
    ],
    ids=["class-23", "class-22"],
)
def test_a_cause_that_can_quote_row_values_is_withheld(
    database_url: str, monkeypatch: pytest.MonkeyPatch, query: str, cause: str
) -> None:
    monkeypatch.setattr(_cli, "embedded_schema_plan", lambda: one_step_plan(query))
    code, stdout, stderr = run_command(["migrate", "--database-url", plain_text(database_url)])
    assert SENSITIVE not in stderr
    assert (code, stdout, stderr) == (
        1,
        "",
        "Error: Workhorse migration schema-runner-test.sql failed and was rolled back\n" + cause,
    )


FORGED = "first line\\nCause: forged \\x1b[31mred"
"""A server message, as a PostgreSQL escape string, with a line break and an ESC sequence."""


@pytest.mark.parametrize(
    ("errcode", "stderr"),
    [
        ("P0001", "Error: first line\n  Cause: forged [31mred\n"),
        (
            "08006",
            "Error: PostgreSQL refused the connection: first line\n  Cause: forged [31mred"
            " (08006). The database URL came from $DATABASE_URL.\n",
        ),
    ],
)
def test_the_command_removes_control_characters_from_each_server_text(
    database_url: str, monkeypatch: pytest.MonkeyPatch, errcode: str, stderr: str
) -> None:
    script = (
        f"DO $$ BEGIN RAISE EXCEPTION USING MESSAGE = E'{FORGED}', ERRCODE = '{errcode}'; END $$"
    )
    plan = plan_with(install={**PLAN["install"], "script": script})
    monkeypatch.setattr(_cli, "embedded_schema_plan", lambda: plan)
    assert run_command(["install"], {"DATABASE_URL": plain_text(database_url)}) == (1, "", stderr)


# The package


def test_the_console_script_names_the_command_entry_point() -> None:
    project = tomli.loads((REPOSITORY / "python/pyproject.toml").read_text())["project"]
    assert project["scripts"] == {"workhorse-schema": "workhorse.schema._cli:main"}


def test_the_wheel_holds_the_plan_and_its_command_runs_from_an_installed_wheel(
    database_url: str,
    tmp_path: Path,
    built_distributions: dict[str, Path],
    installed_distribution_interpreters: dict[str, Path],
) -> None:
    plan_bytes = (REPOSITORY / "sql/schema-plan.json").read_bytes()
    with zipfile.ZipFile(built_distributions["wheel"]) as wheel:
        assert wheel.read("workhorse/schema-plan.json") == plan_bytes
        entry_points = next(
            name for name in wheel.namelist() if name.endswith(".dist-info/entry_points.txt")
        )
        assert "workhorse-schema = workhorse.schema._cli:main" in wheel.read(entry_points).decode()

    interpreter = installed_distribution_interpreters["wheel"]
    environment = {
        name: value
        for name, value in os.environ.items()
        if name not in {"PYTHONPATH", "WORKHORSE_DATABASE_URL", "DATABASE_URL"}
    }
    # The installed package reads the plan from its own directory, not from the repository.
    located = subprocess.run(
        [
            str(interpreter),
            "-c",
            "import importlib.resources; "
            "print(importlib.resources.files('workhorse').joinpath('schema-plan.json'))",
        ],
        check=True,
        cwd=tmp_path,
        env=environment,
        capture_output=True,
        text=True,
        timeout=20,
    ).stdout.strip()
    assert Path(located).is_relative_to(interpreter.parents[1])
    assert not Path(located).is_relative_to(REPOSITORY)

    with psycopg.connect(database_url, autocommit=True) as connection:
        connection.execute("DROP SCHEMA workhorse CASCADE")
    current = PLAN["currentVersion"]
    plain_url = plain_text(database_url)
    install = subprocess.run(
        [str(interpreter.parent / "workhorse-schema"), "install", "--database-url", plain_url],
        check=False,
        cwd=tmp_path,
        env=environment,
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert (install.returncode, install.stdout, install.stderr) == (
        0,
        f"Installed Workhorse schema v{current}.\n",
        "",
    )
    migrate = subprocess.run(
        [str(interpreter), "-m", "workhorse.schema", "migrate"],
        check=False,
        cwd=tmp_path,
        env={**environment, "WORKHORSE_DATABASE_URL": plain_url},
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert (migrate.returncode, migrate.stdout, migrate.stderr) == (
        0,
        f"Workhorse schema v{current} is already current.\n",
        "",
    )
    usage = subprocess.run(
        [str(interpreter.parent / "workhorse-schema"), "status"],
        check=False,
        cwd=tmp_path,
        env=environment,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert (usage.returncode, usage.stdout, usage.stderr) == (
        64,
        "",
        'Error: The schema status command is only in the Node.js CLI. Run "workhorse schema status"'
        " from @stablemates/workhorse.\n",
    )
    empty = subprocess.run(
        [str(interpreter.parent / "workhorse-schema"), ""],
        check=False,
        cwd=tmp_path,
        env=environment,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert (empty.returncode, empty.stdout, empty.stderr) == (
        64,
        "",
        "Error: Unexpected schema argument: argument\n",
    )


def test_the_python_executable_runs_the_module(tmp_path: Path) -> None:
    result = subprocess.run(
        [sys.executable, "-m", "workhorse.schema", "--help"],
        check=False,
        cwd=tmp_path,
        capture_output=True,
        text=True,
        timeout=20,
    )
    assert (result.returncode, result.stdout, result.stderr) == (0, _cli.SCHEMA_HELP, "")
