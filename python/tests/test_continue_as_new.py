from __future__ import annotations

import asyncpg
import psycopg
import pytest

from workhorse import (
    AsyncHandlerContext,
    AsyncWorker,
    BudgetDefinition,
    CheckpointPermit,
    ContinuationLimitExceededError,
    Queue,
    RateLimit,
)


async def test_continue_as_new(database_url: str, asyncpg_pool: asyncpg.Pool) -> None:
    with psycopg.connect(database_url) as connection:
        queue = Queue(connection)
        queue.sync_budgets("test", [BudgetDefinition("api", rate=RateLimit(1, 86_400_000, 1))])
        queue.enqueue("report", {})

    async def single(payload: object, handler: AsyncHandlerContext) -> None:
        async def page() -> str:
            with pytest.raises(RuntimeError, match="during a checkpoint permit"):
                await handler.continue_as_new("early")
            return "saved"

        if payload != "next":
            await handler.checkpoint("page", page, permit=CheckpointPermit("api"))
            await handler.continue_as_new("next")

    worker = AsyncWorker.from_asyncpg(asyncpg_pool, worker_name="python-continue")
    worker.handle("report", single)
    assert await worker.run_once()
    assert (
        await asyncpg_pool.fetchval(
            "SELECT count(*) FROM workhorse.task_continuation line "
            "JOIN workhorse.task task ON task.id = line.successor_task_id "
            "JOIN workhorse.task_outcome outcome ON outcome.task_id = line.task_id "
            "WHERE outcome.state = 'succeeded' AND payload #>> '{}' = 'next'"
        )
        == 1
    )


async def test_continue_as_new_at_limit(database_url: str, asyncpg_pool: asyncpg.Pool) -> None:
    with psycopg.connect(database_url) as connection:
        task_id = Queue(connection).enqueue("report", {})
        connection.execute(
            "INSERT INTO workhorse.task_continuation"
            "(task_id, root_task_id, generation, predecessor_task_id) "
            "VALUES (%s, gen_random_uuid(), 100, gen_random_uuid())",
            (task_id,),
        )

    async def single(_payload: object, handler: AsyncHandlerContext) -> str:
        with pytest.raises(ContinuationLimitExceededError) as refusal:
            await handler.continue_as_new("next")
        assert refusal.value.task_id == task_id
        return "finished"

    worker = AsyncWorker.from_asyncpg(asyncpg_pool, worker_name="python-limit")
    worker.handle("report", single)
    assert await worker.run_once()
    assert (
        await asyncpg_pool.fetchval(
            "SELECT result #>> '{}' FROM workhorse.task_outcome WHERE task_id = $1", task_id
        )
        == "finished"
    )
