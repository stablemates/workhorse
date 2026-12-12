"""A task type and a queue name have at most 256 UTF-8 bytes (ADR 0133).

PostgreSQL refuses a longer name, and the SDK refuses it first, with a typed error and before any
statement. The names below are the edge cases of protocol/v1/scenarios.json (name-byte-limits).
"""

from __future__ import annotations

import os
from typing import Any
from uuid import UUID

import pytest

from workhorse import (
    AsyncWorker,
    EnqueueOptions,
    EnqueueRequest,
    NameSizeLimitError,
    ScheduleDefinition,
    ScheduledTask,
    TaskContractVersion,
    TaskTypeContracts,
)
from workhorse._protocol import serialize_child_request, serialize_request, serialize_schedules
from workhorse.client import Queue
from workhorse.worker import ClaimedTask, Worker

# 256 bytes: 253 ASCII bytes and one three-byte character.
AT_THE_LIMIT = "a" * 253 + "€"
# 257 bytes in 255 characters, so a check that counts characters accepts it.
PAST_THE_LIMIT = "a" * 254 + "€"


class NoStatements:
    dialect = "psycopg"

    def rows(self, *_arguments: object) -> list[object]:
        raise AssertionError("a refused name must send no statement")


class _Pool:
    max_size = 5


def test_worker_identity(monkeypatch: pytest.MonkeyPatch) -> None:
    pool: Any = _Pool()
    worker = Worker(pool, worker_name=AT_THE_LIMIT)
    assert worker.worker_id != Worker(pool, worker_name=AT_THE_LIMIT).worker_id
    assert len(worker.worker_id) <= 200 and UUID(worker.worker_id[-36:]).version == 4
    with pytest.raises(AttributeError):
        worker.worker_id = "changed"
    for factory in (Worker, AsyncWorker.from_psycopg, AsyncWorker.from_asyncpg):
        with pytest.raises(TypeError) as refusal:
            factory(pool, **{"worker_id": None, "worker_name": "mail"})
        assert (
            str(refusal.value) == "The SDK generates the worker ID. Remove worker_id. "
            "Use worker_name for a display label."
        )
    for name in ("", "\x00", "\ud800", PAST_THE_LIMIT + "\x00"):
        with pytest.raises(ValueError, match="worker_name must be non-empty Unicode text"):
            Worker(pool, worker_name=name)
    with pytest.raises(NameSizeLimitError) as error:
        Worker(pool, worker_name=PAST_THE_LIMIT)
    assert error.value.kind == "worker name"
    monkeypatch.setattr(os, "getpid", lambda: 0)
    for dispatch in (worker.run_once, worker.run):
        with pytest.raises(
            RuntimeError, match=r"Construct the worker in the child process after the fork\."
        ):
            dispatch()


