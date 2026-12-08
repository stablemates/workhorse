from __future__ import annotations

from uuid import uuid4

import asyncpg
import psycopg
import pytest

from workhorse import Admin, AdminAudit, AsyncAdmin, EnqueueOptions, Queue

pytestmark = pytest.mark.integration


_EXPONENTIAL_SHAPE = (
    "exponential retryPolicy requires exactly type, initialDelayMs, multiplier, and maxDelayMs"
)


def _audit() -> AdminAudit:
    return AdminAudit(
        actor="python-retry-policy-test", reason="set a queue default", request_id=str(uuid4())
    )


def _stored_policy(connection: psycopg.Connection[tuple[object, ...]], task_id: str) -> object:
    row = connection.execute(
        "SELECT retry_policy FROM workhorse.task WHERE id = %s::uuid", (task_id,)
    ).fetchone()
    assert row is not None
    return row[0]


def test_queue_default_retry_policy_is_copied_into_a_task_without_a_policy(
    database_url: str,
) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        queue = Queue(connection)
        admin = Admin(connection)
        assert admin.get_queue_retry_policy("py-billing") is None
        exponential = {
            "type": "exponential",
            "initialDelayMs": 20_000,
            "multiplier": 2,
            "maxDelayMs": 600_000,
        }
        assert admin.set_queue_retry_policy("py-billing", exponential, _audit()) == exponential
        assert admin.get_queue_retry_policy("py-billing") == exponential

        defaulted = queue.enqueue("invoice", {}, EnqueueOptions(queue="py-billing"))
        fixed = {"type": "fixed", "delayMs": 2_000}
        explicit = queue.enqueue(
            "invoice", {}, EnqueueOptions(queue="py-billing", retry_policy=fixed)
        )
        assert _stored_policy(connection, defaulted) == exponential
        assert _stored_policy(connection, explicit) == fixed

        assert admin.set_queue_retry_policy("py-billing", None, _audit()) is None
        assert admin.get_queue_retry_policy("py-billing") is None
        assert _stored_policy(connection, defaulted) == exponential
        later = queue.enqueue("invoice", {}, EnqueueOptions(queue="py-billing"))
        assert _stored_policy(connection, later) is None
        with pytest.raises(ValueError, match="queue must be a non-empty string"):
            admin.get_queue_retry_policy("")
        with pytest.raises(ValueError, match="queue must be a non-empty string"):
            admin.set_queue_retry_policy("", None, _audit())

        with pytest.raises(Exception, match="fixed retryPolicy requires exactly type and delayMs"):
            admin.set_queue_retry_policy(
                "py-billing", {"type": "fixed", "delayMs": 1, "multiplier": 2}, _audit()
            )
        # Exponential jitter waits for 2.0.0 (ADR 0130), so PostgreSQL rejects the key.
        with_jitter = {**exponential, "jitter": True}
        with pytest.raises(Exception, match=_EXPONENTIAL_SHAPE):
            admin.set_queue_retry_policy("py-billing", with_jitter, _audit())
        with pytest.raises(Exception, match=_EXPONENTIAL_SHAPE):
            queue.enqueue(
                "invoice", {}, EnqueueOptions(queue="py-billing", retry_policy=with_jitter)
            )


async def _assert_async_default(admin: AsyncAdmin, queue_name: str) -> None:
    policy = {"type": "fixed", "delayMs": 2_000}
    assert await admin.set_queue_retry_policy(queue_name, policy, _audit()) == policy
    assert await admin.get_queue_retry_policy(queue_name) == policy
    assert await admin.set_queue_retry_policy(queue_name, None, _audit()) is None
    assert await admin.get_queue_retry_policy(queue_name) is None
    with pytest.raises(ValueError, match="queue must be a non-empty string"):
        await admin.get_queue_retry_policy("")


@pytest.mark.asyncio
async def test_async_admin_sets_and_reads_a_queue_default_over_asyncpg(database_url: str) -> None:
    connection = await asyncpg.connect(database_url)
    try:
        await _assert_async_default(AsyncAdmin.from_asyncpg(connection), "py-asyncpg")
    finally:
        await connection.close()


@pytest.mark.asyncio
async def test_async_admin_sets_and_reads_a_queue_default_over_psycopg(database_url: str) -> None:
    connection = await psycopg.AsyncConnection.connect(database_url, autocommit=True)
    async with connection:
        await _assert_async_default(AsyncAdmin.from_psycopg(connection), "py-psycopg")
