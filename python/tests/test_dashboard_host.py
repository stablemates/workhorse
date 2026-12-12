from __future__ import annotations

import io
import json
import re
from collections.abc import Callable, Iterable
from typing import cast

import pytest
from psycopg.rows import tuple_row

from workhorse import admin, dashboard
from workhorse._version import WORKHORSE_VERSION
from workhorse.dashboard import DashboardHost, DashboardPrincipal, DashboardResponse
from workhorse.errors import ProtocolCompatibilityError


class _Connection:
    autocommit = True

    def cursor(self, *, row_factory: object = None) -> object:
        assert row_factory is tuple_row
        raise AssertionError("the transport test must not query PostgreSQL")


def _request(
    host: DashboardHost,
    path: str,
    *,
    method: str = "GET",
    body: object | None = None,
    origin: str | None = None,
    http_host: str = "example.test",
    raw_body: bytes | None = None,
) -> tuple[str, dict[str, str], bytes]:
    payload = (
        raw_body if raw_body is not None else b"" if body is None else json.dumps(body).encode()
    )
    environ: dict[str, object] = {
        "REQUEST_METHOD": method,
        "PATH_INFO": path,
        "wsgi.url_scheme": "https",
        "HTTP_HOST": http_host,
        "CONTENT_LENGTH": str(len(payload)),
        "CONTENT_TYPE": "application/json",
        "wsgi.input": io.BytesIO(payload),
    }
    if origin is not None:
        environ["HTTP_ORIGIN"] = origin
    captured: dict[str, object] = {}

    def start_response(status: str, headers: list[tuple[str, str]]) -> None:
        captured["status"] = status
        captured["headers"] = dict(headers)

    chunks = cast(Iterable[bytes], host(environ, start_response))
    return (
        cast(str, captured["status"]),
        cast(dict[str, str], captured["headers"]),
        b"".join(chunks),
    )


def _host(
    authorize: Callable[[dict[str, object]], DashboardPrincipal | bool] = lambda _: (
        DashboardPrincipal("operator@example.test")
    ),
    audit_actor: str | None = None,
    read_only: bool = False,
) -> DashboardHost:
    return DashboardHost(
        cast(object, _Connection()),
        authorize=authorize,
        environment="test",
        audit_actor=audit_actor,
        read_only=read_only,
        _procedures={"meta": lambda _input, actor: {"environment": "test", "actor": actor}},
        _skip_compatibility_check=True,
    )


@pytest.mark.parametrize(
    "identity,read_only,admins",
    [
        (True, False, ("admin",)),
        (DashboardPrincipal("reader"), False, ("admin",)),
        (DashboardPrincipal("admin"), True, ("admin",)),
        (DashboardPrincipal("admin"), False, ()),
    ],
)
def test_role_limits_controls(identity, read_only, admins) -> None:
    host = DashboardHost(
        _Connection(),
        authorize=lambda _: identity,
        audit_actor="admin",
        read_only=read_only,
        admin_actors=admins,
        _skip_compatibility_check=True,
        enqueue_test=lambda *_: pytest.fail("must not dispatch"),
        _procedures={"custom": lambda *_: pytest.fail("unclassified")},
    )
    assert b'"demoTools":false' in _request(host, "/workhorse/tasks")[2]
    for name, code in [("enqueueTest", "403 Forbidden"), ("custom", "404 Not Found")]:
        status, _, body = _request(
            host,
            "/workhorse/rpc/dashboard/" + name,
            method="POST",
            origin="https://example.test",
            body={},
        )
        assert status == code
        if name == "enqueueTest":
            assert json.loads(body)["json"]["message"] == "This dashboard is read-only"


def test_invalid_principal_actor_cannot_use_roles() -> None:
    host = DashboardHost(
        _Connection(), authorize=lambda _: DashboardPrincipal(42), admin_actors=("admin",)
    )
    assert _request(host, "/workhorse/tasks")[0] == "403 Forbidden"


def test_invalid_admin_list() -> None:
    for actors in ["admin", b"admin", (" \t",), (None,)]:
        with pytest.raises(ValueError, match="admin_actors"):
            DashboardHost(_Connection(), authorize=lambda _: True, admin_actors=actors)


