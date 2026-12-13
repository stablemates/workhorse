from __future__ import annotations

import json
from collections.abc import Mapping, Sequence

import pytest
from psycopg.rows import tuple_row

from workhorse import AsyncQueue, Dependencies, EnqueueOptions, EnqueueRequest
from workhorse._statements import MINIMUM_SCHEMA_VERSION, PROTOCOL_VERSION


class AsyncpgConnection:
    def __init__(self) -> None:
        self.calls: list[tuple[str, tuple[object, ...]]] = []

    async def fetch(self, sql: str, *parameters: object) -> Sequence[Mapping[str, object]]:
        self.calls.append((sql, parameters))
        if "schema_version" in sql:
            return [
                {"kind": "schema", "version": MINIMUM_SCHEMA_VERSION},
                {"kind": "protocol", "version": PROTOCOL_VERSION},
            ]
        if "cancel_v1" in sql:
            return [
                {
                    "status": "canceled",
                    "state": "canceled",
                    "current_attempt": 0,
                    "requested_at": None,
                    "requested_by": "api",
                    "reason": "request ended",
                    "finished_at": None,
                }
            ]
        if "send_signal_v2" in sql:
            return [
                {
                    "status": "delivered",
                    "payload": {"approved": True},
                    "delivered_at": None,
                    "delivered_by": "service",
                }
            ]
        if "complete_human_wait_v1" in sql:
            return [
                {
                    "status": "completed",
                    "result": {"approved": True},
                    "completed_at": None,
                    "completed_by": "reviewer",
                }
            ]
        return [{"ordinal": 1, "task_id": "asyncpg", "outcome": "accepted", "reason": None}]

    async def commit(self) -> None:
        raise AssertionError("the Workhorse client must not commit")

    async def rollback(self) -> None:
        raise AssertionError("the Workhorse client must not roll back")

    async def close(self) -> None:
        raise AssertionError("the Workhorse client must not close the connection")


class AsyncPsycopgCursor:
    def __init__(self, connection: AsyncPsycopgConnection) -> None:
        self.connection = connection
        self.sql = ""
        self.description = [("ordinal",), ("task_id",), ("outcome",), ("reason",)]

    async def __aenter__(self) -> AsyncPsycopgCursor:
        return self

    async def __aexit__(self, *_args: object) -> None:
        return None

    async def execute(self, sql: str, parameters: Sequence[object] = ()) -> None:
        self.sql = sql
        if "compatibility" in sql or "schema_version" in sql:
            self.description = [("kind",), ("version",)]
        self.connection.calls.append((sql, tuple(parameters)))

    async def fetchall(self) -> Sequence[Sequence[object]]:
        if "compatibility" in self.sql or "schema_version" in self.sql:
            return [("schema", MINIMUM_SCHEMA_VERSION), ("protocol", PROTOCOL_VERSION)]
        return [(1, "psycopg", "accepted", None)]


class AsyncPsycopgConnection:
    def __init__(self) -> None:
        self.calls: list[tuple[str, tuple[object, ...]]] = []

    def cursor(self, *, row_factory: object = None) -> AsyncPsycopgCursor:
        assert row_factory is tuple_row
        return AsyncPsycopgCursor(self)


@pytest.mark.asyncio
@pytest.mark.parametrize("task_ids", [["one", None], ["one"], ["one", "two", "three"]])
async def test_asyncpg_refuses_invalid_enqueue_results(task_ids: list[str | None]) -> None:
    class InvalidAnswer(AsyncpgConnection):
        async def fetch(self, sql: str, *parameters: object) -> Sequence[Mapping[str, object]]:
            if "enqueue_many_v1" not in sql:
                return await super().fetch(sql, *parameters)
            return [
                {"ordinal": ordinal, "task_id": task_id, "outcome": "accepted", "reason": None}
                for ordinal, task_id in enumerate(task_ids, start=1)
            ]

    queue = AsyncQueue.from_asyncpg(InvalidAnswer())
    with pytest.raises(RuntimeError, match="PostgreSQL returned an invalid enqueue result"):
        await queue.enqueue_many([EnqueueRequest("first", {}), EnqueueRequest("second", {})])


