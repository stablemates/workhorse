"""Unit and command tests of the schema runner. The conformance scenarios are in
``test_schema_runner_conformance.py``."""

from __future__ import annotations

import io
import ipaddress
import json
import os
import socket
import struct
import subprocess
import sys
import threading
import traceback
import zipfile
from collections.abc import Callable, Iterator
from pathlib import Path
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
    recording.answer = answering_versions(iter([107, 108, 109]))
    connection = cast(psycopg.Connection[Any], recording)
    result = _runner.migrate(connection, PLAN, 250)

    assert result == SchemaMigration(start_version=107, finished_version=109, contract_stop=None)
    placeholder = PLAN["migrate"]["lockTimeout"]["placeholder"]
    steps = [query for query in recording.sent if query.startswith("BEGIN")]
    assert len(steps) == 2
    for query in steps:
        assert placeholder not in query
        assert "SET LOCAL lock_timeout = 250;" in query
    assert [query.count("lock_timeout = 250") for query in steps] == [
        query.count(placeholder) for query in step_from(107)["queries"] + step_from(108)["queries"]
    ]


def test_the_default_lock_timeout_is_the_default_of_the_plan(
    recording: RecordingConnection,
) -> None:
    recording.answer = answering_versions(iter([108, 109]))
    _runner.migrate(cast(psycopg.Connection[Any], recording), PLAN, None)
    default = PLAN["migrate"]["lockTimeout"]["defaultMs"]
    assert default == 5000
    assert any(f"SET LOCAL lock_timeout = {default};" in query for query in recording.sent)


def test_a_lock_timeout_of_zero_sends_no_limit(
    monkeypatch: pytest.MonkeyPatch, recording: RecordingConnection
) -> None:
    # 0 is not the default: as `lockTimeoutMs: 0` of TypeScript, it sets no limit.
    recording.answer = answering_versions(iter([108, 109]))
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


def test_the_command_installs_and_migrates(database_url: str) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        connection.execute("DROP SCHEMA workhorse CASCADE")
    current = PLAN["currentVersion"]
    environment = {"DATABASE_URL": database_url}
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
        code, stdout, stderr = run_command(["migrate", "--database-url", database_url])
        blocker.execute("ROLLBACK")
    assert (code, stdout) == (1, "")
    assert stderr == (
        "Error: Workhorse migration schema-runner-lock-probe.sql failed and was rolled back"
        " because it waited longer than 5000ms for a lock. Another transaction holds the table;"
        " end it and rerun the migration\n"
        "Cause: canceling statement due to lock timeout (SQLSTATE 55P03)\n"
    )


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
    code, stdout, stderr = run_command(["migrate", "--database-url", database_url])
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
    assert run_command(["install"], {"DATABASE_URL": database_url}) == (1, "", stderr)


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
    install = subprocess.run(
        [str(interpreter.parent / "workhorse-schema"), "install", "--database-url", database_url],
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
        env={**environment, "WORKHORSE_DATABASE_URL": database_url},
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
