from __future__ import annotations

import json
import re
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any, cast
from unittest.mock import patch

import pytest
from protocol_fixtures import assert_fixture_execution, read_protocol_fixture
from psycopg.rows import tuple_row
from test_protocol_conformance import assert_value

from workhorse import (
    Debounce,
    Dependencies,
    EnqueueOptions,
    EnqueueRequest,
    Idempotency,
    ProtocolCompatibilityError,
    Queue,
    ScheduleDefinition,
    ScheduledTask,
    TaskContractValidationError,
    TaskContractVersion,
    TaskTypeContracts,
    Throttle,
)
from workhorse._protocol import serialize_child_request, serialize_request, serialize_schedules
from workhorse._statements import MINIMUM_SCHEMA_VERSION, PROTOCOL_VERSION


class Cursor:
    def __init__(self, rows: list[dict[str, Any]]) -> None:
        self.description = [(name,) for name in rows[0]] if rows else []
        self._rows = rows

    def __enter__(self) -> Cursor:
        return self

    def __exit__(self, *_args: object) -> None:
        return None

    def execute(self, sql: str, parameters: tuple[object, ...] = ()) -> None:
        self.connection_calls.append((sql, parameters))

    def fetchall(self) -> list[tuple[object, ...]]:
        return [tuple(row.values()) for row in self._rows]

    connection_calls: list[tuple[str, tuple[object, ...]]]


class Connection:
    def __init__(self, responses: list[list[dict[str, Any]]]) -> None:
        self.responses = responses
        self.calls: list[tuple[str, tuple[object, ...]]] = []

    def cursor(self, *, row_factory: Any = None) -> Cursor:
        assert row_factory is tuple_row
        cursor = Cursor(self.responses.pop(0))
        cursor.connection_calls = self.calls
        return cursor


def test_serializes_every_shared_request_fixture_and_returns_the_canonical_result() -> None:
    fixtures = read_protocol_fixture("requests.json")
    executed: set[str] = set()
    for fixture in fixtures:
        connection = Connection(
            [
                [
                    {"kind": "schema", "version": MINIMUM_SCHEMA_VERSION},
                    {"kind": "protocol", "version": PROTOCOL_VERSION},
                ],
                [
                    {
                        "ordinal": 1,
                        "task_id": "00000000-0000-4000-8000-000000000001",
                        "outcome": "accepted",
                        "reason": None,
                    }
                ],
            ]
        )
        application = fixture["application"]
        options = application["options"]
        idempotency = options.get("idempotency")
        result = Queue(connection).enqueue_with_result(
            application["type"],
            application["payload"],
            EnqueueOptions(
                queue=options.get("queue"),
                priority=options.get("priority", 0),
                concurrency_key=options.get("concurrencyKey"),
                handler_version=options.get("handlerVersion"),
                budget=options.get("budget"),
                budget_cost=options.get("budgetCost"),
                execution_timeout_ms=options.get("executionTimeoutMs"),
                max_attempts=options.get("maxAttempts", 25),
                retry_policy=options.get("retryPolicy"),
                tags=tuple(options.get("tags", [])),
                idempotency=(
                    Idempotency(
                        scope=idempotency["scope"],
                        key=idempotency["key"],
                        ttl_ms=idempotency["ttlMs"],
                    )
                    if idempotency is not None
                    else None
                ),
            ),
        )

        assert result.task_id == "00000000-0000-4000-8000-000000000001"
        assert result.outcome == "accepted"
        serialized = json.loads(connection.calls[1][1][0])
        assert_value([fixture["postgres"]], serialized, {}, fixture["id"])
        assert connection.calls[0][0].startswith("SELECT 'protocol' AS kind, version")
        function = "enqueue_many_v2" if "handlerVersion" in options else "enqueue_many_v1"
        assert f"workhorse.{function}" in connection.calls[1][0]
        executed.add(fixture["id"])
    assert_fixture_execution("requests", fixtures, executed)