@pytest.mark.asyncio
async def test_async_worker_refuses_a_fork_before_it_attaches_to_the_pool(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pool: Any = _Pool()
    workers = [AsyncWorker.from_psycopg(pool), AsyncWorker.from_asyncpg(pool)]
    monkeypatch.setattr(os, "getpid", lambda: 0)
    for worker in workers:
        for dispatch in (worker.run_once, worker.run):
            with pytest.raises(RuntimeError) as error:
                await dispatch()
            assert str(error.value) == "Construct the worker in the child process after the fork."


def _parent() -> ClaimedTask:
    return ClaimedTask(
        id="00000000-0000-0000-0000-000000000001",
        queue="parents",
        type="parent",
        priority=0,
        payload=None,
        contract_version=None,
        result_max_bytes=0,
        redact_error_details=False,
        trace_context=None,
        attempt=1,
        max_attempts=3,
        retry_policy={},
        deadline_at=None,
        execution_timeout_ms=0,
        attempt_timeout_at=None,
        fence_token=1,
        lease_expires_at=None,
    )


def _assert_refused(error: pytest.ExceptionInfo[NameSizeLimitError], kind: str) -> None:
    assert error.value.kind == kind
    assert error.value.actual_bytes == 257
    assert error.value.max_bytes == 256
    assert str(error.value) == f"{kind} must contain at most 256 UTF-8 bytes, but it contains 257"
    assert isinstance(error.value, ValueError)


def test_the_edge_names_measure_256_and_257_utf8_bytes() -> None:
    assert len(AT_THE_LIMIT.encode()) == 256
    assert len(PAST_THE_LIMIT.encode()) == 257
    assert len(PAST_THE_LIMIT) == 255


def test_an_enqueue_refuses_a_task_type_of_257_bytes_and_keeps_256() -> None:
    assert serialize_request(EnqueueRequest(AT_THE_LIMIT, {}), "default")["type"] == AT_THE_LIMIT
    with pytest.raises(NameSizeLimitError) as error:
        serialize_request(EnqueueRequest(PAST_THE_LIMIT, {}), "default")
    _assert_refused(error, "task type")


def test_an_enqueue_refuses_a_queue_name_of_257_bytes() -> None:
    with pytest.raises(NameSizeLimitError) as error:
        serialize_request(EnqueueRequest("ok", {}, EnqueueOptions(queue=PAST_THE_LIMIT)), "default")
    _assert_refused(error, "queue name")
    with pytest.raises(NameSizeLimitError) as error:
        serialize_request(EnqueueRequest("ok", {}), PAST_THE_LIMIT)
    _assert_refused(error, "queue name")


def test_a_client_sends_no_statement_for_a_long_task_type() -> None:
    queue = Queue._from_executor(NoStatements())  # type: ignore[arg-type]
    with pytest.raises(NameSizeLimitError) as error:
        queue.enqueue(PAST_THE_LIMIT, {})
    _assert_refused(error, "task type")
    with pytest.raises(NameSizeLimitError):
        queue.enqueue_many([EnqueueRequest("ok", {}), EnqueueRequest(PAST_THE_LIMIT, {})])


def test_a_child_leaves_its_task_type_to_postgresql_and_refuses_a_long_queue() -> None:
    # A parent that an earlier release started can have a stored child with a longer type. The
    # replay sends the same request, and PostgreSQL returns that child (ADR 0133).
    request = serialize_child_request(_parent(), PAST_THE_LIMIT, {}, EnqueueOptions())
    assert request["type"] == PAST_THE_LIMIT
    with pytest.raises(NameSizeLimitError) as error:
        serialize_child_request(_parent(), "child", {}, EnqueueOptions(queue=PAST_THE_LIMIT))
    _assert_refused(error, "queue name")


def test_a_surrogate_pair_counts_as_the_character_that_json_carries() -> None:
    # JSON sends the pair as one four-byte character, so 252 ASCII bytes and the pair are 256.
    paired = "a" * 252 + "\ud83d\ude00"
    assert serialize_request(EnqueueRequest(paired, {}), "default")["type"] == paired
    with pytest.raises(NameSizeLimitError) as error:
        serialize_request(EnqueueRequest("a" + paired, {}), "default")
    _assert_refused(error, "task type")


def test_a_schedule_refuses_a_task_type_or_a_queue_name_of_257_bytes() -> None:
    queue = Queue._from_executor(NoStatements())  # type: ignore[arg-type]
    with pytest.raises(NameSizeLimitError) as error:
        queue.sync_schedules(
            "namespace",
            [ScheduleDefinition("nightly", "0 0 * * *", ScheduledTask(PAST_THE_LIMIT, None))],
        )
    _assert_refused(error, "task type")
    with pytest.raises(NameSizeLimitError) as error:
        serialize_schedules(
            [
                ScheduleDefinition(
                    "nightly", "0 0 * * *", ScheduledTask("report", None, queue=PAST_THE_LIMIT)
                )
            ],
            "default",
        )
    _assert_refused(error, "queue name")


def test_a_contract_refuses_a_task_type_of_257_bytes() -> None:
    queue = Queue._from_executor(NoStatements())  # type: ignore[arg-type]
    contracts = {PAST_THE_LIMIT: TaskTypeContracts("v1", {"v1": TaskContractVersion()})}
    with pytest.raises(NameSizeLimitError) as error:
        queue.sync_contracts(contracts)
    _assert_refused(error, "task type")


def test_a_worker_refuses_a_secondary_queue_name_of_257_bytes() -> None:
    options: dict[str, Any] = {"worker_name": "names"}
    with pytest.raises(NameSizeLimitError) as error:
        Worker(_Pool(), queues=["mail", PAST_THE_LIMIT], **options)  # type: ignore[arg-type]
    _assert_refused(error, "queue name")
    worker = Worker(_Pool(), queues=["mail", AT_THE_LIMIT], **options)  # type: ignore[arg-type]
    assert worker.queues == ("mail", AT_THE_LIMIT)