def test_dashboard_host_serves_the_embedded_application() -> None:
    status, headers, _ = _request(_host(), "/workhorse")
    assert status == "302 Found"
    assert headers["Location"] == "/workhorse/tasks"

    status, headers, body = _request(_host(), "/workhorse/tasks")
    assert status == "200 OK"
    assert headers["Content-Type"] == "text/html; charset=utf-8"
    assert headers["Cache-Control"] == "no-store"
    assert b'"basePath":"/workhorse"' in body
    assert b'"auditActor":"operator@example.test"' in body
    assert f'"workhorseVersion":"{WORKHORSE_VERSION}"'.encode() in body

    asset = re.search(rb"\./assets/[^\"]+\.js", body)
    assert asset is not None
    status, headers, _ = _request(_host(), "/workhorse" + asset.group().decode()[1:])
    assert status == "200 OK"
    assert headers["Cache-Control"] == "public, max-age=31536000, immutable"

    root = DashboardHost(
        cast(object, _Connection()),
        path="/",
        authorize=lambda _: DashboardPrincipal("operator@example.test"),
        _skip_compatibility_check=True,
    )
    status, headers, _ = _request(root, "/")
    assert status == "302 Found"
    assert headers["Location"] == "/tasks"


def test_dashboard_host_requires_autocommit() -> None:
    connection = _Connection()
    connection.autocommit = False
    with pytest.raises(ValueError, match="autocommit=True"):
        DashboardHost(cast(object, connection), authorize=lambda _: True)


def test_dashboard_host_authorizes_before_dispatch() -> None:
    called = False

    def deny(_request: dict[str, object]) -> bool:
        nonlocal called
        called = True
        return False

    status, _, body = _request(_host(deny), "/workhorse/rpc/dashboard/meta", method="POST")
    assert called is True
    assert status == "401 Unauthorized"
    assert json.loads(body) == {"error": "Unauthorized"}


def test_dashboard_host_refuses_a_foreign_host_before_authorization() -> None:
    calls: list[str] = []

    def authorize(environ: dict[str, object]) -> bool:
        calls.append(str(environ["HTTP_HOST"]))
        return False

    host = DashboardHost(
        _Connection(),
        authorize=authorize,
        allowed_hosts=("127.0.0.1:4100", "Dashboard.Example:443"),
        _skip_compatibility_check=True,
    )

    status, _headers, body = _request(
        host,
        "/workhorse/rpc/dashboard/queues",
        method="POST",
        body={},
        http_host="rebound.example:4100",
    )
    assert status == "421 Misdirected Request"
    assert json.loads(body) == {"error": "Misdirected Request"}
    assert calls == []

    for listed in ("127.0.0.1:4100", "DASHBOARD.example", "dashboard.example:443"):
        status, _headers, _body = _request(host, "/workhorse", http_host=listed)
        assert status.startswith("401 ")
    assert len(calls) == 3


def test_dashboard_host_rejects_an_allowed_host_that_is_not_a_bare_host() -> None:
    with pytest.raises(ValueError, match="host"):
        DashboardHost(
            _Connection(),
            authorize=lambda _: True,
            allowed_hosts=("http://127.0.0.1:4100/",),
        )


def test_dashboard_host_returns_custom_authorization_responses() -> None:
    def deny(_request: dict[str, object]) -> DashboardResponse:
        return DashboardResponse(429, b"slow down", (("Content-Length", "9"),))

    status, headers, body = _request(_host(deny), "/workhorse/tasks")
    assert status == "429 Too Many Requests"
    assert headers["Content-Length"] == "9"
    assert body == b"slow down"


def test_dashboard_host_requires_same_origin_before_a_mutation() -> None:
    host = DashboardHost(
        cast(object, _Connection()),
        authorize=lambda _: DashboardPrincipal("trusted-actor"),
        _procedures={"purgeQueue": lambda _input, _actor: {"deletedCount": 1}},
        _skip_compatibility_check=True,
    )
    status, _, body = _request(
        host,
        "/workhorse/rpc/dashboard/purgeQueue",
        method="POST",
        origin="https://attacker.test",
        body={
            "json": {
                "queue": "default",
                "audit": {"actor": "fake", "reason": "x", "requestId": "r"},
            }
        },
    )
    assert status == "403 Forbidden"
    assert json.loads(body) == {"error": "A same-origin mutation request is required"}


