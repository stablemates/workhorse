"""The Python dashboard host refuses what the reference router refuses, and fails closed."""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from typing import Any, cast

import pytest
from test_dashboard_host import _Connection, _request

from workhorse import dashboard, dashboard_v1
from workhorse.dashboard import DashboardHost, DashboardPrincipal
from workhorse.dashboard._backend import DashboardBackend

ORIGIN = "https://example.test"
AUDIT = {"actor": "ignored", "reason": "check", "requestId": "request-1"}


class Recorder:
    """Record the input of each procedure that the host calls."""

    def __init__(self, result: object = None) -> None:
        self.calls: list[tuple[str, object]] = []
        self.result = result

    def procedure(self, name: str) -> Any:
        def call(input: object, _actor: str) -> object:
            self.calls.append((name, input))
            return self.result

        return call


def _host(recorder: Recorder, *names: str, authorize: Any = None) -> DashboardHost:
    return DashboardHost(
        cast(object, _Connection()),
        authorize=authorize or (lambda _: DashboardPrincipal("operator@example.test")),
        environment="test",
        _procedures={name: recorder.procedure(name) for name in names},
        _skip_compatibility_check=True,
    )


def _rpc(host: DashboardHost, procedure: str, input: object, **options: Any) -> Any:
    status, headers, body = _request(
        host,
        f"/workhorse/rpc/dashboard/{procedure}",
        method="POST",
        origin=ORIGIN,
        **({"body": {"json": input}} if "raw_body" not in options else {}),
        **options,
    )
    return status, headers, json.loads(body)


def _issue(body: Any) -> Mapping[str, object]:
    (issue,) = body["json"]["data"]["issues"]
    return cast(Mapping[str, object], issue)


@pytest.mark.parametrize("answer", [None, 0, "", "yes", object()])
def test_an_authorization_that_is_not_a_grant_answers_401(answer: object) -> None:
    host = _host(Recorder(), "meta", authorize=lambda _: answer)
    status, _headers, body = _request(host, "/workhorse/tasks")
    assert status.startswith("401")
    assert json.loads(body) == {"error": "Unauthorized"}


def test_a_method_other_than_post_names_post_in_allow() -> None:
    status, headers, _body = _request(_host(Recorder(), "meta"), "/workhorse/rpc/dashboard/meta")
    assert status.startswith("405")
    assert headers["Allow"] == "POST"


def _signal_body(payload: str) -> bytes:
    return (
        '{"json": {"id": "00000000-0000-0000-0000-000000000000", "name": "go", '
        f'"payload": {payload}, "idempotencyKey": "k", "audit": {json.dumps(AUDIT)}}}}}'
    ).encode()


@pytest.mark.parametrize(
    "constant", ["NaN", "Infinity", "-Infinity", "1e999", '[1, {"a": -1e999}]']
)
def test_a_body_with_a_number_that_json_cannot_hold_answers_400(constant: str) -> None:
    # A signal payload is free JSON, so only the body check can refuse the number.
    recorder = Recorder({"status": "sent"})
    status, _headers, body = _rpc(
        _host(recorder, "signalTask"), "signalTask", None, raw_body=_signal_body(constant)
    )
    assert status.startswith("400"), body
    assert body["json"]["code"] == "BAD_REQUEST"
    assert recorder.calls == []


def test_a_result_that_json_cannot_hold_answers_500() -> None:
    host = _host(Recorder({"value": float("nan")}), "meta")
    status, _headers, body = _rpc(host, "meta", None)
    assert status.startswith("500")
    assert body["json"]["code"] == "INTERNAL_SERVER_ERROR"


@pytest.mark.parametrize("depth", [129, 100_000])
def test_a_body_nested_too_deeply_answers_400(depth: int) -> None:
    recorder = Recorder({"status": "sent"})
    raw = _signal_body("[" * depth + "]" * depth)
    status, _headers, body = _rpc(_host(recorder, "signalTask"), "signalTask", None, raw_body=raw)
    assert status.startswith("400"), body
    assert "nested deeper than 128" in body["json"]["message"]
    assert recorder.calls == []


def test_a_body_at_the_depth_limit_reaches_the_procedure() -> None:
    recorder = Recorder({"status": "sent"})
    # The envelope, the input, and the payload array make 128 levels with the arrays inside.
    raw = _signal_body("[" * 125 + "]" * 125)
    status, _headers, body = _rpc(_host(recorder, "signalTask"), "signalTask", None, raw_body=raw)
    assert status.startswith("200"), body


