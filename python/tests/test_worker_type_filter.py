"""A worker names the task types of its handlers in each claim (SM-2085).

A claim thus takes no task of another type. A higher-priority task without a handler does not
hide the lower-priority tasks that the worker can run, and the worker does not release it.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any
from uuid import uuid4

import psycopg
import pytest
from psycopg_pool import AsyncConnectionPool, ConnectionPool

from workhorse import (
    Admin,
    AdminAudit,
    AsyncHandlerContext,
    AsyncWorker,
    BatchHandlerItem,
    BatchHandlerOutcome,
    EnqueueOptions,
    HandlerContext,
    Queue,
    Worker,
    _drivers,
)
from workhorse._statements import STATEMENTS, DriverStatement

HANDLED = "order.ship"
UNHANDLED = "order.ship-v2"


def _queue(database_url: str, tier: str) -> str:
    queue_name = f"type-filter-{tier}-{uuid4().hex[:12]}"
    if tier == "fast":
        audit = AdminAudit(actor="type-filter-test", reason="SM-2085", request_id=queue_name)
        with psycopg.connect(database_url, autocommit=True) as connection:
            assert Admin(connection).set_queue_tier(queue_name, "fast", audit) == "fast"
    return queue_name


def _enqueue(database_url: str, queue_name: str, task_type: str, priority: int) -> str:
    with psycopg.connect(database_url, autocommit=True) as connection:
        return Queue(connection).enqueue(
            task_type, {}, EnqueueOptions(queue=queue_name, priority=priority)
        )


def _state(database_url: str, task_id: str) -> tuple[str, int]:
    with psycopg.connect(database_url, autocommit=True) as connection:
        snapshot = Admin(connection).get_task(task_id)
    assert snapshot is not None
    return snapshot.state, snapshot.current_attempt


def _claims(database_url: str, task_id: str) -> int:
    """Count the claims and releases of a task on either tier."""
    with psycopg.connect(database_url, autocommit=True) as connection:
        row = connection.execute(
            "SELECT (SELECT count(*) FROM workhorse.task_event WHERE task_id = %s "
            "         AND event_type IN ('claimed', 'released'))"
            "     + (SELECT count(*) FROM workhorse.fast_task_runtime WHERE task_id = %s "
            "         AND fence_token <> 0)",
            (task_id, task_id),
        ).fetchone()
    assert row is not None
    return int(row[0])


def _assert_untouched(database_url: str, task_id: str) -> None:
    assert _state(database_url, task_id) == ("ready", 1)
    assert _claims(database_url, task_id) == 0


@pytest.mark.parametrize("tier", ["full", "fast"])
def test_type_filter_worker_reaches_a_task_behind_a_higher_priority_task_without_a_handler(
    database_url: str, worker_pool: ConnectionPool, tier: str
) -> None:
    queue_name = _queue(database_url, tier)
    unhandled = _enqueue(database_url, queue_name, UNHANDLED, priority=5)
    handled = _enqueue(database_url, queue_name, HANDLED, priority=0)
    ran: list[str] = []

    def ship(_payload: object, context: HandlerContext) -> None:
        ran.append(context.task.id)

    worker = Worker(
        worker_pool, queue=queue_name, worker_name=f"python-type-filter-{tier}", concurrency=1
    ).handle(HANDLED, ship)

    assert worker.run_once() is True
    assert ran == [handled]
    assert _state(database_url, handled)[0] == "succeeded"
    # No claim took the task without a handler, so the worker did not release it either.
    assert worker.run_once() is False
    _assert_untouched(database_url, unhandled)


def test_type_filter_batch_handler_type_takes_part_in_the_claim(
    database_url: str, worker_pool: ConnectionPool
) -> None:
    queue_name = _queue(database_url, "full")
    unhandled = _enqueue(database_url, queue_name, UNHANDLED, priority=5)
    handled = _enqueue(database_url, queue_name, HANDLED, priority=0)
    batches: list[list[str]] = []

    def ship(items: Sequence[BatchHandlerItem]) -> list[BatchHandlerOutcome]:
        batches.append([item.context.task.id for item in items])
        return [{"status": "succeeded", "result": None} for _ in items]

    worker = Worker(
        worker_pool, queue=queue_name, worker_name="python-type-filter-batch", concurrency=2
    ).handle_batch(HANDLED, ship, max_size=2, linger_ms=0)

    assert worker.run_once() is True
    assert batches == [[handled]]
    _assert_untouched(database_url, unhandled)


def test_type_filter_handler_registered_later_joins_the_next_claim(
    database_url: str, worker_pool: ConnectionPool
) -> None:
    queue_name = _queue(database_url, "full")
    later = _enqueue(database_url, queue_name, UNHANDLED, priority=5)
    worker = Worker(
        worker_pool, queue=queue_name, worker_name="python-type-filter-later", concurrency=1
    ).handle(HANDLED, lambda _payload, _context: None)

    assert worker.run_once() is False
    _assert_untouched(database_url, later)

    worker.handle(UNHANDLED, lambda _payload, _context: None)
    assert worker.run_once() is True
    assert _state(database_url, later) == ("succeeded", 1)


@pytest.mark.parametrize("tier", ["full", "fast"])
def test_type_filter_claims_send_the_handler_types_as_a_text_array(
    database_url: str, worker_pool: ConnectionPool, monkeypatch: pytest.MonkeyPatch, tier: str
) -> None:
    """Every claim statement of the worker carries the handler types as its last parameter."""
    queue_name = _queue(database_url, tier)
    _enqueue(database_url, queue_name, HANDLED, priority=0)
    _enqueue(database_url, queue_name, HANDLED, priority=0)
    sent: list[tuple[DriverStatement, tuple[object, ...]]] = []
    original = _drivers.PooledSyncExecutor.rows

    def recording(
        self: Any, statement: DriverStatement, parameters: Sequence[object] = ()
    ) -> list[Any]:
        if statement in (STATEMENTS.claim_many, STATEMENTS.complete_many_and_claim):
            sent.append((statement, tuple(parameters)))
        return original(self, statement, parameters)

    monkeypatch.setattr(_drivers.PooledSyncExecutor, "rows", recording)
    worker = (
        Worker(worker_pool, queue=queue_name, worker_name=f"python-type-filter-sql-{tier}")
        .handle(HANDLED, lambda _payload, _context: None)
        .handle("order.refund", lambda _payload, _context: None)
    )

    assert worker.run_once() is True
    expected = STATEMENTS.claim_many if tier == "full" else STATEMENTS.complete_many_and_claim
    assert any(statement is expected for statement, _ in sent)
    for _statement, parameters in sent:
        assert parameters[-1] == [HANDLED, "order.refund"]


@pytest.mark.asyncio
@pytest.mark.parametrize("tier", ["full", "fast"])
async def test_type_filter_async_worker_reaches_a_task_behind_a_higher_priority_task(
    database_url: str, async_psycopg_pool: AsyncConnectionPool, tier: str
) -> None:
    queue_name = _queue(database_url, tier)
    unhandled = _enqueue(database_url, queue_name, UNHANDLED, priority=5)
    handled = _enqueue(database_url, queue_name, HANDLED, priority=0)
    ran: list[str] = []

    async def ship(_payload: object, context: AsyncHandlerContext) -> None:
        ran.append(context.task.id)

    worker = AsyncWorker.from_psycopg(
        async_psycopg_pool,
        queue=queue_name,
        worker_name=f"python-async-type-filter-{tier}",
        concurrency=1,
    ).handle(HANDLED, ship)

    assert await worker.run_once() is True
    assert ran == [handled]
    assert await worker.run_once() is False
    _assert_untouched(database_url, unhandled)
