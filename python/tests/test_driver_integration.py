from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from typing import cast

import asyncpg
import psycopg
import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url

from workhorse import (
    AsyncAdmin,
    AsyncQueue,
    Debounce,
    Dependencies,
    EnqueueIdempotencyConflictError,
    EnqueueOptions,
    EnqueueRequest,
    Idempotency,
    Queue,
    ScheduleDefinition,
    ScheduledTask,
    Throttle,
    assert_schema_compatible,
    assert_schema_compatible_asyncpg,
    assert_schema_compatible_psycopg,
)
from workhorse._statements import MAXIMUM_SCHEMA_VERSION

pytestmark = pytest.mark.integration


def task_count(database_url: str) -> int:
    with psycopg.connect(database_url, autocommit=True) as observer:
        row = observer.execute("SELECT count(*) FROM workhorse.task").fetchone()
        assert row is not None
        return int(row[0])


def sqlalchemy_business_and_task_counts(database_url: str) -> tuple[int, int]:
    with psycopg.connect(database_url, autocommit=True) as observer:
        row = observer.execute(
            "SELECT "
            "(SELECT count(*) FROM sqlalchemy_business_row), "
            "(SELECT count(*) FROM workhorse.task)"
        ).fetchone()
        assert row is not None
        return int(row[0]), int(row[1])


def test_psycopg_preserves_caller_owned_commit_and_rollback(database_url: str) -> None:
    with psycopg.connect(database_url) as connection:
        with connection.transaction():
            task_id = Queue(connection).enqueue("email.send", {"message": "committed"})
            assert task_count(database_url) == 0
        assert task_count(database_url) == 1

        with (
            pytest.raises(RuntimeError, match="application rollback"),
            connection.transaction(),
        ):
            Queue(connection).enqueue("email.send", {"message": "rolled back"})
            raise RuntimeError("application rollback")

    assert task_count(database_url) == 1
    assert task_id


def test_sqlalchemy_connection_connection_driver_connection_preserves_transaction(
    database_url: str,
) -> None:
    with psycopg.connect(database_url, autocommit=True) as setup:
        setup.execute("CREATE TABLE sqlalchemy_business_row (id text PRIMARY KEY)")

    url = make_url(database_url).set(drivername="postgresql+psycopg")
    engine = create_engine(url)
    try:
        with engine.begin() as sqlalchemy_connection:
            sqlalchemy_connection.execute(
                text("INSERT INTO sqlalchemy_business_row (id) VALUES (:id)"),
                {"id": "committed"},
            )
            psycopg_connection = sqlalchemy_connection.connection.driver_connection
            assert isinstance(psycopg_connection, psycopg.Connection)
            Queue(psycopg_connection).enqueue("email.send", {"message": "committed"})
            assert sqlalchemy_business_and_task_counts(database_url) == (0, 0)

        assert sqlalchemy_business_and_task_counts(database_url) == (1, 1)

        with (
            pytest.raises(RuntimeError, match="application rollback"),
            engine.begin() as connection,
        ):
            connection.execute(
                text("INSERT INTO sqlalchemy_business_row (id) VALUES (:id)"),
                {"id": "rolled-back"},
            )
            psycopg_connection = connection.connection.driver_connection
            assert isinstance(psycopg_connection, psycopg.Connection)
            Queue(psycopg_connection).enqueue("email.send", {"message": "rolled back"})
            raise RuntimeError("application rollback")

        assert sqlalchemy_business_and_task_counts(database_url) == (1, 1)
    finally:
        engine.dispose()


def test_psycopg_reads_the_database_health_document(database_url: str) -> None:
    with psycopg.connect(database_url) as connection:
        health = Queue(connection).health()

    assert health["schema_version"] == MAXIMUM_SCHEMA_VERSION
    assert health["status"] == {"level": "healthy", "reasons": []}
    assert health["budgets"]["promotionLagMs"] > 0  # type: ignore[index,operator]
    assert health["budgets"]["terminalCleanupBacklogMs"] == 21_600_000  # type: ignore[index]