def test_a_nested_free_json_payload_is_validated_once(monkeypatch: pytest.MonkeyPatch) -> None:
    # A signal payload is free JSON. Each object of it keeps every key, and the host does not
    # validate each subtree again for each level of nesting.
    payload: object = {"leaf": list(range(200))}
    for level in range(100):
        payload = {"level": level, "child": payload}
    input = {
        "id": "00000000-0000-0000-0000-000000000000",
        "name": "go",
        "payload": payload,
        "idempotencyKey": "k",
        "audit": AUDIT,
    }
    calls = [0]
    validate = dashboard_v1._validate_schema

    def counted(*arguments: Any) -> None:
        calls[0] += 1
        validate(*arguments)

    monkeypatch.setattr(dashboard_v1, "_validate_schema", counted)
    # An older host imported the validator into its own module, so count that name too.
    monkeypatch.setattr(dashboard, "_validate_schema", counted, raising=False)
    dashboard_v1.validate_input("signalTask", input)
    validation_calls, calls[0] = calls[0], 0

    recorder = Recorder({"status": "sent"})
    status, _headers, _body = _rpc(_host(recorder, "signalTask"), "signalTask", input)
    assert status.startswith("200")
    ((_name, received),) = recorder.calls
    assert cast(Mapping[str, object], received)["payload"] == payload
    assert calls[0] == validation_calls


def test_an_events_range_needs_both_ends() -> None:
    recorder = Recorder({})
    status, _headers, body = _rpc(
        _host(recorder, "events"), "events", {"rangeStart": "2026-12-01T00:00:00Z"}
    )
    assert status.startswith("400")
    assert _issue(body) == {
        "code": "custom",
        "path": ["rangeEnd"],
        "message": "rangeStart and rangeEnd must be supplied together",
    }
    assert recorder.calls == []


@pytest.mark.parametrize(
    ("start", "end"),
    [
        ("2026-12-01T00:00:01Z", "2026-12-01T00:00:00Z"),
        ("2026-12-01T00:00:00.1234Z", "2026-12-01T00:00:00.1239Z"),
    ],
)
def test_an_events_range_must_end_after_it_starts(start: str, end: str) -> None:
    recorder = Recorder({})
    status, _headers, body = _rpc(
        _host(recorder, "events"), "events", {"rangeStart": start, "rangeEnd": end}
    )
    assert status.startswith("400")
    assert _issue(body)["message"] == "rangeEnd must be later than rangeStart"
    assert _issue(body)["path"] == ["rangeEnd"]


def test_an_ordered_events_range_reaches_the_procedure() -> None:
    recorder = Recorder({})
    range_ = {"rangeStart": "2026-12-01T00:00:00Z", "rangeEnd": "2026-12-01T00:00:00.001Z"}
    status, _headers, _body = _rpc(_host(recorder, "events"), "events", range_)
    assert status.startswith("200")
    assert recorder.calls == [("events", range_)]


@pytest.mark.parametrize(
    "procedure", ["overrideMaintenancePolicy", "overrideRetentionPolicy", "previewRetentionPolicy"]
)
def test_an_empty_policy_definition_answers_400(procedure: str) -> None:
    recorder = Recorder()
    input: dict[str, object] = {"definition": {}}
    if procedure != "previewRetentionPolicy":
        input["audit"] = AUDIT
    status, _headers, body = _rpc(_host(recorder, procedure), procedure, input)
    assert status.startswith("400")
    assert _issue(body) == {
        "code": "custom",
        "path": ["definition"],
        "message": "At least one setting is required",
    }
    assert recorder.calls == []


@pytest.mark.parametrize(
    ("interval", "accepted"), [(0, True), (1, False), (999, False), (1_000, True)]
)
def test_a_statistics_rollup_interval_is_0_or_at_least_1000(interval: int, accepted: bool) -> None:
    recorder = Recorder()
    input = {"definition": {"statisticsRollupIntervalMs": interval}, "audit": AUDIT}
    status, _headers, body = _rpc(
        _host(recorder, "overrideMaintenancePolicy"), "overrideMaintenancePolicy", input
    )
    if accepted:
        assert status.startswith("200"), body
        return
    assert status.startswith("400")
    assert _issue(body) == {
        "code": "custom",
        "path": ["definition", "statisticsRollupIntervalMs"],
        "message": "Use 0 to opt out or at least 1000",
    }


@pytest.mark.parametrize(
    ("procedure", "input", "path"),
    [
        ("setQueuePaused", {"queue": "   ", "paused": True, "audit": AUDIT}, ["queue"]),
        ("setWorkerPaused", {"workerId": " \t", "paused": True, "audit": AUDIT}, ["workerId"]),
        (
            "setQueuePaused",
            {"queue": "q", "paused": True, "audit": {**AUDIT, "reason": "  "}},
            ["audit", "reason"],
        ),
        ("tasks", {"tags": ["ok", "  "]}, ["tags", 1]),
        ("events", {"search": "   "}, ["search"]),
    ],
)
def test_a_string_of_only_spaces_answers_400(
    procedure: str, input: dict[str, object], path: list[str]
) -> None:
    recorder = Recorder({})
    status, _headers, body = _rpc(_host(recorder, procedure), procedure, input)
    assert status.startswith("400"), body
    assert _issue(body)["path"] == path
    assert _issue(body)["code"] == "too_small"
    assert recorder.calls == []