@pytest.mark.parametrize(
    ("path", "method"),
    [
        ("/workhorse", "GET"),
        ("/workhorse/tasks", "GET"),
        ("/workhorse/assets/index.js", "GET"),
        ("/workhorse/rpc/dashboard/meta", "POST"),
    ],
)
@pytest.mark.parametrize(
    "origin",
    [
        "https://attacker.test",
        "null",
        "not a url",
        "",
        "https://[",
        "https://example.test/",
        "https://example.test/, https://attacker.test",
        "https://user@example.test",
    ],
)
def test_dashboard_host_refuses_a_cross_origin_read(path: str, method: str, origin: str) -> None:
    # A host CORS policy with credentials would let a foreign page read the response.
    body = {"json": None} if method == "POST" else None
    status, _, response = _request(_host(), path, method=method, body=body, origin=origin)
    assert status == "403 Forbidden"
    assert json.loads(response) == {"error": "A same-origin request is required"}


def test_dashboard_host_compares_the_origin_without_letter_case_or_default_port() -> None:
    for origin in ("https://example.test", "HTTPS://example.test"):
        status, _, _ = _request(
            _host(), "/workhorse/tasks", origin=origin, http_host="EXAMPLE.test:443"
        )
        assert status == "200 OK", origin


@pytest.mark.parametrize("origin", [None, "https://example.test"])
def test_dashboard_host_serves_a_read_without_origin_or_from_the_same_origin(
    origin: str | None,
) -> None:
    status, _, _ = _request(_host(), "/workhorse", origin=origin)
    assert status == "302 Found"
    status, _, body = _request(_host(), "/workhorse/tasks", origin=origin)
    assert status == "200 OK"
    assert b'"basePath":"/workhorse"' in body
    status, _, body = _request(
        _host(), "/workhorse/rpc/dashboard/meta", method="POST", body={"json": None}, origin=origin
    )
    assert status == "200 OK"
    assert json.loads(body)["json"]["environment"] == "test"


def test_dashboard_host_assigns_the_authenticated_actor() -> None:
    status, _, body = _request(
        _host(),
        "/workhorse/rpc/dashboard/meta",
        method="POST",
        body={"json": None},
    )
    assert status == "200 OK"
    assert json.loads(body) == {"json": {"environment": "test", "actor": "operator@example.test"}}


def test_dashboard_host_uses_the_audit_actor_only_without_a_principal() -> None:
    def actor(host: DashboardHost) -> object:
        _, _, body = _request(
            host, "/workhorse/rpc/dashboard/meta", method="POST", body={"json": None}
        )
        return json.loads(body)["json"]["actor"]

    assert actor(_host(audit_actor="service-account")) == "operator@example.test"
    assert actor(_host(lambda _: True, audit_actor="service-account")) == "service-account"
    assert actor(_host(lambda _: True)) == "dashboard"


@pytest.mark.parametrize(
    ("read_only", "message"),
    [
        (False, "This dashboard host does not provide the setSchedulePaused action"),
        (True, "This dashboard is read-only"),
    ],
)
def test_dashboard_host_forbids_an_unavailable_optional_mutation(
    read_only: bool, message: str
) -> None:
    status, _, body = _request(
        _host(read_only=read_only),
        "/workhorse/rpc/dashboard/setSchedulePaused",
        method="POST",
        origin="https://example.test",
        body={"json": None},
    )
    assert status == "403 Forbidden"
    assert json.loads(body) == {
        "json": {
            "code": "FORBIDDEN",
            "defined": False,
            "message": message,
            "status": 403,
        }
    }


def test_dashboard_host_escapes_script_delimiters_in_the_runtime_config() -> None:
    actor = "</script><script>alert(1)</script>&"
    status, _, body = _request(_host(lambda _: DashboardPrincipal(actor)), "/workhorse/tasks")
    assert status == "200 OK"
    assert b"</script><script>alert(1)" not in body
    assert (
        b'"auditActor":"\\u003c/script\\u003e\\u003cscript\\u003ealert(1)'
        b'\\u003c/script\\u003e\\u0026"' in body
    )
    start = body.index(b"window.workhorseDashboard = ") + len(b"window.workhorseDashboard = ")
    config, _ = json.JSONDecoder().raw_decode(body[start:].decode())
    assert config["auditActor"] == actor


def _raw_request(host: DashboardHost, environ: dict[str, object]) -> tuple[str, bytes]:
    captured: dict[str, str] = {}

    def start_response(status: str, _headers: list[tuple[str, str]]) -> None:
        captured["status"] = status

    base: dict[str, object] = {
        "REQUEST_METHOD": "POST",
        "PATH_INFO": "/workhorse/rpc/dashboard/meta",
        "wsgi.url_scheme": "https",
        "HTTP_HOST": "example.test",
    }
    chunks = cast(Iterable[bytes], host({**base, **environ}, start_response))
    return captured["status"], b"".join(chunks)