@pytest.mark.asyncio
async def test_asyncpg_preserves_a_caller_owned_transaction(database_url: str) -> None:
    connection = await asyncpg.connect(database_url)
    try:
        transaction = connection.transaction()
        await transaction.start()
        await AsyncQueue.from_asyncpg(connection).enqueue("email.send", {"message": "async"})
        assert task_count(database_url) == 0
        await transaction.commit()
        assert task_count(database_url) == 1
    finally:
        await connection.close()


@pytest.mark.asyncio
async def test_asyncpg_reads_the_same_database_health_document(database_url: str) -> None:
    connection = await asyncpg.connect(database_url)
    try:
        health = await AsyncQueue.from_asyncpg(connection).health()
    finally:
        await connection.close()

    assert health["schema_version"] == MAXIMUM_SCHEMA_VERSION
    assert health["status"] == {"level": "healthy", "reasons": []}


@pytest.mark.asyncio
async def test_async_psycopg_executes_the_same_protocol(database_url: str) -> None:
    async with (
        await psycopg.AsyncConnection.connect(database_url) as connection,
        connection.transaction(),
    ):
        task_id = await AsyncQueue.from_psycopg(connection).enqueue(
            "email.send", {"message": "async psycopg"}
        )
    assert task_id
    assert task_count(database_url) == 1


def test_enqueue_modes_dependencies_batch_and_schedules(database_url: str) -> None:
    with psycopg.connect(database_url) as connection:
        queue = Queue(connection)
        prerequisite = queue.enqueue("prepare", {})
        delayed = queue.enqueue(
            "delayed",
            {},
            EnqueueOptions(run_at=datetime.now(UTC) + timedelta(minutes=5)),
        )
        prioritized = queue.enqueue("priority", {}, EnqueueOptions(priority=100))
        replay_one = queue.enqueue_with_result(
            "idempotent", {}, EnqueueOptions(idempotency=Idempotency("same"))
        )
        replay_two = queue.enqueue_with_result(
            "idempotent", {}, EnqueueOptions(idempotency=Idempotency("same"))
        )
        with (
            pytest.raises(EnqueueIdempotencyConflictError),
            connection.transaction(),
        ):
            queue.enqueue(
                "idempotent",
                {"different": True},
                EnqueueOptions(idempotency=Idempotency("same")),
            )
        debounced = queue.enqueue_with_result(
            "debounce",
            {},
            EnqueueOptions(debounce=Debounce("typing", 1_000, "reset")),
        )
        replaced = queue.enqueue_with_result(
            "debounce",
            {"revision": 2},
            EnqueueOptions(debounce=Debounce("typing", 1_000, "reset")),
        )
        throttled = queue.enqueue_with_result(
            "throttle", {}, EnqueueOptions(throttle=Throttle("rate", 1_000))
        )
        coalesced = queue.enqueue_with_result(
            "throttle", {}, EnqueueOptions(throttle=Throttle("rate", 1_000))
        )
        dependent = queue.enqueue(
            "dependent",
            {},
            EnqueueOptions(dependencies=Dependencies((prerequisite,), "release", "cancel", "fail")),
        )
        batch = queue.enqueue_many(
            [EnqueueRequest("batch.one", {}), EnqueueRequest("batch.two", {})]
        )
        queue.sync_schedules(
            "billing",
            [
                ScheduleDefinition(
                    "daily", "0 0 * * *", ScheduledTask("billing.daily", {"active": True})
                )
            ],
        )

    assert all((delayed, prioritized, dependent, *batch))
    assert (replay_one.outcome, replay_two.outcome) == ("accepted", "replayed")
    assert replay_one.task_id == replay_two.task_id
    assert (debounced.outcome, replaced.outcome) == ("accepted", "replaced")
    assert (throttled.outcome, coalesced.outcome) == ("accepted", "coalesced")
    with psycopg.connect(database_url, autocommit=True) as observer:
        schedule = observer.execute(
            "SELECT cron_expression FROM workhorse.schedule_definition "
            "WHERE namespace = 'billing' AND schedule_name = 'daily'"
        ).fetchone()
    assert schedule == ("0 0 * * *",)