def test_the_host_trims_the_strings_that_the_router_trims() -> None:
    recorder = Recorder({})
    host = _host(recorder, "setQueuePaused", "tasks", "cancelTask")
    _rpc(
        host,
        "setQueuePaused",
        {"queue": " emails ", "paused": True, "audit": {**AUDIT, "reason": " r "}},
    )
    _rpc(host, "tasks", {"search": "   ", "queue": " q "})
    _rpc(
        host,
        "cancelTask",
        {"id": "00000000-0000-0000-0000-000000000000", "audit": {**AUDIT, "reason": "  "}},
    )
    (_, paused), (_, tasks), (_, cancelled) = recorder.calls
    assert cast(dict[str, Any], paused)["queue"] == "emails"
    assert cast(dict[str, Any], paused)["audit"]["reason"] == "r"
    assert cast(dict[str, Any], tasks)["search"] is None
    assert cast(dict[str, Any], tasks)["queue"] == "q"
    assert cast(dict[str, Any], cancelled)["audit"]["reason"] is None


class _Executor:
    """Answer every dashboard read with an empty result, and record each statement."""

    def __init__(self) -> None:
        self.connection = object()
        self.sent: list[tuple[str, Sequence[object]]] = []

    def rows(self, statement: Any, parameters: Sequence[object] = ()) -> list[Mapping[str, object]]:
        self.sent.append((statement.psycopg, parameters))
        if "queue_health_v1" in statement.psycopg:
            return [{"result": {"status": "healthy"}}]
        return [{"result": {}}]


@pytest.mark.parametrize(
    ("procedure", "function"),
    [
        ("queues", "dashboard_queues_v1"),
        ("settings", "dashboard_settings_v1"),
        ("system", "dashboard_system_v1"),
    ],
)
def test_a_read_that_uses_queue_health_gets_the_shared_document(
    procedure: str, function: str
) -> None:
    executor = _Executor()
    backend = DashboardBackend(
        executor,  # type: ignore[arg-type]
        environment="test",
        configured_workers=(),
        maintenance_loops={},
        read_only=False,
    )
    handler = backend.procedures()[procedure]
    handler({"window": "1h"} if procedure == "system" else None, "operator")
    handler({"window": "1h"} if procedure == "system" else None, "operator")

    reads = [parameters for sql, parameters in executor.sent if function in sql]
    assert len(reads) == 2
    for parameters in reads:
        assert json.loads(cast(str, parameters[0]))["health"] == {"status": "healthy"}
    # The two reads share one health document.
    assert sum("queue_health_v1" in sql for sql, _ in executor.sent) == 1


def test_the_host_trims_ecmascript_whitespace_only() -> None:
    # String.prototype.trim removes U+FEFF and keeps U+0085. str.strip does the opposite.
    recorder = Recorder({})
    host = _host(recorder, "setQueuePaused")
    _rpc(host, "setQueuePaused", {"queue": "﻿q　", "paused": True, "audit": AUDIT})
    _rpc(host, "setQueuePaused", {"queue": "\x85q\x85", "paused": True, "audit": AUDIT})
    (_, first), (_, second) = recorder.calls
    assert cast(dict[str, Any], first)["queue"] == "q"
    assert cast(dict[str, Any], second)["queue"] == "\x85q\x85"


def test_the_host_checks_string_bounds_after_the_trim() -> None:
    recorder = Recorder({})
    status, _headers, body = _rpc(_host(recorder, "tasks"), "tasks", {"queue": " " + "a" * 200})
    assert status.startswith("200"), body
    ((_name, received),) = recorder.calls
    assert cast(dict[str, Any], received)["queue"] == "a" * 200


def test_an_audit_actor_of_only_spaces_answers_400() -> None:
    recorder = Recorder({})
    input = {"queue": "q", "paused": True, "audit": {**AUDIT, "actor": "   "}}
    status, _headers, body = _rpc(_host(recorder, "setQueuePaused"), "setQueuePaused", input)
    assert status.startswith("400")
    assert _issue(body)["path"] == ["audit", "actor"]
    assert recorder.calls == []


@pytest.mark.parametrize(
    "extra",
    [{"name": " "}, {"audit": {"reason": " "}}, {"definition": {"timezone": " "}}],
)
def test_an_undeclared_field_is_dropped_without_a_check(extra: dict[str, object]) -> None:
    recorder = Recorder({})
    status, _headers, body = _rpc(_host(recorder, "tasks"), "tasks", {"queue": "q", **extra})
    assert status.startswith("200"), body
    ((_name, received),) = recorder.calls
    assert not set(extra) & set(cast(dict[str, Any], received))
