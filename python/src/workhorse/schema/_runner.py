"""The schema runner: install and migrate the schema from the embedded schema plan (ADR 0128).

The runner follows the procedure in ``protocol/README.md``, section "Schema plan and schema runner
fixture", one action for each rule. The plan holds every query and every sentence, so the runner
decides nothing of its own. ``protocol/v1/schema-runner.json`` is its conformance fixture.
"""

from __future__ import annotations

import contextlib
import functools
import importlib.resources
import ipaddress
import json
import math
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, NotRequired, TypedDict, cast

import psycopg
from psycopg import pq
from psycopg.rows import dict_row

from ..errors import WorkhorseError

SUPPORTED_SCHEMA_PLAN_FORMAT = 1
"""The one plan format that this runner reads."""

PLAN_FORMAT_UNSUPPORTED = (
    "Workhorse schema plan format {formatVersion} is not supported. "
    "This runner reads format {supportedFormatVersion}."
)
"""The refusal of a plan in another format.

The runner holds its own copy of this template, because it cannot trust the messages of a format
that it does not know. The copy must equal ``messages.planFormatUnsupported`` of the embedded plan.
"""

SCHEMA_PLAN_RESOURCE = "schema-plan.json"
"""The name of the embedded schema plan in the ``workhorse`` package."""


class SchemaError(WorkhorseError):
    """A schema install or migration that the runner refused or could not finish.

    The message is the sentence of the schema plan. When a query of the driver failed, the driver
    error is the ``__cause__``.
    """


class SchemaMigrationStepError(SchemaError):
    """A migration step that failed. The ``__cause__`` is the driver error of the failed query."""


class SchemaConnectionError(SchemaError):
    """A connection that the runner could not open from a connection string.

    The message is a fixed sentence. It holds no text of the connection string or of the driver.
    It holds only a socket error code, a SQLSTATE, and a numeric address and port that the runner
    checked. The address has no IPv6 zone, because the zone is text of the connection string.
    The driver error is in `driver_error`, and not in ``__cause__`` or ``__context__``. libpq
    quotes parts of the connection string in its messages, and a malformed URL can put the
    password in such a part. Thus a traceback of this error never shows the password.
    """

    driver_error: Exception
    """The error of ``psycopg.connect``. Its text and its ``repr`` can quote the connection string
    and its password, so do not log or print them."""

    def __init__(self, message: str, driver_error: Exception) -> None:
        super().__init__(message)
        self.driver_error = driver_error


@dataclass(frozen=True)
class SchemaMigration:
    """The result of one migration run."""

    start_version: int
    """The schema version that the run read before its first step."""
    finished_version: int
    """The schema version after the last step of the run."""
    contract_stop: str | None
    """The sentence that names the contract step the run stopped before, or ``None``."""


class _Read(TypedDict):
    sql: str


class _Postgres(TypedDict):
    minimumMajor: int
    supportQuery: _Read


class _Reads(TypedDict):
    schemaVersion: _Read
    installationProbe: _Read


class _Install(TypedDict):
    script: str


class _LockTimeout(TypedDict):
    placeholder: str
    defaultMs: int


class _Migrate(TypedDict):
    lockTimeout: _LockTimeout
    abortQuery: str
    lockNotAvailableSqlstate: str
    missingSchemaSqlstates: list[str]


class SchemaPlanStep(TypedDict):
    fromVersion: int
    toVersion: int
    file: str
    kind: str
    execution: str
    queries: list[str]
    contractStop: NotRequired[str]


class SchemaPlan(TypedDict):
    """The fields of ``sql/schema-plan.json`` that the runner reads."""

    formatVersion: object
    baselineVersion: int
    currentVersion: int
    lastReleaseBelowBaseline: str | None
    postgres: _Postgres
    reads: _Reads
    install: _Install
    migrate: _Migrate
    messages: dict[str, str]
    steps: list[SchemaPlanStep]