def test_a_mixed_batch_uses_the_versioned_enqueue_statement() -> None:
    connection = Connection(
        [
            [
                {"kind": "schema", "version": MINIMUM_SCHEMA_VERSION},
                {"kind": "protocol", "version": PROTOCOL_VERSION},
            ],
            [
                {"ordinal": ordinal, "task_id": str(ordinal), "outcome": "accepted", "reason": None}
                for ordinal in (1, 2)
            ],
        ]
    )
    version = "é" * 128
    requests = [
        EnqueueRequest("ship", {}),
        EnqueueRequest(
            "ship", {}, EnqueueOptions(handler_version=version, budget="shipments", budget_cost=2)
        ),
    ]
    assert Queue(connection).enqueue_many(requests) == ["1", "2"]
    statement, parameters = connection.calls[-1]
    assert "workhorse.enqueue_many_v2" in statement
    plain, pinned = json.loads(parameters[0])
    assert "handlerVersion" not in plain
    assert pinned["handlerVersion"] == version
    assert pinned["budgetCost"] == 2


@pytest.mark.parametrize("version", ["", "é" * 128 + "x", "v\0a", "\ud800", False, 3])
def test_invalid_handler_version_sends_no_statement(version: Any) -> None:
    connection = Connection([])
    with pytest.raises(ValueError, match="handler version"):
        Queue(connection).enqueue("ship", {}, EnqueueOptions(handler_version=version))
    assert not connection.calls


def test_unsupported_paths_refuse_handler_versions_before_any_statement() -> None:
    connection = Connection([])
    queue = Queue(connection)
    options = EnqueueOptions(handler_version="v1")
    request = EnqueueRequest("ship", {}, options)
    with pytest.raises(ValueError, match="handler version"):
        serialize_child_request(cast(Any, None), "ship", {}, options)
    with pytest.raises(ValueError, match="handler version"):
        queue.create_task_group(on_finish=request)
    with pytest.raises(ValueError, match="handler version"):
        queue.add_to_task_group("group", [request])
    with pytest.raises(ValueError, match="handler version"):
        queue.enqueue(
            "ship", {}, EnqueueOptions(handler_version="v1", debounce=Debounce("d", 100, "reset"))
        )
    with pytest.raises(ValueError, match="handler version"):
        queue.enqueue("ship", {}, EnqueueOptions(handler_version="v1", throttle=Throttle("t", 100)))

    class PinnedTask(ScheduledTask):
        handler_version = "v1"

    with pytest.raises(ValueError, match="handler version"):
        queue.sync_schedules(
            "test", [ScheduleDefinition("daily", "0 0 * * *", PinnedTask("ship", {}))]
        )
    assert not connection.calls


@pytest.mark.parametrize(
    ("execution_timeout_ms", "expected"),
    [(None, None), (0, None), (1, 1), (31_536_000_000, 31_536_000_000)],
)
def test_sends_no_execution_timeout_for_an_omitted_or_zero_value(
    execution_timeout_ms: int | None, expected: int | None
) -> None:
    options = EnqueueOptions(execution_timeout_ms=execution_timeout_ms)
    parent = cast(Any, SimpleNamespace(queue="parents", trace_context=None))

    root = serialize_request(EnqueueRequest("timeout", {}, options), "default")
    child = serialize_child_request(parent, "timeout.child", {}, options)

    assert root["executionTimeoutMs"] == expected
    assert child["executionTimeoutMs"] == expected


@pytest.mark.parametrize("cost", [None, 1, 2, 1_000_000])
def test_sends_only_a_nondefault_budget_cost(cost: int | None) -> None:
    options = EnqueueOptions(budget="vendor", budget_cost=cost)
    parent = cast(Any, SimpleNamespace(queue="parents", trace_context=None))

    root = serialize_request(EnqueueRequest("call", {}, options), "default")
    child = serialize_child_request(parent, "call.child", {}, options)

    for request in (root, child):
        assert request["budget"] == "vendor"
        if cost is None or cost == 1:
            assert "budgetCost" not in request
        else:
            assert request["budgetCost"] == cost