@pytest.mark.asyncio
async def test_asyncpg_refuses_an_unknown_inbox_status() -> None:
    class InvalidAnswer(AsyncpgConnection):
        async def fetch(self, sql: str, *parameters: object) -> Sequence[Mapping[str, object]]:
            if "send_inbox_signal_v1" in sql:
                return [{"status": "delivered"}]
            return await super().fetch(sql, *parameters)

    queue = AsyncQueue.from_asyncpg(InvalidAnswer())
    with pytest.raises(RuntimeError, match="unknown inbox signal status"):
        await queue.send_inbox_signal(
            "task",
            "review",
            None,
            idempotency_key="one",
            requested_by="api",
            expected_handler_version="v1",
        )


@pytest.mark.asyncio
async def test_asyncpg_uses_native_parameters_without_owning_the_transaction() -> None:
    connection = AsyncpgConnection()

    result = await AsyncQueue.from_asyncpg(connection).enqueue("email.send", {"id": 1})

    assert result == "asyncpg"
    assert "$1::jsonb" in connection.calls[1][0]
    assert len(connection.calls) == 2


@pytest.mark.asyncio
async def test_asyncpg_sends_the_versioned_enqueue_statement() -> None:
    connection = AsyncpgConnection()
    queue = AsyncQueue.from_asyncpg(connection)
    await queue.enqueue("ship", {}, EnqueueOptions(handler_version="v1"))
    statement, parameters = connection.calls[-1]
    assert "workhorse.enqueue_many_v2($1::jsonb)" in statement
    assert json.loads(str(parameters[0]))[0]["handlerVersion"] == "v1"


@pytest.mark.asyncio
async def test_async_psycopg_uses_native_parameters() -> None:
    connection = AsyncPsycopgConnection()

    result = await AsyncQueue.from_psycopg(connection).enqueue("email.send", {"id": 1})

    assert result == "psycopg"
    assert "%s::jsonb" in connection.calls[1][0]
    assert len(connection.calls) == 2


@pytest.mark.asyncio
async def test_asyncpg_schedule_sync_uses_numbered_parameters() -> None:
    connection = AsyncpgConnection()

    await AsyncQueue.from_asyncpg(connection).sync_schedules("billing", [])

    assert "$1::text, $2::jsonb, $3::boolean" in connection.calls[1][0]
    assert len(connection.calls) == 2


@pytest.mark.asyncio
async def test_asyncpg_requests_cancellation() -> None:
    connection = AsyncpgConnection()

    result = await AsyncQueue.from_asyncpg(connection).cancel(
        "00000000-0000-4000-8000-000000000001",
        requested_by="api",
        reason="request ended",
    )

    assert result.status == "canceled"
    assert result.requested_by == "api"
    assert connection.calls[1][1] == (
        "00000000-0000-4000-8000-000000000001",
        "api",
        "request ended",
    )


@pytest.mark.asyncio
async def test_asyncpg_delivers_external_wait_results() -> None:
    connection = AsyncpgConnection()
    queue = AsyncQueue.from_asyncpg(connection)

    signal = await queue.send_signal(
        "00000000-0000-4000-8000-000000000001",
        "approval",
        {"approved": True},
        idempotency_key="signal-key",
        requested_by="service",
    )
    decision = await queue.complete_human_wait(
        "00000000-0000-4000-8000-000000000001",
        "review",
        {"approved": True},
        idempotency_key="review-key",
        requested_by="reviewer",
    )

    assert signal.status == "delivered"
    assert decision.status == "completed"
    assert "$1::uuid" in connection.calls[1][0]
    # The queue keeps its compatibility answer, so the second call sends only its statement.
    assert "$1::uuid" in connection.calls[2][0]


@pytest.mark.asyncio
async def test_refuses_101_prerequisite_task_ids_before_any_statement() -> None:
    ids = [f"00000000-0000-4000-8000-{index:012d}" for index in range(101)]
    options = EnqueueOptions(dependencies=Dependencies(ids, "release", "cancel", "fail"))
    connection = AsyncpgConnection()

    with pytest.raises(ValueError, match="dependencies accepts at most 100 prerequisite task IDs"):
        await AsyncQueue.from_asyncpg(connection).enqueue("dependent", {}, options)
    assert connection.calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [{"amount": float("nan")}, {"totals": {1: "a", "1": "b"}}])
async def test_async_enqueue_refuses_a_payload_that_json_cannot_store_before_any_statement(
    payload: dict[object, object],
) -> None:
    # SM-1989: the check runs before the compatibility query, so no statement goes out.
    connection = AsyncpgConnection()

    with pytest.raises(ValueError, match=r"Payload of task type invoice\.send must"):
        await AsyncQueue(connection).enqueue("invoice.send", payload)  # type: ignore[arg-type]
    assert connection.calls == []