@functools.cache
def embedded_schema_plan() -> SchemaPlan:
    """The schema plan that this package embeds, read from the installed package."""
    resource = importlib.resources.files("workhorse").joinpath(SCHEMA_PLAN_RESOURCE)
    return cast(SchemaPlan, json.loads(resource.read_bytes()))


_TEMPLATE_VALUE = re.compile(r"\{(\w+)\}")


def fill(template: str, values: Mapping[str, int | str | None]) -> str:
    """Put the values into a template of ``messages``.

    An integer is its decimal digits, a string is its characters, and ``None`` is the word
    ``null``. A template that names a value the caller did not give is a defect of the runner.
    """

    def value_of(match: re.Match[str]) -> str:
        name = match.group(1)
        if name not in values:
            raise KeyError(f"no value for {match.group(0)}")
        value = values[name]
        if value is None:
            return "null"
        # A bool is an int in Python, and its text is not decimal digits.
        if isinstance(value, bool) or not isinstance(value, int | str):
            raise TypeError(f"{match.group(0)} takes an integer, a string, or None")
        return str(value)

    return _TEMPLATE_VALUE.sub(value_of, template)


def _json_text(value: object) -> str:
    """The value as JSON text, as ``JSON.stringify`` writes it."""
    if isinstance(value, float) and math.isfinite(value) and value.is_integer():
        return str(int(value))
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def check_format(plan: Mapping[str, object]) -> None:
    """Refuse a plan whose format this runner does not know. It sends no query."""
    version = plan.get("formatVersion")
    # JSON has one number type, so `1.0` is the format 1. A bool is an int in Python, and
    # `True == 1`, so the check refuses a bool by its type.
    if (
        isinstance(version, bool)
        or not isinstance(version, int | float)
        or version != SUPPORTED_SCHEMA_PLAN_FORMAT
    ):
        raise SchemaError(
            fill(
                PLAN_FORMAT_UNSUPPORTED,
                {
                    "formatVersion": _json_text(version),
                    "supportedFormatVersion": SUPPORTED_SCHEMA_PLAN_FORMAT,
                },
            )
        )


def check_lock_timeout(lock_timeout_ms: object) -> int:
    """Refuse a lock timeout that is not a whole number of milliseconds at or above zero.

    The runner puts the value into SQL text, so only an ``int`` can go there.
    """
    if type(lock_timeout_ms) is not int or lock_timeout_ms < 0:
        raise ValueError("lock_timeout_ms must be an int at or above 0")
    return lock_timeout_ms


def check_connection(connection: psycopg.Connection[Any]) -> None:
    """Refuse a connection that the scripts cannot control the transactions of."""
    if not connection.autocommit:
        raise ValueError("the schema runner needs a connection in autocommit mode")
    if connection.info.transaction_status != pq.TransactionStatus.IDLE:
        raise ValueError("the schema runner needs a connection that is not inside a transaction")
    if connection.pgconn.pipeline_status != pq.PipelineStatus.OFF:
        raise ValueError("the schema runner needs a connection that is not in pipeline mode")
    # The scripts hold text outside ASCII, and psycopg encodes a query in the client encoding.
    if not _plan_fits_encoding(connection.info.encoding):
        raise ValueError(
            "the schema runner needs a connection whose client encoding can hold the text of the "
            "schema scripts, such as UTF8"
        )


@functools.cache
def _plan_fits_encoding(encoding: str) -> bool:
    """Whether every text of the embedded plan has a form in the Python codec ``encoding``."""
    if encoding == "utf-8":
        return True
    text = json.dumps(embedded_schema_plan(), ensure_ascii=False)
    try:
        text.encode(encoding)
    except (UnicodeError, LookupError):
        return False
    return True


_LIBPQ_SERVER_ADDRESS = re.compile(
    r'server at "([^"]*)"(?: \(([^)]*)\))?, port ([0-9]{1,5}) failed'
)
"""The address of a TCP attempt in a libpq message: the host, the address that it resolved to, and
the port."""

