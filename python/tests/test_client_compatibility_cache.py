"""A queue asks PostgreSQL for compatibility one time, for every operation."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

import pytest

from workhorse import AsyncQueue, Queue
from workhorse._statements import MAXIMUM_SCHEMA_VERSION, PROTOCOL_VERSION, STATEMENTS


def _compatibility_rows() -> list[Mapping[str, object]]:
    return [
        {"kind": "schema", "version": MAXIMUM_SCHEMA_VERSION},
        {"kind": "protocol", "version": PROTOCOL_VERSION},
    ]


class Executor:
    dialect = "psycopg"

    def __init__(self) -> None:
        self.compatibility_queries = 0

    def answer(self, statement: Any) -> list[Mapping[str, object]]:
        if statement is STATEMENTS.compatibility:
            self.compatibility_queries += 1
            return _compatibility_rows()
        if statement is STATEMENTS.cancel:
            return [
                {
                    "status": "not_found",
                    "state": None,
                    "current_attempt": None,
                    "requested_at": None,
                    "requested_by": None,
                    "reason": None,
                    "finished_at": None,
                }
            ]
        raise AssertionError(f"unexpected statement {statement}")

    def rows(
        self, statement: Any, _parameters: Sequence[object] = ()
    ) -> list[Mapping[str, object]]:
        return self.answer(statement)


class AsyncExecutor(Executor):
    async def rows(  # type: ignore[override]
        self, statement: Any, _parameters: Sequence[object] = ()
    ) -> list[Mapping[str, object]]:
        return self.answer(statement)


def test_a_queue_asks_for_compatibility_one_time() -> None:
    executor = Executor()
    queue = Queue._from_executor(executor)
    for _ in range(3):
        queue.cancel("00000000-0000-0000-0000-000000000000")
    assert executor.compatibility_queries == 1


@pytest.mark.asyncio
async def test_an_async_queue_asks_for_compatibility_one_time() -> None:
    executor = AsyncExecutor()
    queue = AsyncQueue(executor)  # type: ignore[arg-type]
    for _ in range(3):
        await queue.cancel("00000000-0000-0000-0000-000000000000")
    assert executor.compatibility_queries == 1
