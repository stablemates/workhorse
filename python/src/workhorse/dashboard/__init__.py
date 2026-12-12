"""Framework-neutral WSGI host for the embedded Workhorse dashboard."""

from __future__ import annotations

import dis
import importlib.resources
import json
import logging
import math
import mimetypes
import tarfile
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime
from html import escape
from http import HTTPStatus
from io import BytesIO
from pathlib import Path
from threading import Lock
from typing import Any, Protocol, cast
from urllib.parse import urlsplit

from .._compatibility import assert_sync_compatible as _assert_sync_compatible
from .._version import WORKHORSE_VERSION as _WORKHORSE_VERSION
from ..dashboard_v1 import (
    _INPUT_SCHEMAS,
    _MUTATIONS,
    DashboardInputValidationError,
    validate_input,
)
from ..errors import ProtocolCompatibilityError as _ProtocolCompatibilityError
from ._backend import (
    DASHBOARD_STATEMENT_TIMEOUT_MS as _DASHBOARD_STATEMENT_TIMEOUT_MS,
    DashboardBackend as _DashboardBackend,
)
from ._connections import (
    FactoryConnections as _FactoryConnections,
    LentExecutor as _LentExecutor,
    _PooledConnections,
    connection_source as _connection_source,
)
from ._errors import DashboardRPCError as _DashboardRPCError

_OPTIONAL_MUTATIONS = frozenset({"enqueueTest", "setSchedulePaused"})
# The largest RPC request body the host reads, the same bound the Go and Rust hosts apply.
_MAX_REQUEST_BYTES = 2 << 20
# Characters escaped in the runtime configuration so it cannot close its inline script.
# ``json.dumps`` already escapes every non-ASCII character, including U+2028 and U+2029.
_SCRIPT_ESCAPES = {ord("<"): "\\u003c", ord(">"): "\\u003e", ord("&"): "\\u0026"}
# The audit request ID bound of the SQL audit functions, in UTF-8 bytes. JSON Schema measures
# strings in characters, so the generated validator cannot state this bound.
_MAX_REQUEST_ID_BYTES = 512
_UNVERIFIED_COMPATIBILITY = (
    "Unable to verify Workhorse schema compatibility because the database query failed."
)
_LOGGER = logging.getLogger("workhorse.dashboard")
_CONTENT_TYPES = {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".woff2": "font/woff2",
}


@dataclass(frozen=True)
class DashboardPrincipal:
    """Identity established by the embedding application's authorization boundary."""

    actor: str


@dataclass(frozen=True)
class DashboardResponse:
    status: int
    body: bytes
    headers: tuple[tuple[str, str], ...] = ()


class DashboardProcedure(Protocol):
    def __call__(self, input: object, actor: str) -> object: ...


Authorize = Callable[[dict[str, object]], DashboardPrincipal | bool | DashboardResponse]


class _ApplicationProcedureError(Exception):
    """A ``ValueError`` from an application procedure, which gets the fixed 500 answer."""


def _application_procedure(handler: DashboardProcedure) -> DashboardProcedure:
    """Give a ``ValueError`` from application code the fixed 500 answer.

    The host answers its own input errors, which are ``ValueError`` subclasses, with their
    message. The message of an application exception can name a path or a database address, so
    it stays in the log.
    """

    def call(input: object, actor: str) -> object:
        try:
            return handler(input, actor)
        except ValueError as error:
            raise _ApplicationProcedureError(type(error).__name__) from error

    return call


# The directory of the ``workhorse`` package. A ``ValueError`` that code in it raises carries a
# message that Workhorse wrote.
_PACKAGE_ROOT = Path(__file__).resolve().parent.parent


_RAISE = dis.opmap["RAISE_VARARGS"]


def _raised_by_workhorse(error: BaseException) -> bool:
    """Whether a ``raise`` statement of the ``workhorse`` package raised ``error``.

    A function of the runtime, such as ``int``, adds no frame of its own, so its error ends in the
    frame of its caller. That frame then runs a call, not a ``raise`` statement.
    """
    traceback = error.__traceback__
    if traceback is None:
        return False
    while traceback.tb_next is not None:
        traceback = traceback.tb_next
    code = traceback.tb_frame.f_code
    return (
        Path(code.co_filename).resolve().is_relative_to(_PACKAGE_ROOT)
        and code.co_code[traceback.tb_lasti] == _RAISE
    )


def _declared_only(procedure: str, value: object) -> object:
    """Return a valid input without the object keys that its request schema does not declare.

    The TypeScript host's schema parse drops these keys. Each SQL procedure reads its input
    document by key, so an undeclared key, such as a health document in a system read, must not
    reach SQL. An object schema with ``additionalProperties``, such as a signal payload, is free
    JSON and keeps every key.
    """
    schema = _INPUT_SCHEMAS.get(procedure)
    return value if not isinstance(schema, dict) else _declared(schema, schema, value)


# The JSON types of the free JSON schema, which accepts every JSON value.
_FREE_JSON_TYPES = frozenset({"string", "number", "boolean", "null", "array", "object"})


