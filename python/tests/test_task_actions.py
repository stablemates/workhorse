"""Exercise versioned handlers and operator calls on a real PostgreSQL database."""

from __future__ import annotations

import asyncio
from unittest.mock import Mock
from uuid import uuid4

import asyncpg
import psycopg
import pytest
from psycopg_pool import ConnectionPool
from test_batch_option_order import task

from workhorse import (
    Admin,
    AdminAudit,
    AsyncAdmin,
    AsyncHandlerContext,
    AsyncQueue,
    AsyncWorker,
    CancellationRequestedError,
    CancellationToken,
    CompensationRegistration,
    CompensationRequest,
    EnqueueOptions,
    FastTierUnsupportedError,
    HandlerContext,
    PublishedTaskState,
    Queue,
    StaleLeaseError,
    TaskActionError,
    TaskUpdateDelivery,
    TaskUpdateReceipt,
    Worker,
    checkpoint_input_fingerprint,
)
from workhorse.worker import _AttemptOutcomeArbiter, _HandlerDurability

ORDER = EnqueueOptions(handler_version="v1", max_attempts=1)
CLEANUP = CompensationRequest("cleanup", "refund", {"key": "refund-42"}, "undo-v1")
AUDIT = AdminAudit("operator", "Stop this order", "stop-42")


def test_state_read_rejects_fast_tier_and_cancelled_attempts_before_sql() -> None:
    executor = Mock()
    cancellation = CancellationToken()
    arguments = (executor, task(), "worker", cancellation, _AttemptOutcomeArbiter())
    with pytest.raises(FastTierUnsupportedError, match="task state"):
        _HandlerDurability(*arguments, fast_tier=True).context().get_task_state()
    handler = _HandlerDurability(*arguments).context()
    cancellation._cancel(CancellationRequestedError(handler.task.id))
    with pytest.raises(CancellationRequestedError):
        handler.get_task_state()
    executor.rows.assert_not_called()


def test_nested_conflict_ends_the_task_without_a_retry(
    database_url: str, worker_pool: ConnectionPool
) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        task_id = Queue(connection).enqueue(
            "order", {}, EnqueueOptions(handler_version="v1", max_attempts=3)
        )

        def handler(_payload: object, context: HandlerContext) -> None:
            context.register_compensation("charge", "42", CLEANUP)

            def conflict() -> None:
                context.register_compensation("charge", "43", CLEANUP)

            context.retry_checkpoint("another", None, 2, 1, conflict)

        assert Worker(worker_pool).handle_versioned("order", "v1", handler).run_once()
        task = Admin(connection).get_task(task_id)
        assert task.state == "failed"
        assert task.current_attempt == 1


async def test_retry_and_compensation_across_workers(
    database_url: str, worker_pool: ConnectionPool, asyncpg_pool: asyncpg.Pool
) -> None:
    starts = []
    with psycopg.connect(database_url, autocommit=True) as connection:
        admin = Admin(connection)
        task_id = Queue(connection).enqueue("order", {}, ORDER)

        def first(_payload: object, context: HandlerContext) -> None:
            assert context.register_compensation(
                "charge", "42", CLEANUP
            ) == CompensationRegistration("registered", 1)

            def charge() -> None:
                starts.append(context.task.fence_token)
                raise RuntimeError("retry this charge")

            with pytest.raises(TaskActionError, match="input_conflict"):
                context.checkpoint("charge", charge)
            context.retry_checkpoint("charge", "42", 2, 1, charge)

        assert Worker(worker_pool).handle_versioned("order", "v1", first).run_once()
        assert admin.get_task(task_id).state == "scheduled"
        assert len(admin.list_waits(task_id)) == 1

        async def second(_payload: object, context: AsyncHandlerContext) -> None:
            assert await context.register_compensation(
                "charge", "42", CLEANUP
            ) == CompensationRegistration("existing", 1)
            with pytest.raises(TaskActionError, match="conflict"):
                await context.register_compensation("charge", "43", CLEANUP)

            async def charge() -> None:
                starts.append(context.task.fence_token)

            with pytest.raises(TaskActionError, match="input_conflict"):
                await context.checkpoint("charge", charge, input="43")
            with pytest.raises(TaskActionError, match="input_conflict"):
                await context.retry_checkpoint("charge", "43", 2, 1, charge)
            with pytest.raises(TaskActionError, match="policy_conflict"):
                await context.retry_checkpoint("charge", "42", 3, 1, charge)
            assert await context.retry_checkpoint("charge", "42", 2, 1, charge) is None
            assert await context.retry_checkpoint("charge", "42", 2, 1, charge) is None
            raise RuntimeError("fail after charge")

        worker = AsyncWorker.from_asyncpg(asyncpg_pool).handle_versioned("order", "v1", second)
        assert await worker.run_once()
        failed = admin.get_task(task_id)
        assert failed.state == "failed" and failed.current_attempt == 1
        assert failed.error["message"] == "fail after charge"
        assert len(starts) == 2 and starts[0] != starts[1]
        assert admin.get_checkpoint(
            task_id, "charge"
        ).input_fingerprint == checkpoint_input_fingerprint("42")

        refunds = []

        def refund(payload: object, _context: HandlerContext) -> None:
            refunds.append(payload)

        cleanup = Worker(worker_pool, queue="cleanup").handle_versioned("refund", "undo-v1", refund)
        assert cleanup.run_once()
        assert not cleanup.run_once()
        assert refunds == [CLEANUP.payload]


