from __future__ import annotations

from collections.abc import Sequence
from datetime import UTC, datetime
from unittest.mock import Mock

import asyncpg
import psycopg
import pytest
from test_batch_option_order import task

from workhorse import (
    AsyncBatchHandlerItem,
    AsyncHandlerContext,
    AsyncWorker,
    BatchHandlerOutcome,
    BudgetDefinition,
    CancellationRequestedError,
    CancellationToken,
    FastTierUnsupportedError,
    HandlerContext,
    Queue,
    RateLimit,
    StaleLeaseError,
)
from workhorse._statements import STATEMENTS
from workhorse.worker import _AttemptOutcomeArbiter, _HandlerDurability


def context(executor: Mock, *, fast_tier: bool = False) -> HandlerContext:
    return _HandlerDurability(
        executor, task(), "worker", CancellationToken(), _AttemptOutcomeArbiter(), fast_tier
    ).context()


def test_cooldown_uses_the_member_fence_and_returns_the_database_instant() -> None:
    executor = Mock()
    member = context(executor)._as_batch_context()
    name = "é" * 128
    until = datetime(2026, 12, 12, tzinfo=UTC)
    executor.rows.return_value = [{"status": "applied", "cooldown_until": until}]
    assert member.cooldown(name, 86_400_000) == until
    executor.rows.assert_called_once_with(
        STATEMENTS.cooldown, (member.task.id, "worker", member.task.fence_token, name, 86_400_000)
    )
    executor.rows.return_value = [{"status": "not_configured", "cooldown_until": None}]
    assert member.cooldown("unknown", 1) is None
    executor.rows.return_value = [{"status": "stale", "cooldown_until": None}]
    with pytest.raises(StaleLeaseError) as stale:
        member.cooldown(name, 1)
    assert stale.value.task_id == member.task.id


def test_cooldown_rejects_invalid_arguments_and_inactive_attempts_before_sql() -> None:
    executor = Mock()
    handler = context(executor)
    for name in ("", "é" * 128 + "a", "a\0b", "\ud800"):
        with pytest.raises(ValueError):
            handler.cooldown(name, 1)
    for delay in (-1, 0, 86_400_001):
        with pytest.raises(ValueError):
            handler.cooldown("account", delay)
    for invalid in (True, 1.0, None):
        with pytest.raises(TypeError):
            handler.cooldown("account", invalid)
    with pytest.raises(FastTierUnsupportedError, match="cooldown"):
        context(executor, fast_tier=True)._as_batch_context().cooldown("account", 1)
    handler.cancellation._cancel(CancellationRequestedError(handler.task.id))
    with pytest.raises(CancellationRequestedError):
        handler.cooldown("account", 1)
    executor.rows.assert_not_called()


@pytest.mark.parametrize("batch", [False, True])
async def test_async_cooldown_for_an_unrelated_budget(
    database_url: str, asyncpg_pool: asyncpg.Pool, batch: bool
) -> None:
    with psycopg.connect(database_url) as connection:
        queue = Queue(connection)
        queue.sync_budgets(
            "provider",
            [BudgetDefinition("account", rate=RateLimit(1, 1000, 1)), BudgetDefinition("cap", 1)],
        )
        queue.enqueue("report", {})
    seen: list[datetime | None] = []

    async def single(_payload: object, handler: AsyncHandlerContext) -> None:
        seen.append(await handler.cooldown("account", 1000))
        seen.append(await handler.cooldown("cap", 1000))

    async def grouped(items: Sequence[AsyncBatchHandlerItem]) -> Sequence[BatchHandlerOutcome]:
        seen.append(await items[0].context.cooldown("account", 1000))
        seen.append(await items[0].context.cooldown("unknown", 1000))
        return [{"status": "succeeded", "result": None}]

    worker = AsyncWorker.from_asyncpg(asyncpg_pool, worker_name="python-cooldown")
    if batch:
        worker.handle_batch("report", grouped, max_size=1, linger_ms=0)
    else:
        worker.handle("report", single)
    assert await worker.run_once()
    until = await asyncpg_pool.fetchval(
        "SELECT refilled_at FROM workhorse.budget_bucket WHERE budget_name = 'account'"
    )
    assert isinstance(until, datetime)
    assert seen == [until, None]