def _resolved(schema: dict[str, Any], root: dict[str, Any]) -> dict[str, Any] | None:
    """Follow the ``$ref`` chain of `schema` to the schema that it names."""
    seen = 0
    while isinstance(schema.get("$ref"), str):
        seen += 1
        resolved = root.get("$defs", {}).get(schema["$ref"].removeprefix("#/$defs/"))
        if not isinstance(resolved, dict) or seen > len(root.get("$defs", {})):
            return None
        schema = resolved
    return schema


def _free_json(schema: dict[str, Any]) -> bool:
    """Whether `schema` accepts every JSON value, such as a signal payload.

    Such a schema declares no keys, so every key of the value stays.
    """
    branches = schema.get("anyOf")
    return (
        isinstance(branches, list)
        and len(branches) == len(_FREE_JSON_TYPES)
        and {branch.get("type") for branch in branches if isinstance(branch, dict)}
        == _FREE_JSON_TYPES
    )


def _json_type_matches(schema: dict[str, Any], root: dict[str, Any], value: object) -> bool:
    """Whether the JSON type of `value` is a type that `schema` accepts, without its children.

    validate_input already accepted the whole value, so the type picks the branch of an
    ``anyOf``. The check reads only the top of the value, so a nested value costs one check.
    """
    resolved = _resolved(schema, root)
    if resolved is None:
        return False
    branches = resolved.get("anyOf")
    if isinstance(branches, list):
        return any(
            isinstance(branch, dict) and _json_type_matches(branch, root, value)
            for branch in branches
        )
    kind = resolved.get("type")
    if kind is None:
        return True
    if kind == "null":
        return value is None
    if kind == "boolean":
        return isinstance(value, bool)
    if kind == "string":
        return isinstance(value, str)
    if kind == "integer":
        return _is_integer(value)
    if kind == "number":
        return isinstance(value, int | float) and not isinstance(value, bool)
    if kind == "array":
        return isinstance(value, list)
    if kind == "object":
        return isinstance(value, dict)
    return False


def _is_integer(value: object) -> bool:
    """Whether a JSON number is an integer by its value, as JSON Schema defines it."""
    if isinstance(value, bool):
        return False
    return isinstance(value, int) or (isinstance(value, float) and value.is_integer())


# The largest integer that every double up to it holds exactly.
_MAX_SAFE_INTEGER = 2**53


def _declared_number(value: object) -> object:
    """A number of a declared field as the TypeScript host sends it to SQL.

    The parse already read the number as the nearest double. ``JSON.stringify`` writes an integral
    double such as 2.0 as ``2``, and a SQL function can read the field as an integer. So an
    integral float up to 2^53 in magnitude becomes an ``int``. A negative zero becomes 0.
    """
    if isinstance(value, float) and value.is_integer() and abs(value) <= _MAX_SAFE_INTEGER:
        return int(value)
    return value


def _declared(schema: dict[str, Any], root: dict[str, Any], value: object) -> object:
    resolved = _resolved(schema, root)
    if resolved is None or _free_json(resolved):
        return value
    schema = resolved
    if schema.get("type") in ("integer", "number"):
        return _declared_number(value)
    branches = schema.get("anyOf")
    if isinstance(branches, list):
        # The first branch whose JSON type matches owns the value. The validator already accepted
        # the whole value, and no anyOf of a request schema has two branches of one container type.
        for branch in branches:
            if isinstance(branch, dict) and _json_type_matches(branch, root, value):
                return _declared(branch, root, value)
        return value
    if isinstance(value, dict):
        additional = schema.get("additionalProperties")
        if isinstance(additional, dict):
            return {name: _declared(additional, root, child) for name, child in value.items()}
        properties = schema.get("properties")
        if not isinstance(properties, dict):
            return value
        return {
            name: _declared(properties[name], root, child)
            for name, child in value.items()
            if isinstance(properties.get(name), dict)
        }
    items = schema.get("items")
    if isinstance(value, list) and isinstance(items, dict):
        return [_declared(items, root, item) for item in value]
    return value


# The deepest nesting of arrays and objects that a request body can have. The input checks walk
# a value by recursion, so a deeper body would exhaust the Python stack.
_MAX_JSON_DEPTH = 128


_MALFORMED_REQUEST = (
    "Malformed request. Ensure the request body is properly formatted and the 'Content-Type' "
    "header is set correctly."
)


def _reject_constant(_name: str) -> object:
    raise DashboardInputValidationError(_MALFORMED_REQUEST)


def _request_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    value = dict(pairs)
    if len(value) != len(pairs):
        raise DashboardInputValidationError(_MALFORMED_REQUEST)
    return value


# The message of the refusal of a number past the double range. Each dashboard host gives it.
_NUMBER_PAST_DOUBLE_RANGE = "request body has a number past the double range"

# An integer token of more digits is at least 10**309, past the largest double.
_MAX_DOUBLE_DIGITS = 309


def _read_number(token: str) -> int | float:
    length = len(token) - token.startswith("-")
    if length > 1000:
        raise DashboardInputValidationError("request body has a number longer than 1000 characters")
    if "." in token or "e" in token or "E" in token:
        return float(token)
    if length > _MAX_DOUBLE_DIGITS:
        raise DashboardInputValidationError(_NUMBER_PAST_DOUBLE_RANGE)
    return int(token)


def _past_double_range(value: object) -> bool:
    """Whether a parsed number is past the double range, where ``JSON.parse`` gives infinity."""
    if isinstance(value, float):
        return not math.isfinite(value)
    if isinstance(value, int) and not isinstance(value, bool):
        try:
            float(value)
        except OverflowError:
            return True
    return False