def test_exhaustion_preserves_error_and_limits_task_retries(
    database_url: str, worker_pool: ConnectionPool
) -> None:
    attempts = []
    starts = []
    original = RuntimeError("last start failed")
    with psycopg.connect(database_url, autocommit=True) as connection:
        options = EnqueueOptions(
            handler_version="v1", max_attempts=2, retry_policy={"type": "fixed", "delayMs": 1}
        )
        task_id = Queue(connection).enqueue("order", {}, options)

        def handle(_payload: object, context: HandlerContext) -> str:
            attempts.append(context.task.attempt)

            def charge() -> None:
                starts.append(context.task.attempt)
                raise original

            if context.task.attempt == 1:
                with pytest.raises(RuntimeError) as caught:
                    context.retry_checkpoint("charge", None, 1, 1, charge)
                assert caught.value is original
                raise original
            with pytest.raises(TaskActionError, match="exhausted"):
                context.retry_checkpoint("charge", None, 1, 1, charge)
            return "exhausted"

        for _ in range(2):
            assert Worker(worker_pool).handle_versioned("order", "v1", handle).run_once()
        assert attempts == [1, 2] and starts == [1]
        assert Admin(connection).get_task(task_id).result == "exhausted"


async def test_update_replay_and_null_state(
    database_url: str, worker_pool: ConnectionPool, asyncpg_pool: asyncpg.Pool
) -> None:
    first, second = str(uuid4()), str(uuid4())
    spoofed = {"request_id": second, "requested_by": "spoof"}
    request = {"request_id": first, "requested_by": "service", "expected_handler_version": "v1"}
    with psycopg.connect(database_url, autocommit=True) as connection:
        queue = Queue(connection)
        task_id = queue.enqueue("order", {}, ORDER)
        assert queue.get_task_update(task_id, first) is None
        assert queue.request_task_update(task_id, spoofed, **request) == "unavailable"

        def handle(_payload: object, context: HandlerContext) -> None:
            context.publish_task_state("initial")
            delivery = context.receive_update("approve")
            assert delivery == TaskUpdateDelivery("delivered", first, "service", spoofed)
            assert context.get_task_state() == PublishedTaskState("initial", 0)
            with pytest.raises(TaskActionError, match="conflict"):
                context.acknowledge_update(
                    "approve", first, revision=1, decision="applied", state=None, result="ok"
                )
            assert (
                context.acknowledge_update(
                    "approve", first, revision=0, decision="applied", state=None, result="ok"
                )
                == "applied"
            )
            assert queue.get_task_state(task_id) == PublishedTaskState(None, 1)
            context.receive_update("more")

        worker = Worker(worker_pool).handle_versioned("order", "v1", handle)
        assert worker.run_once()
        assert queue.get_task_state(task_id) is None
        assert queue.request_task_update(task_id, spoofed, **request) == "pending"
        assert queue.request_task_update(task_id, None, **request) == "conflict"
        assert queue.get_task_update(task_id, first) == TaskUpdateReceipt("pending", None, None)
        assert worker.run_once()
        assert queue.request_task_update(task_id, spoofed, **request) == "applied"

        async with asyncpg_pool.acquire() as client:
            updates = AsyncQueue.from_asyncpg(client)
            assert await updates.get_task_update(task_id, first) == TaskUpdateReceipt(
                "applied", "ok", None
            )
            assert (
                await updates.request_task_update(
                    task_id,
                    "true",
                    request_id=second,
                    requested_by="service",
                    expected_handler_version="v1",
                )
                == "pending"
            )

        async def resume(_payload: object, context: AsyncHandlerContext) -> str:
            await context.publish_task_state("initial")
            assert await context.get_task_state() == PublishedTaskState(None, 1)
            assert (await context.receive_update("approve")).status == "applied"
            assert await context.receive_update("more") == TaskUpdateDelivery(
                "delivered", second, "service", "true"
            )
            assert (
                await context.acknowledge_update(
                    "more", second, revision=1, decision="rejected", result=None
                )
                == "rejected"
            )
            assert await context.get_task_state() == PublishedTaskState(None, 1)
            return "finished"

        resumed = AsyncWorker.from_asyncpg(asyncpg_pool).handle_versioned("order", "v1", resume)
        assert await resumed.run_once()
        assert Admin(connection).get_task(task_id).result == "finished"
        assert queue.get_task_state(task_id) is None
        assert queue.get_task_update(task_id, second) == TaskUpdateReceipt("rejected", None, None)