@pytest.mark.parametrize(
    ("budget", "cost"),
    [
        (None, 0),
        (None, 1),
        ("", 2),
        ("vendor", 0),
        ("vendor", -1),
        ("vendor", 1_000_001),
        ("vendor", True),
        ("vendor", 1.0),
        ("vendor", 1.5),
        ("vendor", "2"),
    ],
)
def test_refuses_an_invalid_budget_cost_before_enqueue(budget: str | None, cost: Any) -> None:
    options = EnqueueOptions(budget=budget, budget_cost=cost)
    parent = cast(Any, SimpleNamespace(queue="parents", trace_context=None))
    connection = Connection([])
    message = "budget_cost must be" if budget else "budget_cost requires a named budget"

    with pytest.raises(ValueError, match=message):
        Queue(connection).enqueue_many(
            [EnqueueRequest("ok", {}), EnqueueRequest("call", {}, options)]
        )
    with pytest.raises(ValueError, match=message):
        serialize_child_request(parent, "call.child", {}, options)
    assert connection.calls == []


@pytest.mark.parametrize(("max_attempts", "expected"), [(0, 25), (1, 1), (25, 25), (100, 100)])
def test_reads_a_zero_max_attempts_as_the_default(max_attempts: int, expected: int) -> None:
    options = EnqueueOptions(max_attempts=max_attempts)
    parent = cast(Any, SimpleNamespace(queue="parents", trace_context=None))
    schedule = ScheduleDefinition(
        name="attempts",
        schedule="0 0 * * *",
        task=ScheduledTask(type="attempts", payload={}, max_attempts=max_attempts),
    )

    root = serialize_request(EnqueueRequest("attempts", {}, options), "default")
    child = serialize_child_request(parent, "attempts.child", {}, options)
    [scheduled] = serialize_schedules([schedule], "default")

    assert root["maxAttempts"] == expected
    assert child["maxAttempts"] == expected
    assert scheduled["maxAttempts"] == expected


def test_cancel_with_parent_is_only_valid_for_a_child() -> None:
    connection = Connection([])
    with pytest.raises(ValueError, match="cancel_with_parent"):
        Queue(connection).enqueue("parent", {}, EnqueueOptions(cancel_with_parent=True))
    assert connection.calls == []


@pytest.mark.parametrize("value", [None, 0, 1, "false", "true"])
def test_cancel_with_parent_requires_a_boolean(value: object) -> None:
    options = EnqueueOptions(cancel_with_parent=cast(bool, value))
    parent = cast(Any, SimpleNamespace(queue="parents", trace_context=None))
    with pytest.raises(TypeError, match="cancel_with_parent must be a boolean"):
        serialize_child_request(parent, "child", {}, options)
    with pytest.raises(TypeError, match="cancel_with_parent must be a boolean"):
        serialize_request(EnqueueRequest("parent", {}, options), "default")


@pytest.mark.parametrize("max_attempts", [-1, 101])
def test_refuses_a_max_attempts_outside_the_range_before_the_enqueue(max_attempts: int) -> None:
    message = "max_attempts must be between 1 and 100, or 0 for the default"
    options = EnqueueOptions(max_attempts=max_attempts)
    parent = cast(Any, SimpleNamespace(queue="parents", trace_context=None))
    schedule = ScheduleDefinition(
        name="attempts",
        schedule="0 0 * * *",
        task=ScheduledTask(type="attempts", payload={}, max_attempts=max_attempts),
    )
    connection = Connection([])

    with pytest.raises(ValueError, match=message):
        Queue(connection).enqueue("attempts", {}, options)
    with pytest.raises(ValueError, match=message):
        serialize_child_request(parent, "attempts.child", {}, options)
    with pytest.raises(ValueError, match=message):
        serialize_schedules([schedule], "default")
    assert connection.calls == []


@pytest.mark.parametrize(
    ("payload", "detail"),
    [
        ({"amount": float("nan")}, "must contain only finite numbers, but $.amount is nan"),
        ({"lines": [1, float("inf")]}, "must contain only finite numbers, but $.lines[1] is inf"),
        (
            {"totals": {1: "a", "1": "b"}},
            "must have only str keys, but $.totals has the key 1 of type int",
        ),
        ({None: 2}, "must have only str keys, but $ has the key None of type NoneType"),
    ],
)
def test_refuses_a_payload_that_json_cannot_store_before_the_enqueue(
    payload: Any, detail: str
) -> None:
    # SM-1989: json.dumps turned the key 1 into "1", so jsonb kept one of the two keys. It wrote NaN
    # as a bare token, which PostgreSQL refused after the statement was sent.
    # A fresh client sends its compatibility query first, so no response means no statement.
    connection = Connection([])

    with pytest.raises(ValueError, match=re.escape(f"Payload of task type invoice.send {detail}")):
        Queue(connection).enqueue("invoice.send", payload)
    assert connection.calls == []