def _parse_body(body: bytes) -> object:
    """Parse a request body as strict JSON, with a bounded depth and only finite numbers.

    ``json.loads`` reads a token with a fraction or an exponent as the nearest double, as
    ``JSON.parse`` does. It keeps an integer token exactly, so a free JSON value keeps a large
    integer. A number past the double range is an error in each field, also in free JSON and in a
    field that the procedure does not declare (ADR 0132).
    """
    try:
        value = json.loads(
            body or b"{}",
            parse_constant=_reject_constant,
            parse_int=_read_number,
            parse_float=_read_number,
            object_pairs_hook=_request_object,
        )
    except (json.JSONDecodeError, UnicodeDecodeError):
        raise DashboardInputValidationError(_MALFORMED_REQUEST) from None
    except RecursionError:
        raise DashboardInputValidationError(
            f"request body is nested deeper than {_MAX_JSON_DEPTH} levels"
        ) from None
    pending: list[tuple[object, int]] = [(value, 1)]
    while pending:
        item, depth = pending.pop()
        if _past_double_range(item):
            # JSON.parse reads a number such as 1e999 as infinity, which JSON cannot hold.
            raise DashboardInputValidationError(_NUMBER_PAST_DOUBLE_RANGE)
        if isinstance(item, dict | list):
            if depth > _MAX_JSON_DEPTH:
                raise DashboardInputValidationError(
                    f"request body is nested deeper than {_MAX_JSON_DEPTH} levels"
                )
            children = item.values() if isinstance(item, dict) else item
            pending.extend((child, depth + 1) for child in children)
    return value


def _input_issue(path: list[str | int], message: str, **fields: object) -> _DashboardRPCError:
    issue: dict[str, object] = {**fields, "path": path, "message": message}
    issue.setdefault("code", "custom")
    return _DashboardRPCError(400, "BAD_REQUEST", "Input validation failed", {"issues": [issue]})


def _blank(path: list[str | int]) -> _DashboardRPCError:
    return _input_issue(
        path,
        "Too small: expected string to have >=1 characters",
        origin="string",
        code="too_small",
        minimum=1,
        inclusive=True,
    )