async def test_terminate_fences_handler_and_closes_receipt(
    database_url: str, worker_pool: ConnectionPool, asyncpg_pool: asyncpg.Pool
) -> None:
    request_id = str(uuid4())
    late = []
    with psycopg.connect(database_url, autocommit=True) as connection:
        queue = Queue(connection)
        task_id = queue.enqueue("order", {}, ORDER)
        admin = Admin(connection)

        def handle(_payload: object, context: HandlerContext) -> None:
            context.publish_task_state(None)
            assert (
                queue.request_task_update(
                    task_id,
                    None,
                    request_id=request_id,
                    requested_by="service",
                    expected_handler_version="v1",
                )
                == "pending"
            )
            assert admin.terminate_task(task_id, AUDIT) == "terminated"
            with pytest.raises(StaleLeaseError):
                context.register_compensation("charge", "42", CLEANUP)
            with pytest.raises(StaleLeaseError):
                context.retry_checkpoint(
                    "charge", "42", 2, 1, lambda: pytest.fail("stale callback")
                )
            late.append("fenced")

        assert Worker(worker_pool).handle_versioned("order", "v1", handle).run_once()
        assert late == ["fenced"]
        assert admin.get_task(task_id).state == "canceled"
        assert queue.get_task_update(task_id, request_id) == TaskUpdateReceipt(
            "closed", None, "canceled"
        )
        async with asyncpg_pool.acquire() as client:
            operator = AsyncAdmin.from_asyncpg(client)
            assert await operator.terminate_task(task_id, AUDIT) == "replayed"
            assert (
                await operator.terminate_task(
                    task_id, AdminAudit("other", AUDIT.reason, AUDIT.request_id)
                )
                == "request_conflict"
            )


async def test_retry_excludes_cancellation_and_save_errors(asyncpg_pool: asyncpg.Pool) -> None:
    async with asyncpg_pool.acquire() as client:
        task_id = await AsyncQueue.from_asyncpg(client).enqueue("order", {}, ORDER)

    async def handle(_payload: object, context: AsyncHandlerContext) -> str:
        async def cancel() -> None:
            raise asyncio.CancelledError

        async def invalid() -> float:
            return float("nan")

        with pytest.raises(asyncio.CancelledError):
            await context.retry_checkpoint("cancel", None, 2, 1, cancel)
        with pytest.raises(ValueError):
            await context.retry_checkpoint("save", None, 2, 1, invalid)
        return "done"

    worker = AsyncWorker.from_asyncpg(asyncpg_pool).handle_versioned("order", "v1", handle)
    assert await worker.run_once()
    async with asyncpg_pool.acquire() as client:
        admin = AsyncAdmin.from_asyncpg(client)
        assert (await admin.get_task(task_id)).result == "done"
        assert not await admin.list_waits(task_id)