_INVALID_URL = re.compile(
    r"invalid port number|invalid integer value|Servname not supported|invalid [\w ]+ value"
)
"""The parts of a libpq or psycopg message for a value of the connection string that is not
valid, for example a port above 65535 or an unknown ``sslmode``."""

_UNREACHABLE = (
    ("Connection refused", "ECONNREFUSED"),
    ("could not translate host name", "ENOTFOUND"),
    ("failed to resolve host", "ENOTFOUND"),
    ("timeout expired", "ETIMEDOUT"),
    ("Connection timed out", "ETIMEDOUT"),
    ("No route to host", "EHOSTUNREACH"),
    ("Network is unreachable", "ENETUNREACH"),
    ("Connection reset by peer", "ECONNRESET"),
    ("failed: No such file or directory", "ENOENT"),
)
"""The parts of a libpq message for a server that the runner did not reach, and the code of the
socket error that the Node.js CLI prints for the same failure."""

_REFUSED = (
    (re.compile(r"password authentication failed"), "password authentication failed", "28P01"),
    (re.compile(r'database "[^"]*" does not exist'), "the database does not exist", "3D000"),
    (re.compile(r'role "[^"]*" does not exist'), "the role does not exist", "28000"),
    (re.compile(r"no pg_hba\.conf entry"), "no pg_hba.conf entry allows the connection", "28000"),
)
"""The parts of a libpq message for a server that refused the connection, and the fixed sentence
and SQLSTATE of the refusal. The sentence names no user or database, because a malformed URL can
put the password in their place."""

INVALID_URL_SENTENCE = "Could not connect to PostgreSQL: the database URL is not valid."


def _address(message: str) -> str | None:
    """``127.0.0.1:5432`` when the libpq message names a numeric address, otherwise ``None``.

    The text has no IPv6 scope ID (zone). libpq writes the zone of the connection string as the
    caller wrote it, for example ``fe80::1%eno1`` or ``fe80::1%0042``, so the zone is URL text.
    """
    match = _LIBPQ_SERVER_ADDRESS.search(message)
    if match is None:
        return None
    for candidate in (match.group(2), match.group(1)):
        if candidate is None:
            continue
        try:
            address = ipaddress.ip_address(candidate)
        except ValueError:
            continue
        # The packed bytes hold no scope ID, and the text of an IPv6Address keeps it.
        numeric = ipaddress.ip_address(address.packed)
        return f"{numeric}:{int(match.group(3))}"
    return None


def describe_connection_failure(error: BaseException) -> str:
    """One fixed sentence for a connection that the runner could not open."""
    if isinstance(error, psycopg.ProgrammingError):
        # psycopg could not parse the connection string.
        return INVALID_URL_SENTENCE
    message = str(error)
    if _INVALID_URL.search(message):
        return INVALID_URL_SENTENCE
    for pattern, sentence, sqlstate in _REFUSED:
        if pattern.search(message):
            return f"PostgreSQL refused the connection: {sentence} ({sqlstate})."
    for part, code in _UNREACHABLE:
        if part in message:
            at = _address(message) if code == "ECONNREFUSED" else None
            return f"Could not reach PostgreSQL{'' if at is None else f' at {at}'} ({code})."
    return "Could not connect to PostgreSQL."


def connect(url: str) -> psycopg.Connection[Any]:
    """Open one connection in autocommit mode, or raise `SchemaConnectionError`.

    The error is raised outside the ``except`` block and ``from None``, so the driver error is
    neither its ``__cause__`` nor its ``__context__``.
    """
    try:
        # The scripts hold text outside ASCII, so the session uses UTF8 whatever the URL sets.
        return psycopg.connect(url, autocommit=True, client_encoding="UTF8")
    except Exception as error:
        # Each error of the connection attempt, also a connection string that psycopg cannot
        # parse, gets a fixed sentence. Its text can quote the URL.
        failure = SchemaConnectionError(describe_connection_failure(error), error)
    raise failure from None