def test_stores_no_execution_timeout_for_an_omitted_or_zero_value(database_url: str) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        queue = Queue(connection)
        timeouts = (None, 0, 1, 31_536_000_000)
        ids = [
            queue.enqueue("timeout", {}, EnqueueOptions(execution_timeout_ms=timeout))
            for timeout in timeouts
        ]
        stored = [
            connection.execute(
                "SELECT execution_timeout_ms FROM workhorse.task WHERE id = %s::uuid", (task_id,)
            ).fetchone()
            for task_id in ids
        ]
        for refused in (cast(int, 0.4), -1, 31_536_000_001):
            with pytest.raises(psycopg.errors.RaiseException, match="executionTimeoutMs must be"):
                queue.enqueue("timeout", {}, EnqueueOptions(execution_timeout_ms=refused))

    assert stored == [(None,), (None,), (1,), (31_536_000_000,)]


def test_stores_the_default_for_a_zero_max_attempts_and_a_zero_idempotency_ttl(
    database_url: str,
) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        queue = Queue(connection)
        attempts = queue.enqueue("attempts", {}, EnqueueOptions(max_attempts=0))
        keyed = queue.enqueue(
            "ttl", {}, EnqueueOptions(idempotency=Idempotency(key="zero-ttl", ttl_ms=0))
        )
        queue.sync_schedules(
            "attempts",
            [
                ScheduleDefinition(
                    "zero", "0 0 * * *", ScheduledTask("attempts", {}, max_attempts=0)
                )
            ],
        )
        stored = connection.execute(
            "SELECT max_attempts FROM workhorse.task WHERE id = %s::uuid", (attempts,)
        ).fetchone()
        scheduled = connection.execute(
            "SELECT max_attempts FROM workhorse.schedule_definition "
            "WHERE namespace = 'attempts' AND schedule_name = 'zero'"
        ).fetchone()
        retained = connection.execute(
            "SELECT request_fingerprint ->> 'ttlMs' "
            "FROM workhorse.enqueue_idempotency WHERE task_id = %s::uuid",
            (keyed,),
        ).fetchone()

    assert stored == (25,)
    assert scheduled == (25,)
    assert retained == ("86400000",)


def test_psycopg_asserts_schema_compatibility_at_startup(database_url: str) -> None:
    with psycopg.connect(database_url) as connection:
        assert_schema_compatible(connection)


@pytest.mark.asyncio
async def test_async_psycopg_asserts_schema_compatibility_at_startup(database_url: str) -> None:
    async with await psycopg.AsyncConnection.connect(database_url) as connection:
        await assert_schema_compatible_psycopg(connection)


@pytest.mark.asyncio
async def test_asyncpg_asserts_schema_compatibility_at_startup(database_url: str) -> None:
    connection = await asyncpg.connect(database_url)
    try:
        await assert_schema_compatible_asyncpg(connection)
    finally:
        await connection.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("codec", [False, True])
async def test_asyncpg_reads_json_values_with_and_without_a_jsonb_codec(
    database_url: str, codec: bool
) -> None:
    # A JSON string payload is the hard case. With a decoding codec, asyncpg already gives the
    # decoded str. A second decode fails for "hello" and changes "[1]" to a list.
    payloads: list[object] = ["hello", "[1]", {"nested": ["x"]}, 7]
    with psycopg.connect(database_url, autocommit=True) as connection:
        task_ids = [Queue(connection).enqueue("json.codec", payload) for payload in payloads]
    reader = await asyncpg.connect(database_url)
    try:
        if codec:
            await reader.set_type_codec(
                "jsonb", encoder=json.dumps, decoder=json.loads, schema="pg_catalog"
            )
        admin = AsyncAdmin.from_asyncpg(reader)
        read = []
        for task_id in task_ids:
            snapshot = await admin.get_task(task_id)
            assert snapshot is not None
            read.append(snapshot.payload)
    finally:
        await reader.close()

    assert read == payloads