@pytest.mark.parametrize(("ttl_ms", "expected"), [(0, 86_400_000), (1, 1), (60_000, 60_000)])
def test_reads_a_zero_idempotency_ttl_as_the_default(ttl_ms: int, expected: int) -> None:
    options = EnqueueOptions(idempotency=Idempotency(key="ttl", ttl_ms=ttl_ms))

    root = serialize_request(EnqueueRequest("ttl", {}, options), "default")

    assert root["idempotency"] == {"key": "ttl", "scope": "default", "ttlMs": expected}


def test_accepts_100_prerequisite_task_ids() -> None:
    ids = [f"00000000-0000-4000-8000-{index:012d}" for index in range(100)]
    options = EnqueueOptions(dependencies=Dependencies(ids, "release", "cancel", "fail"))

    root = serialize_request(EnqueueRequest("dependent", {}, options), "default")

    assert cast(dict[str, Any], root["dependencies"])["prerequisiteTaskIds"] == ids


def test_refuses_101_prerequisite_task_ids_before_the_enqueue() -> None:
    ids = [f"00000000-0000-4000-8000-{index:012d}" for index in range(101)]
    options = EnqueueOptions(dependencies=Dependencies(ids, "release", "cancel", "fail"))
    message = "dependencies accepts at most 100 prerequisite task IDs"
    connection = Connection([])
    queue = Queue(connection)

    with pytest.raises(ValueError, match=message):
        queue.enqueue("dependent", {}, options)
    with pytest.raises(ValueError, match=message):
        queue.enqueue_many([EnqueueRequest("valid", {}), EnqueueRequest("dependent", {}, options)])
    assert connection.calls == []


def test_refuses_an_incompatible_schema_before_enqueueing() -> None:
    connection = Connection([[{"kind": "schema", "version": 0}]])

    with pytest.raises(ProtocolCompatibilityError) as raised:
        Queue(connection).enqueue("email.send", {"message": "hello"})

    assert raised.value.code == "schema-too-old"
    assert len(connection.calls) == 1


def test_empty_batch_does_not_open_a_transaction_or_query_postgres() -> None:
    connection = Connection([])

    assert Queue(connection).enqueue_many([]) == []
    assert connection.calls == []


def test_cancel_returns_postgres_cancellation_metadata() -> None:
    requested_at = datetime(2026, 8, 23, 2, 0, tzinfo=UTC)
    connection = Connection(
        [
            [
                {"kind": "schema", "version": MINIMUM_SCHEMA_VERSION},
                {"kind": "protocol", "version": PROTOCOL_VERSION},
            ],
            [
                {
                    "status": "cancel_requested",
                    "state": "active",
                    "current_attempt": 2,
                    "requested_at": requested_at,
                    "requested_by": "api",
                    "reason": "request ended",
                    "finished_at": None,
                }
            ],
        ]
    )

    result = Queue(connection).cancel(
        "00000000-0000-4000-8000-000000000001",
        requested_by="api",
        reason="request ended",
    )

    assert result.status == "cancel_requested"
    assert result.state == "active"
    assert result.current_attempt == 2
    assert result.requested_at == requested_at
    assert result.requested_by == "api"
    assert result.reason == "request ended"
    assert result.finished_at is None
    assert connection.calls[1][1] == (
        "00000000-0000-4000-8000-000000000001",
        "api",
        "request ended",
    )