def send(connection: psycopg.Connection[Any], query: str) -> list[dict[str, Any]]:
    """Send one query as one simple query, and give its rows.

    With no parameters and ``prepare=False``, psycopg sends the text with ``PQsendQuery``, the
    simple query protocol, so a script can hold more than one statement. A text ``Cursor`` keeps
    this path whatever cursor factory or row factory the connection has.
    """
    with psycopg.Cursor(connection, row_factory=dict_row) as cursor:
        cursor.execute(query, prepare=False)
        return cursor.fetchall() if cursor.description is not None else []


def _read_version(connection: psycopg.Connection[Any], plan: SchemaPlan) -> int | None:
    """The single schema version, or ``None`` when the table holds no row or more than one."""
    rows = send(connection, plan["reads"]["schemaVersion"]["sql"])
    return cast(int, rows[0]["version"]) if len(rows) == 1 else None


def _check_postgres(connection: psycopg.Connection[Any], plan: SchemaPlan) -> None:
    postgres = plan["postgres"]
    row = send(connection, postgres["supportQuery"]["sql"])[0]
    if int(row["number"]) // 10_000 < postgres["minimumMajor"]:
        raise SchemaError(
            fill(
                plan["messages"]["unsupportedPostgres"],
                {
                    "minimumPostgresMajor": postgres["minimumMajor"],
                    "serverVersion": cast(str, row["version"]),
                },
            )
        )


def install(connection: psycopg.Connection[Any], plan: SchemaPlan) -> None:
    """Install the current schema into a clean database."""
    check_format(plan)
    _check_postgres(connection, plan)
    messages = plan["messages"]
    probe = send(connection, plan["reads"]["installationProbe"]["sql"])[0]
    if probe["schema_exists"]:
        if not probe["version_table_exists"]:
            raise SchemaError(messages["installUnversioned"])
        versions = send(connection, plan["reads"]["schemaVersion"]["sql"])
        if (
            len(versions) != 1
            or versions[0]["version"] != plan["currentVersion"]
            or probe["legacy_relation_exists"]
        ):
            raise SchemaError(
                fill(messages["installNotClean"], {"currentVersion": plan["currentVersion"]})
            )
    try:
        send(connection, plan["install"]["script"])
    except psycopg.Error:
        # The script holds its own BEGIN. End its failed transaction, so that the connection of
        # the caller is usable again. The error of the driver goes to the caller unchanged.
        with contextlib.suppress(psycopg.Error):
            send(connection, plan["migrate"]["abortQuery"])
        raise


def install_report(plan: SchemaPlan) -> str:
    """The line that ``schema install`` writes after a run."""
    return fill(plan["messages"]["installed"], {"currentVersion": plan["currentVersion"]})


def _apply_step(
    connection: psycopg.Connection[Any],
    plan: SchemaPlan,
    step: SchemaPlanStep,
    lock_timeout_ms: int,
) -> int:
    """Send the queries of one step, and give the version that the database finished at."""
    migrate = plan["migrate"]
    messages = plan["messages"]
    try:
        for query in step["queries"]:
            send(
                connection,
                query.replace(migrate["lockTimeout"]["placeholder"], str(lock_timeout_ms)),
            )
    except psycopg.Error as error:
        # The result of the abort query does not change the outcome.
        with contextlib.suppress(psycopg.Error):
            send(connection, migrate["abortQuery"])
        try:
            concurrent = _read_version(connection, plan)
        except psycopg.Error:
            concurrent = None
        # A peer migrator applied this step: the outcome is the same as our own success.
        if concurrent is None or concurrent < step["toVersion"]:
            outcome = fill(
                messages["stepFailedPartWay"]
                if step["execution"] == "nontransactional"
                else messages["stepRolledBack"],
                {"file": step["file"]},
            )
            reason = (
                fill(messages["stepLockTimeout"], {"lockTimeoutMs": lock_timeout_ms})
                if error.sqlstate == migrate["lockNotAvailableSqlstate"]
                else ""
            )
            raise SchemaMigrationStepError(f"{outcome}{reason}") from error
    # A failed read gives the error of the driver, unchanged.
    finished = _read_version(connection, plan)
    if finished is None or finished < step["toVersion"]:
        raise SchemaError(
            fill(
                messages["stepFinishedShort"],
                {
                    "file": step["file"],
                    "finishedVersion": finished,
                    "toVersion": step["toVersion"],
                },
            )
        )
    return finished