# The characters that ECMAScript String.prototype.trim removes: WhiteSpace and LineTerminator.
# Python's str.strip uses another set, for example it keeps U+FEFF and removes U+0085.
_ECMA_WHITESPACE = (
    "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008"
    "\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def _trim(value: str) -> str:
    return value.strip(_ECMA_WHITESPACE)


# The top-level string inputs that the reference router trims and then requires to be non-empty.
_TRIMMED_KEYS = frozenset({"queue", "worker", "taskType", "workerId", "namespace", "name"})


def _declares(procedure: str, *path: str) -> bool:
    """Whether the request schema of `procedure` declares the object property at `path`.

    The router drops an undeclared key without a check, so only a declared field is trimmed.
    """
    root = _INPUT_SCHEMAS.get(procedure)
    if not isinstance(root, dict):
        return False
    schema: dict[str, Any] | None = root
    for name in path:
        schema = _object_schema(schema, root) if schema is not None else None
        properties = schema.get("properties") if schema is not None else None
        child = properties.get(name) if isinstance(properties, dict) else None
        if not isinstance(child, dict):
            return False
        schema = child
    return True


def _object_schema(schema: dict[str, Any], root: dict[str, Any]) -> dict[str, Any] | None:
    """The object schema that `schema` names directly, through a ``$ref``, or in an ``anyOf``."""
    resolved = _resolved(schema, root)
    if resolved is None:
        return None
    branches = resolved.get("anyOf")
    if isinstance(branches, list):
        for branch in branches:
            found = _object_schema(branch, root) if isinstance(branch, dict) else None
            if found is not None and isinstance(found.get("properties"), dict):
                return found
        return None
    return resolved


def _trimmed(procedure: str, value: object) -> object:
    """Trim the string inputs that the reference router trims, and refuse an empty result.

    The request schemas state only a minimum length, so a string of spaces passes them. The
    TypeScript router trims these strings before it checks their bounds, so this runs before the
    schema check. It changes only strings, so a value of another type reaches the schema check.
    """
    if not isinstance(value, dict):
        return value
    result = dict(value)
    for key in _TRIMMED_KEYS & result.keys():
        if isinstance(result[key], str) and _declares(procedure, key):
            result[key] = _trim(result[key])
            if not result[key]:
                raise _blank([key])
    search = result.get("search")
    # The group list search reaches PostgreSQL as sent. The schema counts its length before any
    # trim, and dashboard_task_groups_v1 removes only the space characters that every backend
    # removes, so a blank search selects every group.
    if isinstance(search, str) and _declares(procedure, "search") and procedure != "taskGroups":
        search = _trim(search)
        if procedure in {"tasks", "tasksCursor"}:
            # A task search can be empty. _empty_text_is_none turns it into no search after the
            # schema check.
            result["search"] = search
        elif not search:
            raise _blank(["search"])
        else:
            result["search"] = search
    tags = result.get("tags")
    if isinstance(tags, list) and _declares(procedure, "tags"):
        trimmed_tags = [_trim(tag) if isinstance(tag, str) else tag for tag in tags]
        for index, tag in enumerate(trimmed_tags):
            if tag == "":
                raise _blank(["tags", index])
        result["tags"] = trimmed_tags
    definition = result.get("definition")
    if (
        isinstance(definition, dict)
        and isinstance(definition.get("timezone"), str)
        and _declares(procedure, "definition", "timezone")
    ):
        timezone = _trim(definition["timezone"])
        if not timezone:
            raise _blank(["definition", "timezone"])
        result["definition"] = {**definition, "timezone": timezone}
    audit = result.get("audit")
    if isinstance(audit, dict):
        audit = dict(audit)
        for field in ("actor", "reason", "requestId"):
            text = audit.get(field)
            if not isinstance(text, str) or not _declares(procedure, "audit", field):
                continue
            text = _trim(text)
            if field == "reason" and procedure == "cancelTask":
                # A cancellation reason is optional. _empty_text_is_none turns an empty one into
                # no reason after the schema check.
                audit[field] = text
            elif not text:
                raise _blank(["audit", field])
            else:
                audit[field] = text
        result["audit"] = audit
    return result


def _empty_text_is_none(procedure: str, value: object) -> object:
    """Give an empty task search or cancellation reason the value None, as the router does."""
    if not isinstance(value, dict):
        return value
    if procedure in {"tasks", "tasksCursor"} and value.get("search") == "":
        return {**value, "search": None}
    audit = value.get("audit")
    if procedure == "cancelTask" and isinstance(audit, dict) and audit.get("reason") == "":
        return {**value, "audit": {**audit, "reason": None}}
    return value


def _instant(text: str) -> datetime:
    """An instant that the request pattern accepted, to the millisecond as JavaScript reads it."""
    head, dot, fraction = text.removesuffix("Z").partition(".")
    return datetime.fromisoformat(
        f"{head}.{(fraction[:3]).ljust(3, '0')}+00:00" if dot else f"{head}+00:00"
    )


def _check_procedure_input(procedure: str, value: object) -> None:
    """Refuse the inputs that the reference router refuses and the request schemas cannot state."""
    if not isinstance(value, dict):
        return
    if procedure == "events":
        start, end = value.get("rangeStart"), value.get("rangeEnd")
        if (start is None) != (end is None):
            raise _input_issue(
                ["rangeStart" if start is None else "rangeEnd"],
                "rangeStart and rangeEnd must be supplied together",
            )
        if isinstance(start, str) and isinstance(end, str) and _instant(start) >= _instant(end):
            raise _input_issue(["rangeEnd"], "rangeEnd must be later than rangeStart")
    if procedure in {
        "overrideMaintenancePolicy",
        "overrideRetentionPolicy",
        "previewRetentionPolicy",
    }:
        definition = value.get("definition")
        if definition == {}:
            raise _input_issue(["definition"], "At least one setting is required")
        if isinstance(definition, dict):
            interval = definition.get("statisticsRollupIntervalMs")
            if (
                isinstance(interval, int)
                and not isinstance(interval, bool)
                and 0 < interval < 1_000
            ):
                raise _input_issue(
                    ["definition", "statisticsRollupIntervalMs"],
                    "Use 0 to opt out or at least 1000",
                )


def _oversized_request_id(input_value: object) -> bool:
    if not isinstance(input_value, dict):
        return False
    audit = input_value.get("audit")
    if not isinstance(audit, dict):
        return False
    request_id = audit.get("requestId")
    return (
        isinstance(request_id, str)
        and len(request_id.encode("utf-8", "surrogatepass")) > _MAX_REQUEST_ID_BYTES
    )


def _normalize_dashboard_path(path: str) -> str:
    normalized = "/" + "/".join(part for part in path.split("/") if part)
    return "" if normalized == "/" else normalized


def _canonical_host(host: str, scheme: str) -> str:
    """Lowercase a host[:port] and drop the default port, so one address has one spelling."""
    host = host.lower()
    default = {"http": ":80", "https": ":443"}.get(scheme)
    if default is not None and host.endswith(default):
        host = host[: -len(default)]
    return f"{scheme}://{host}"


def _allowed_hosts(entries: tuple[str, ...]) -> frozenset[str]:
    allowed: set[str] = set()
    for entry in entries:
        parsed = urlsplit("http://" + entry)
        if parsed.netloc != entry or parsed.path or parsed.query or parsed.fragment or "@" in entry:
            raise ValueError(f"dashboard allowed host must be a bare host[:port]: {entry!r}")
        allowed.add(_canonical_host(entry, "http"))
        allowed.add(_canonical_host(entry, "https"))
    return frozenset(allowed)


class _CompatibilityRefused(Exception):
    """The compatibility check refused the connection lent to a procedure."""

    def __init__(self, error: Exception) -> None:
        super().__init__(str(error))
        self.error = error


class DashboardHost:
    """A WSGI application serving one embedded dashboard and its RPC contract.

    ``connection`` gives the host its database connections. It can be one of three values:

    - A psycopg connection with ``autocommit=True``. The host runs one procedure at a time on it,
      and no other code may use the connection while a request runs. The host never replaces it,
      so after the connection is lost, each request fails until the application makes a new host.
    - A connection factory: a callable with no arguments that returns a new psycopg connection with
      ``autocommit=True``. The host calls it when a request first needs a connection, and runs one
      procedure at a time on that connection. If a procedure ends with the connection closed,
      broken, or inside a transaction, the host closes it, and the next request gets a new one.
      The host calls the factory while it holds its lock. A procedure request waits for the lock at
      most ``statement_timeout_ms``, and then fails with the existing 503 or 500 answer and does
      not send the procedure. The page and its assets do not wait for the factory connection. The
      request that calls the factory waits until the factory returns, so the factory must bound its
      connect time, for example
      ``partial(psycopg.connect, url, autocommit=True, connect_timeout=5)``.
    - A ``psycopg_pool.ConnectionPool`` whose connections use ``autocommit=True``. The host borrows
      one connection for each procedure and returns it to the pool on every path. Procedures of
      different requests can run at the same time. The pool replaces a lost connection. The
      ``timeout`` of the pool bounds the wait for a connection.

    The host never sends a procedure again after it loses a connection. The request that finds the
    lost connection fails, and only the next request uses a new connection. A factory or pool
    connection without autocommit, or one that psycopg does not report idle, fails its request, and
    the host does not use it. A procedure that returns and leaves its factory or pool connection in
    that state also fails its request. The host closes that connection, so the open transaction does
    not commit.

    The host checks schema compatibility one time for a pool or one connection. A factory can give a
    connection to a different database, so the host checks each new factory connection before a
    procedure uses it.

    ``allowed_hosts`` lists the ``host[:port]`` values the dashboard answers to. When set, a
    request under ``path`` whose ``Host`` is not listed receives 421 Misdirected Request before
    ``authorize`` runs. Letter case and a default port do not matter. Leave it empty when the
    embedding application already validates ``Host``.

    ``statement_timeout_ms`` bounds each dashboard read. The host runs each read in its own
    read-only transaction, and PostgreSQL cancels a read that runs longer. The procedure then
    answers the ``TIMEOUT`` RPC error with status 408. The default is 15,000 ms. With a connection
    factory, it also bounds the wait of a request for the factory connection. The bound applies
    only when the host owns the transaction, which is when psycopg reports the connection idle.
    If the connection is inside a transaction of the caller when a read starts, or its state is not
    reported, the read runs directly with no bound, and the host commits nothing and rolls nothing
    back.

    ``redact_error_stacks`` removes the stack of each worker error from task detail, the event
    feed, and event detail, also from ``details.error`` of a ``failed`` or ``retry_scheduled``
    event. The event search then does not match a withheld stack. A request cannot change it. The
    default ``False`` returns each error as stored.
    """

    def __init__(
        self,
        connection: object,
        *,
        authorize: Authorize,
        path: str = "/workhorse",
        environment: str = "development",
        audit_actor: str | None = None,
        read_only: bool = False,
        admin_actors: tuple[str, ...] | None = None,
        browser_modules: tuple[str, ...] = (),
        configured_workers: tuple[str, ...] = (),
        maintenance_loops: Mapping[str, int] | None = None,
        enqueue_test: DashboardProcedure | None = None,
        set_schedule_paused: DashboardProcedure | None = None,
        allowed_hosts: tuple[str, ...] = (),
        statement_timeout_ms: int = _DASHBOARD_STATEMENT_TIMEOUT_MS,
        redact_error_stacks: bool = False,
        _procedures: Mapping[str, DashboardProcedure] | None = None,
        _skip_compatibility_check: bool = False,
    ) -> None:
        if (
            isinstance(statement_timeout_ms, bool)
            or not isinstance(statement_timeout_ms, int)
            or statement_timeout_ms < 1
        ):
            raise ValueError("dashboard statement_timeout_ms must be a positive integer")
        # A request waits for a factory connection at most as long as one dashboard read can run.
        source = _connection_source(connection, wait_timeout_ms=statement_timeout_ms)
        self.base_path = _normalize_dashboard_path(path)
        self._allowed_hosts = _allowed_hosts(allowed_hosts)
        self._authorize = authorize
        self._environment = environment
        self._audit_actor = audit_actor
        self._read_only = read_only
        if admin_actors is not None and (
            not isinstance(admin_actors, (tuple, list))
            or any(
                not isinstance(actor, str) or not any(symbol > " " for symbol in actor)
                for actor in admin_actors
            )
        ):
            raise ValueError("admin_actors must contain nonblank actor names")
        self._admin_actors = None if admin_actors is None else frozenset(admin_actors)
        self._browser_modules = browser_modules
        self._executor = _LentExecutor(source)
        # A pool or one connection reaches one database, so one passing check holds for the life
        # of the host. A factory can give a connection to another database, so the host checks
        # each new factory connection, and it reads the health document again for it.
        self._factory = source if isinstance(source, _FactoryConnections) else None

        def builtins(restricted: bool) -> dict[str, Callable[[object, str], object]]:
            return _DashboardBackend(
                self._executor,
                environment=environment,
                configured_workers=configured_workers,
                maintenance_loops=maintenance_loops or {"tickIntervalMs": 1_000},
                read_only=restricted,
                statement_timeout_ms=statement_timeout_ms,
                redact_error_stacks=redact_error_stacks,
                connection_generation=None if self._factory is None else self._factory.generation,
            ).procedures()

        extensions = dict(_procedures or {})
        if enqueue_test is not None:
            extensions["enqueueTest"] = enqueue_test
        if set_schedule_paused is not None:
            extensions["setSchedulePaused"] = set_schedule_paused
        overrides = {name: _application_procedure(handler) for name, handler in extensions.items()}
        self._procedures = {**builtins(read_only), **overrides}
        self._restricted = (
            self._procedures
            if admin_actors is None or read_only
            else {**builtins(True), **overrides}
        )
        # With a pool, the public callbacks run after the host gives its connection back, so a
        # callback can borrow from the same pool without waiting for the connection that its own
        # request holds. With one connection or a factory, the host runs one procedure at a time,
        # and a callback can use that connection, so the callbacks stay inside the lend.
        self._callbacks = (
            frozenset(
                name
                for name, callback in (
                    ("enqueueTest", enqueue_test),
                    ("setSchedulePaused", set_schedule_paused),
                )
                if callback is not None
            )
            if isinstance(source, _PooledConnections)
            else frozenset()
        )
        self._skip_compatibility_check = _skip_compatibility_check
        self._compatible = False
        self._compatibility_lock = Lock()
        self._assets: dict[str, bytes] | None = None
        self._assets_lock = Lock()

    def __call__(
        self,
        environ: dict[str, object],
        start_response: Callable[[str, list[tuple[str, str]]], object],
    ) -> Iterable[bytes]:
        response = self.handle(environ)
        headers = list(response.headers)
        if not any(name.lower() == "content-length" for name, _value in headers):
            headers.append(("Content-Length", str(len(response.body))))
        try:
            phrase = HTTPStatus(response.status).phrase
        except ValueError:
            phrase = "Unknown Status"
        start_response(f"{response.status} {phrase}", headers)
        return [response.body]

    def owns(self, path: str) -> bool:
        return path == self.base_path or path.startswith(self.base_path + "/")

    def handle(self, environ: dict[str, object]) -> DashboardResponse:
        path = str(environ.get("PATH_INFO", ""))
        if not self.owns(path):
            return self._json(404, {"error": "Not Found"})
        # A name the dashboard does not answer to may resolve to this listener, so its requests
        # are refused before any credential or session is consulted.
        if self._allowed_hosts and (
            _canonical_host(
                str(environ.get("HTTP_HOST", "")), str(environ.get("wsgi.url_scheme", "http"))
            )
            not in self._allowed_hosts
        ):
            return self._json(421, {"error": "Misdirected Request"})
        authorization = self._authorize(environ)
        if isinstance(authorization, DashboardResponse):
            return authorization
        # A verified principal names the actor; the audit actor stands in only for a bare True.
        if authorization is True:
            actor = self._audit_actor or "dashboard"
        elif isinstance(authorization, DashboardPrincipal):
            actor = authorization.actor
            if self._admin_actors is not None and not isinstance(actor, str):
                return self._json(403, {"error": "Forbidden"})
        else:
            # False, None, or any other value grants nothing, so the request fails closed.
            return self._json(401, {"error": "Unauthorized"})
        rpc_prefix = self.base_path + "/rpc/dashboard/"
        # The page, its assets and the redirect read no database. A factory host checks the
        # connection of each procedure, so these requests do not wait for the factory connection.
        if self._factory is None or path.startswith(rpc_prefix):
            try:
                self._assert_compatible()
            except Exception as error:
                return self._compatibility_refusal(error)

        if not path.startswith(rpc_prefix) and self._cross_origin_read(environ):
            return self._json(403, {"error": "A same-origin request is required"})
        mount_root = self.base_path or "/"
        if path == mount_root:
            return DashboardResponse(302, b"", (("Location", self.base_path + "/tasks"),))
        asset_prefix = self.base_path + "/assets/"
        if path.startswith(asset_prefix):
            return self._asset(path[len(self.base_path) + 1 :])
        restricted = self._admin_actors is not None and (
            self._read_only or authorization is True or actor not in self._admin_actors
        )
        if path.startswith(rpc_prefix):
            return self._rpc(environ, path[len(rpc_prefix) :], actor, restricted)
        return self._application(actor, restricted)

    def _compatibility_refusal(self, error: Exception) -> DashboardResponse:
        if isinstance(error, _ProtocolCompatibilityError):
            return self._json(503, {"error": str(error)})
        # A driver error can name the database host, user, or path, so it stays in the log.
        _LOGGER.error("Dashboard schema compatibility check failed", exc_info=error)
        return self._json(503, {"error": _UNVERIFIED_COMPATIBILITY})

    def _assert_compatible(self) -> None:
        if self._skip_compatibility_check:
            return
        if self._factory is not None:
            with self._executor.lend():
                self._assert_lent_compatible()
            return
        if self._compatible:
            return
        with self._compatibility_lock:
            if not self._compatible:
                with self._executor.lend():
                    _assert_sync_compatible(self._executor)
                self._compatible = True

    def _assert_lent_compatible(self) -> None:
        """Check compatibility on a new factory connection before a procedure uses it.

        Call this only while the executor lends a connection. The check of `handle` usually
        covers the connection, but the host can replace it before the procedure starts.
        """
        if self._skip_compatibility_check or self._factory is None:
            return
        if self._factory.unchecked():
            _assert_sync_compatible(self._executor)
            self._factory.checked()

    def _rpc(
        self, environ: dict[str, object], procedure: str, actor: str, restricted: bool
    ) -> DashboardResponse:
        if str(environ.get("REQUEST_METHOD", "GET")) != "POST":
            refused = self._rpc_error(405, "METHOD_NOT_SUPPORTED", "Method Not Supported")
            return DashboardResponse(
                refused.status, refused.body, (*refused.headers, ("Allow", "POST"))
            )
        if procedure not in _MUTATIONS and self._cross_origin_read(environ):
            return self._json(403, {"error": "A same-origin request is required"})
        if procedure in _MUTATIONS:
            if not self._same_origin(environ):
                return self._json(403, {"error": "A same-origin mutation request is required"})
            if self._read_only or restricted:
                return self._rpc_error(403, "FORBIDDEN", "This dashboard is read-only")
        if self._admin_actors is not None and procedure not in _INPUT_SCHEMAS:
            return self._rpc_error(404, "NOT_FOUND", "Procedure not found")
        handler = (self._restricted if restricted else self._procedures).get(procedure)
        if handler is None:
            if procedure in _OPTIONAL_MUTATIONS:
                return self._rpc_error(
                    403, "FORBIDDEN", f"This dashboard host does not provide the {procedure} action"
                )
            return self._rpc_error(404, "NOT_FOUND", "Procedure not found")
        body = self._read_body(environ)
        if body is None:
            return self._rpc_error(413, "PAYLOAD_TOO_LARGE", "Payload Too Large")
        input_value: object = None
        calling = False
        try:
            envelope = _parse_body(body)
            if not isinstance(envelope, dict):
                raise DashboardInputValidationError("request envelope must be an object")
            input_value = envelope.get("json")
            # The request ID bound counts the bytes as sent, before the trim, as in the router.
            oversized_request_id = procedure in _MUTATIONS and _oversized_request_id(input_value)
            input_value = _trimmed(procedure, input_value)
            validate_input(procedure, input_value)
            input_value = _empty_text_is_none(procedure, _declared_only(procedure, input_value))
            if (
                procedure == "enqueueTest"
                and isinstance(input_value, dict)
                and input_value.get("kind") == "feature"
                and "feature" not in input_value
            ):
                raise _DashboardRPCError(
                    400,
                    "BAD_REQUEST",
                    "Input validation failed",
                    {
                        "issues": [
                            {
                                "code": "custom",
                                "path": ["feature"],
                                "message": "The feature demo kind requires a feature family",
                            }
                        ]
                    },
                )
            if oversized_request_id:
                raise _DashboardRPCError(
                    400,
                    "BAD_REQUEST",
                    "Input validation failed",
                    {
                        "issues": [
                            {
                                "code": "custom",
                                "path": ["audit", "requestId"],
                                "message": "The request ID must contain at most 512 UTF-8 bytes",
                            }
                        ]
                    },
                )
            _check_procedure_input(procedure, input_value)
            if isinstance(input_value, dict) and isinstance(input_value.get("audit"), dict):
                input_value = dict(input_value)
                input_value["audit"] = {**input_value["audit"], "actor": actor}
            calling = True
            try:
                callback = procedure in self._callbacks
                with self._executor.lend():
                    try:
                        self._assert_lent_compatible()
                    except Exception as error:
                        # The refusal goes out of the lend as an error, so the lend does not
                        # examine the connection as after a procedure that completed.
                        raise _CompatibilityRefused(error) from error
                    if not callback:
                        result = handler(input_value, actor)
                if callback:
                    result = handler(input_value, actor)
            except _CompatibilityRefused as refused:
                return self._compatibility_refusal(refused.error)
            # A result that JSON cannot hold, such as NaN, fails here and gets the fixed 500 answer.
            response = self._json(200, {} if result is None else {"json": result})
        except DashboardInputValidationError as error:
            if (
                procedure == "tasks"
                and isinstance(input_value, dict)
                and _is_integer(input_value.get("page"))
                and input_value["page"] < 1
            ):
                return self._rpc_error(
                    400,
                    "BAD_REQUEST",
                    "Input validation failed",
                    {
                        "issues": [
                            {
                                "origin": "number",
                                "code": "too_small",
                                "minimum": 1,
                                "inclusive": True,
                                "path": ["page"],
                                "message": "Too small: expected number to be >=1",
                            }
                        ]
                    },
                )
            return self._rpc_error(400, "BAD_REQUEST", str(error))
        except (json.JSONDecodeError, ValueError) as error:
            # A refused input keeps its message only when the host or Workhorse wrote it. A driver
            # or a library can put a stored value or an address in its message.
            if calling and not _raised_by_workhorse(error):
                _LOGGER.error("workhorse dashboard: procedure %s failed", procedure, exc_info=error)
                return self._rpc_error(500, "INTERNAL_SERVER_ERROR", "Internal server error")
            return self._rpc_error(400, "BAD_REQUEST", str(error))
        except _DashboardRPCError as error:
            return self._rpc_error(error.status, error.code, error.message, error.data)
        except Exception:
            # The exception text can name a path or a database address, so it stays in the log.
            _LOGGER.exception("workhorse dashboard: procedure %s failed", procedure)
            return self._rpc_error(500, "INTERNAL_SERVER_ERROR", "Internal server error")
        return response

    @staticmethod
    def _read_body(environ: dict[str, object]) -> bytes | None:
        """Read at most ``_MAX_REQUEST_BYTES``, or return None for a body that is larger."""
        declared = str(environ.get("CONTENT_LENGTH", "") or "")
        stream = cast(Any, environ["wsgi.input"])
        if declared:
            # A length too long to parse is too large; the check also keeps int() within its limit.
            if len(declared) > 20 or not declared.isascii() or not declared.isdigit():
                return None
            length = int(declared)
            if length > _MAX_REQUEST_BYTES:
                return None
            return cast(bytes, stream.read(length))
        # Without a declared length WSGI defines the stream's end only when the server marks it.
        if not environ.get("wsgi.input_terminated"):
            return b""
        body = cast(bytes, stream.read(_MAX_REQUEST_BYTES + 1))
        return None if len(body) > _MAX_REQUEST_BYTES else body

    def _cross_origin_read(self, environ: dict[str, object]) -> bool:
        # A browser sends Origin on every cross-origin fetch, so a host CORS policy cannot expose a
        # read to a foreign page. A top-level navigation sends none.
        return "HTTP_ORIGIN" in environ and not self._same_origin(environ)

    def _same_origin(self, environ: dict[str, object]) -> bool:
        origin = environ.get("HTTP_ORIGIN")
        if not isinstance(origin, str):
            return False
        try:
            parsed = urlsplit(origin)
        except ValueError:
            # An unparsable Origin, such as "https://[", is never evidence of this origin.
            return False
        # An origin is a scheme and an authority. A path also catches two joined Origin headers.
        if not parsed.netloc:
            return False
        if origin.lower() != f"{parsed.scheme}://{parsed.netloc}".lower() or "@" in origin:
            return False
        scheme = str(environ.get("wsgi.url_scheme", "http"))
        host = str(environ.get("HTTP_HOST", ""))
        return _canonical_host(parsed.netloc, parsed.scheme) == _canonical_host(host, scheme)

    def _application(self, actor: str, restricted: bool) -> DashboardResponse:
        template = self._bundle_files()["app/index.html"].decode()
        config: dict[str, object] = {
            "basePath": self.base_path,
            "rpcUrl": self.base_path + "/rpc",
            "auditActor": actor,
            "workhorseVersion": _WORKHORSE_VERSION,
            "authentication": None,
            "demoTools": not restricted and "enqueueTest" in self._procedures,
            "workspaces": [],
            "workspace": None,
        }
        modules = "".join(
            f'<script type="module" src="{escape(source, quote=True)}"></script>'
            for source in self._browser_modules
        )
        html = template.replace(
            "/*__WORKHORSE_RUNTIME_CONFIG__*/",
            "window.workhorseDashboard = "
            + json.dumps(config, separators=(",", ":")).translate(_SCRIPT_ESCAPES),
        ).replace("<!--__WORKHORSE_BROWSER_MODULES__-->", modules)
        return DashboardResponse(
            200,
            html.encode(),
            (("Content-Type", "text/html; charset=utf-8"), ("Cache-Control", "no-store")),
        )

    def _asset(self, name: str) -> DashboardResponse:
        if ".." in name.split("/") or name.startswith("/"):
            return self._json(404, {"error": "Not Found"})
        data = self._bundle_files().get("app/" + name)
        if data is None:
            return self._json(404, {"error": "Not Found"})
        suffix = "." + name.rsplit(".", 1)[-1] if "." in name else ""
        content_type = _CONTENT_TYPES.get(
            suffix, mimetypes.guess_type(name)[0] or "application/octet-stream"
        )
        return DashboardResponse(
            200,
            data,
            (
                ("Content-Type", content_type),
                ("Cache-Control", "public, max-age=31536000, immutable"),
            ),
        )

    def _bundle_files(self) -> dict[str, bytes]:
        if self._assets is not None:
            return self._assets
        with self._assets_lock:
            if self._assets is None:
                resources = importlib.resources.files(__package__)
                manifest = json.loads(resources.joinpath("bundle.json").read_text())
                archive = resources.joinpath(manifest["archive"]).read_bytes()
                files: dict[str, bytes] = {}
                with tarfile.open(fileobj=BytesIO(archive), mode="r:gz") as bundle:
                    for member in bundle.getmembers():
                        if member.isfile():
                            extracted = bundle.extractfile(member)
                            if extracted is not None:
                                files[member.name] = extracted.read()
                self._assets = files
        return self._assets

    @staticmethod
    def _json(status: int, value: object) -> DashboardResponse:
        return DashboardResponse(
            status,
            json.dumps(value, separators=(",", ":"), default=str, allow_nan=False).encode(),
            (("Content-Type", "application/json; charset=utf-8"),),
        )

    @classmethod
    def _rpc_error(
        cls, status: int, code: str, message: str, data: object | None = None
    ) -> DashboardResponse:
        error: dict[str, object] = {
            "defined": False,
            "code": code,
            "status": status,
            "message": message,
        }
        if data is not None:
            error["data"] = data
        return cls._json(
            status,
            {"json": error},
        )


__all__ = [
    "Authorize",
    "DashboardHost",
    "DashboardPrincipal",
    "DashboardProcedure",
    "DashboardResponse",
]