@pytest.mark.parametrize(
    "changes",
    [
        [{"task_id": None}],
        [],
        [{}, {"ordinal": 3}],
        [{"ordinal": 1}],
        [{"ordinal": 3}],
        [{"ordinal": None}],
        [{"outcome": "unknown"}],
        [{"reason": "not_pending"}],
    ],
)
def test_batch_refuses_invalid_results_before_logging_or_counting(
    changes: list[dict[str, object]],
) -> None:
    first = {"ordinal": 1, "task_id": "one", "outcome": "accepted", "reason": None}
    second = {**first, "ordinal": 2, "task_id": "two"}
    connection = Connection(
        [
            [
                {"kind": "schema", "version": MINIMUM_SCHEMA_VERSION},
                {"kind": "protocol", "version": PROTOCOL_VERSION},
            ],
            [first, *({**second, **change} for change in changes)],
        ]
    )
    with (
        patch("workhorse.client._log_enabled", return_value=True),
        patch("workhorse.client._emit_log") as emit,
        patch("workhorse.client._record_enqueue") as count,
        pytest.raises(RuntimeError, match="PostgreSQL returned an invalid enqueue result"),
    ):
        Queue(connection).enqueue_many([EnqueueRequest("first", {}), EnqueueRequest("second", {})])
    emit.assert_not_called()
    count.assert_not_called()


def test_batch_returns_results_in_request_order() -> None:
    connection = Connection(
        [
            [
                {"kind": "schema", "version": MINIMUM_SCHEMA_VERSION},
                {"kind": "protocol", "version": PROTOCOL_VERSION},
            ],
            [
                {"ordinal": 2, "task_id": "two", "outcome": "replayed", "reason": None},
                {"ordinal": 1, "task_id": "one", "outcome": "accepted", "reason": None},
            ],
        ]
    )

    results = Queue(connection).enqueue_many_with_results(
        [
            EnqueueRequest("email.send", {"message": "one"}),
            EnqueueRequest("email.send", {"message": "two"}),
        ]
    )

    assert [(result.task_id, result.outcome) for result in results] == [
        ("one", "accepted"),
        ("two", "replayed"),
    ]


def test_contracted_batches_look_each_task_type_up_once() -> None:
    compatibility = [
        {"kind": "schema", "version": MINIMUM_SCHEMA_VERSION},
        {"kind": "protocol", "version": PROTOCOL_VERSION},
    ]
    definition = {
        "version": "v1",
        "schema": {"payload": {"type": "object", "required": ["name"]}, "result": True},
        "payload_max_bytes": 2048,
        "result_max_bytes": 4096,
        "payload_redact_keys": ["secret"],
        "result_redact_keys": [],
    }
    connection = Connection(
        [
            compatibility,
            [{"synced": True}],
            # The queue keeps the compatibility answer, so the enqueue does not ask again.
            [definition],
            [],
            [
                {"ordinal": 1, "task_id": "first", "outcome": "accepted", "reason": None},
                {"ordinal": 2, "task_id": "second", "outcome": "accepted", "reason": None},
                {"ordinal": 3, "task_id": "third", "outcome": "accepted", "reason": None},
            ],
            [definition],
        ]
    )
    queue = Queue(connection, default_queue="go-contract")
    queue.sync_contracts({"email.send": TaskTypeContracts("v1", {"v1": TaskContractVersion()})})

    results = queue.enqueue_many_with_results(
        [
            EnqueueRequest("email.send", {"name": "one"}),
            EnqueueRequest("email.send", {"name": "two"}),
            EnqueueRequest("audit.log", {}),
        ]
    )
    assert [result.task_id for result in results] == ["first", "second", "third"]
    lookups = [sql for sql, _ in connection.calls if "get_contract_definition_v1" in sql]
    assert len(lookups) == 2
    assert len(connection.calls) == 5
    serialized = json.loads(str(connection.calls[4][1][0]))
    assert serialized[0]["contractVersion"] == "v1"
    assert serialized[1]["contractVersion"] == "v1"
    assert serialized[0]["payloadMaxBytes"] == 2048
    assert serialized[0]["sensitivePayloadKeys"] == ["secret"]
    assert serialized[2]["contractVersion"] is None
    assert serialized[2]["payloadMaxBytes"] == 1048576

    before = len(connection.calls)
    with pytest.raises(TaskContractValidationError) as rejected:
        queue.enqueue_many_with_results([EnqueueRequest("email.send", {"missing": "name"})])
    assert rejected.value.kind == "payload"
    # The cached definition may be stale, so the rejection rereads it once and sends no enqueue.
    reread = connection.calls[before:]
    assert len(reread) == 1
    assert "get_contract_definition_v1" in reread[0][0]