def migrate(
    connection: psycopg.Connection[Any], plan: SchemaPlan, lock_timeout_ms: int | None
) -> SchemaMigration:
    """Migrate along the plan. The run stops before a contract step."""
    check_format(plan)
    timeout = check_lock_timeout(
        plan["migrate"]["lockTimeout"]["defaultMs"] if lock_timeout_ms is None else lock_timeout_ms
    )
    _check_postgres(connection, plan)
    messages = plan["messages"]
    try:
        read = _read_version(connection, plan)
    except psycopg.Error as error:
        missing = error.sqlstate in plan["migrate"]["missingSchemaSqlstates"]
        raise SchemaError(
            messages["migrateNotInstalled"] if missing else messages["migrateVersionUnreadable"]
        ) from error
    if read is None:
        raise SchemaError(messages["migrateVersionAmbiguous"])
    version = read
    values: dict[str, int | str | None] = {
        "installedVersion": version,
        "baselineVersion": plan["baselineVersion"],
        "currentVersion": plan["currentVersion"],
        "lastReleaseBelowBaseline": plan["lastReleaseBelowBaseline"],
    }
    if version < plan["baselineVersion"]:
        route = (
            ""
            if plan["lastReleaseBelowBaseline"] is None
            else fill(messages["belowBaselineRoute"], values)
        )
        raise SchemaError(f"{fill(messages['belowBaseline'], values)}{route}")
    if version > plan["currentVersion"]:
        raise SchemaError(fill(messages["newerThanRuntime"], values))

    start = version
    stop: SchemaPlanStep | None = None
    while version < plan["currentVersion"]:
        step = next((each for each in plan["steps"] if each["fromVersion"] == version), None)
        if step is None:
            raise SchemaError(fill(messages["noStepStarts"], {"version": version}))
        if step["kind"] == "contract":
            stop = step
            break
        version = _apply_step(connection, plan, step, timeout)
    return SchemaMigration(
        start_version=start,
        finished_version=version,
        contract_stop=None if stop is None else stop.get("contractStop", ""),
    )


def migrate_report(plan: SchemaPlan, result: SchemaMigration) -> str:
    """The line that ``schema migrate`` writes after a run."""
    messages = plan["messages"]
    values: dict[str, int | str | None] = {
        "beforeVersion": result.start_version,
        "finishedVersion": result.finished_version,
        "currentVersion": plan["currentVersion"],
    }
    if result.contract_stop is not None:
        template = (
            messages["stoppedWithoutStep"]
            if result.start_version == result.finished_version
            else messages["migratedThenStopped"]
        )
        return fill(template, {**values, "contractStop": result.contract_stop})
    template = (
        messages["alreadyCurrent"]
        if result.start_version == plan["currentVersion"]
        else messages["migrated"]
    )
    return fill(template, values)


def apply_step(connection: psycopg.Connection[Any], plan: SchemaPlan, from_version: int) -> None:
    """Send the queries of one step as ``workhorse schema contract --yes`` does. Tests use it."""
    check_format(plan)
    step = next((each for each in plan["steps"] if each["fromVersion"] == from_version), None)
    if step is None:
        raise ValueError(f"the plan has no step from version {from_version}")
    _apply_step(connection, plan, step, plan["migrate"]["lockTimeout"]["defaultMs"])