class _CountingStream(io.BytesIO):
    def __init__(self, payload: bytes) -> None:
        super().__init__(payload)
        self.requested: list[int] = []

    def read(self, size: int | None = -1) -> bytes:
        self.requested.append(-1 if size is None else size)
        return super().read(size)


_TOO_LARGE = {
    "json": {
        "code": "PAYLOAD_TOO_LARGE",
        "defined": False,
        "message": "Payload Too Large",
        "status": 413,
    }
}


def test_dashboard_host_refuses_an_oversized_declared_length_before_reading() -> None:
    for declared in (str((2 << 20) + 1), "12abc", "-1", "9" * 5_000):
        stream = _CountingStream(b'{"json":null}')
        status, body = _raw_request(_host(), {"CONTENT_LENGTH": declared, "wsgi.input": stream})
        assert status.startswith("413 ")  # The reason phrase changed in Python 3.14.
        assert json.loads(body) == _TOO_LARGE
        assert stream.requested == []


def test_dashboard_host_caps_an_undeclared_body() -> None:
    stream = _CountingStream(b" " * ((2 << 20) + 10))
    status, body = _raw_request(_host(), {"wsgi.input": stream, "wsgi.input_terminated": True})
    assert status.startswith("413 ")
    assert json.loads(body) == _TOO_LARGE
    assert stream.requested == [(2 << 20) + 1]

    stream = _CountingStream(b'{"json":null}')
    status, body = _raw_request(_host(), {"wsgi.input": stream, "wsgi.input_terminated": True})
    assert status == "200 OK"
    assert json.loads(body)["json"]["actor"] == "operator@example.test"


class _UnreachableConnection(_Connection):
    def cursor(self, **_options: object) -> object:
        raise ConnectionError("could not connect to db.internal:5432 as workhorse_admin")


def test_dashboard_host_hides_an_unexpected_compatibility_failure(
    caplog: pytest.LogCaptureFixture,
) -> None:
    host = DashboardHost(
        cast(object, _UnreachableConnection()),
        authorize=lambda _: DashboardPrincipal("operator@example.test"),
    )
    with caplog.at_level("ERROR", logger="workhorse.dashboard"):
        status, _, body = _request(host, "/workhorse/tasks")
    assert status == "503 Service Unavailable"
    assert json.loads(body) == {
        "error": (
            "Unable to verify Workhorse schema compatibility because the database query failed."
        )
    }
    assert b"db.internal" not in body
    assert any(
        "db.internal:5432" in (record.exc_text or "")
        for record in caplog.records
        if record.name == "workhorse.dashboard"
    )


def test_dashboard_host_reports_a_compatibility_refusal(monkeypatch: pytest.MonkeyPatch) -> None:
    def refuse(_executor: object) -> None:
        raise ProtocolCompatibilityError("schema-too-old")

    monkeypatch.setattr(dashboard, "_assert_sync_compatible", refuse)
    host = DashboardHost(
        cast(object, _Connection()),
        authorize=lambda _: DashboardPrincipal("operator@example.test"),
    )
    status, _, body = _request(host, "/workhorse/tasks")
    assert status == "503 Service Unavailable"
    assert json.loads(body) == {
        "error": "SQL protocol compatibility check refused mutation: schema-too-old"
    }


_AUDIT = {"actor": "browser", "reason": "test", "requestId": "r1"}
_INTERNAL_ERROR = {
    "json": {
        "defined": False,
        "code": "INTERNAL_SERVER_ERROR",
        "status": 500,
        "message": "Internal server error",
    }
}


@pytest.mark.parametrize("error_type", [ValueError, json.JSONDecodeError])
def test_an_application_value_error_gets_the_fixed_500_answer(
    error_type: type[ValueError], caplog: pytest.LogCaptureFixture
) -> None:
    marker = "application-marker db.internal:5432"

    def fail(_input: object, _actor: str) -> object:
        if error_type is json.JSONDecodeError:
            raise json.JSONDecodeError(marker, "{}", 0)
        raise error_type(marker)

    host = DashboardHost(
        cast(object, _Connection()),
        authorize=lambda _: True,
        enqueue_test=fail,
        _skip_compatibility_check=True,
    )
    with caplog.at_level("ERROR", logger="workhorse.dashboard"):
        status, _, body = _request(
            host,
            "/workhorse/rpc/dashboard/enqueueTest",
            method="POST",
            origin="https://example.test",
            body={"json": {"kind": "success", "audit": _AUDIT}},
        )
    assert status == "500 Internal Server Error"
    assert json.loads(body) == _INTERNAL_ERROR
    assert b"db.internal" not in body
    assert any(
        "db.internal:5432" in (record.exc_text or "")
        for record in caplog.records
        if record.name == "workhorse.dashboard"
    )


def test_the_host_hides_parser_errors_but_keeps_its_own_input_errors() -> None:
    host = _host()
    status, _, body = _request(
        host, "/workhorse/rpc/dashboard/meta", method="POST", raw_body=b'{"json":'
    )
    assert status == "400 Bad Request"
    error = json.loads(body)["json"]
    assert error["code"] == "BAD_REQUEST"
    assert error["message"].startswith("Malformed request.")

    status, _, body = _request(
        host, "/workhorse/rpc/dashboard/tasks", method="POST", body={"json": {"page": 0}}
    )
    assert status == "400 Bad Request"
    assert json.loads(body)["json"]["message"] == "Input validation failed"
    assert json.loads(body)["json"]["data"]["issues"][0]["path"] == ["page"]


@pytest.mark.parametrize("envelope", [b"[]", b"null", b"1"])
def test_a_tasks_envelope_that_is_not_an_object_gets_400(envelope: bytes) -> None:
    host = DashboardHost(
        cast(object, _Connection()), authorize=lambda _: True, _skip_compatibility_check=True
    )
    status, headers, body = _request(
        host, "/workhorse/rpc/dashboard/tasks", method="POST", raw_body=envelope
    )
    assert status == "400 Bad Request"
    assert headers["Content-Type"].startswith("application/json")
    assert json.loads(body) == {
        "json": {
            "defined": False,
            "code": "BAD_REQUEST",
            "status": 400,
            "message": "request envelope must be an object",
        }
    }


class _ValueErrorConnection(_Connection):
    def cursor(self, **_options: object) -> object:
        raise ValueError("driver-marker db.internal:5432")


def test_a_driver_value_error_in_a_built_in_procedure_gets_the_fixed_500_answer(
    caplog: pytest.LogCaptureFixture,
) -> None:
    host = DashboardHost(
        cast(object, _ValueErrorConnection()),
        authorize=lambda _: True,
        _skip_compatibility_check=True,
    )
    with caplog.at_level("ERROR", logger="workhorse.dashboard"):
        status, _, body = _request(
            host, "/workhorse/rpc/dashboard/queues", method="POST", body={"json": None}
        )
    assert status == "500 Internal Server Error"
    assert json.loads(body) == _INTERNAL_ERROR
    assert any(
        "db.internal:5432" in (record.exc_text or "")
        for record in caplog.records
        if record.name == "workhorse.dashboard"
    )


def test_a_workhorse_refusal_in_a_built_in_procedure_keeps_its_message(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def refuse(_input: object, _actor: str) -> object:
        admin._validate_tier("slow")
        return None

    host = DashboardHost(
        cast(object, _Connection()), authorize=lambda _: True, _skip_compatibility_check=True
    )
    monkeypatch.setitem(host._procedures, "queues", refuse)
    status, _, body = _request(
        host, "/workhorse/rpc/dashboard/queues", method="POST", body={"json": None}
    )
    assert status == "400 Bad Request"
    assert json.loads(body)["json"]["message"] == "tier must be 'fast' or 'full'"


class _DeletedCountCursor:
    """Answers each statement with one ``deleted_count`` row that holds text, not a number."""

    description = (("deleted_count",),)

    def __enter__(self) -> _DeletedCountCursor:
        return self

    def __exit__(self, *_exc: object) -> None:
        return None

    def execute(self, *_args: object, **_kwargs: object) -> None:
        return None

    def fetchall(self) -> list[tuple[object, ...]]:
        return [("stored-marker db.internal:5432",)]


class _DeletedCountConnection(_Connection):
    def cursor(self, **_options: object) -> object:
        return _DeletedCountCursor()


def test_a_runtime_conversion_error_in_a_built_in_procedure_gets_the_fixed_500_answer(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(admin, "_assert_sync_compatible", lambda _executor: None)
    host = DashboardHost(
        cast(object, _DeletedCountConnection()),
        authorize=lambda _: True,
        _skip_compatibility_check=True,
    )
    status, _, body = _request(
        host,
        "/workhorse/rpc/dashboard/purgeQueue",
        method="POST",
        origin="https://example.test",
        body={"json": {"queue": "mail", "audit": _AUDIT}},
    )
    assert status == "500 Internal Server Error", body
    assert json.loads(body) == _INTERNAL_ERROR
