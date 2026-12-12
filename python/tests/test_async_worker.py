from __future__ import annotations
# ruff: noqa

import asyncio
import threading
import time
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from contextlib import suppress
from typing import Any

import asyncpg
import psycopg
import psycopg_pool
import pytest
from eventual_conditions import eventually_async

from workhorse import (
    AsyncBatchHandlerItem,
    AsyncHandlerContext,
    AsyncWorker,
    BatchHandlerOutcome,
    EnqueueOptions,
    Queue,
)
from workhorse.async_worker import _BridgeThreads


# A stop can spend the whole stop budget, max(heartbeat_ms, 5 s), on a claim in flight, maintenance,
# or the draining registry refresh. The default 30 s lease gives a heartbeat interval of 10 s, so
# the budget is 10 s. The 1 s cleanup window, which also releases the shared listener, comes next.
STOP_SECONDS = 15


async def run_ends_after_stop(run: asyncio.Task[None]) -> None:
    """Wait until a stopped run ends. A run that is still alive after the stop budget fails."""
    done, _ = await asyncio.wait((run,), timeout=STOP_SECONDS)
    assert done, (
        f"the run did not end within {STOP_SECONDS} s after stop(), past its stop budget of 10 s"
    )
    run.result()


def enqueue(database_url: str, type: str, payload: object, *, queue: str = "default") -> str:
    with psycopg.connect(database_url) as connection:
        return Queue(connection).enqueue(
            type,
            payload,  # type: ignore[arg-type]
            EnqueueOptions(queue=queue),
        )


def outcome(database_url: str, task_id: str) -> tuple[str, object]:
    with psycopg.connect(database_url) as connection:
        row = connection.execute(
            "SELECT state, result FROM workhorse.task_outcome WHERE task_id = %s", (task_id,)
        ).fetchone()
    assert row is not None
    return row


@pytest.mark.asyncio
async def test_async_psycopg_worker_uses_async_handlers_and_durable_context(
    database_url: str,
    async_psycopg_pool,
    asyncpg_pool,
) -> None:
    task_id = enqueue(database_url, "async.psycopg", {"value": 3})
    connection = await psycopg.AsyncConnection.connect(database_url, autocommit=True)
    try:
        operations = 0
        handler_calls = 0

        async def handler(payload: Any, context: AsyncHandlerContext) -> dict[str, object]:
            nonlocal handler_calls, operations
            handler_calls += 1

            async def prepare() -> dict[str, int]:
                nonlocal operations
                operations += 1
                await asyncio.sleep(0)
                return {"operation": operations}

            prepared = await context.checkpoint("prepare", prepare)
            observed = await context.get_progress()
            assert (observed is None) == (handler_calls == 1)
            progress = await context.set_progress({"phase": "prepared"})
            await context.sleep("brief-pause", 20)
            return {
                "value": payload["value"],
                "prepared": prepared,
                "handlerCalls": handler_calls,
                "progressRevision": progress.revision,
            }

        worker = AsyncWorker.from_psycopg(
            async_psycopg_pool,
            worker_name="python-async-psycopg",
            maintenance_interval_ms=100,
        ).handle("async.psycopg", handler)

        # A slow first pass can tick again after the 20 ms sleep and finish the task itself.
        async def run_until_succeeded() -> bool:
            await worker.run_once()
            return await asyncio.to_thread(task_state, database_url, task_id) == "succeeded"

        await eventually_async(run_until_succeeded, "the durable sleep did not wake the task")
        assert operations == 1
        assert outcome(database_url, task_id) == (
            "succeeded",
            {
                "value": 3,
                "prepared": {"operation": 1},
                "handlerCalls": 2,
                "progressRevision": 1,
            },
        )
    finally:
        await connection.close()


@pytest.mark.asyncio
async def test_asyncpg_worker_reuses_batch_grouping_and_settlement(
    database_url: str, async_psycopg_pool, asyncpg_pool
) -> None:
    queue = "async-batch"
    task_ids = [
        enqueue(database_url, "async.batch", {"index": index}, queue=queue) for index in range(2)
    ]
    connection = await asyncpg.connect(database_url)
    try:
        seen: list[int] = []

        async def handler(
            items: Sequence[AsyncBatchHandlerItem],
        ) -> Sequence[BatchHandlerOutcome]:
            await asyncio.sleep(0)
            seen.extend(int(item.payload["index"]) for item in items)  # type: ignore[index]
            return [{"status": "succeeded", "result": {"batched": item.payload}} for item in items]

        worker = AsyncWorker.from_asyncpg(
            asyncpg_pool,
            queue=queue,
            worker_name="python-asyncpg-batch",
            concurrency=2,
        ).handle_batch("async.batch", handler, max_size=2, linger_ms=100)

        assert await worker.run_once() is True
        assert seen == [0, 1]
        assert [outcome(database_url, task_id)[0] for task_id in task_ids] == [
            "succeeded",
            "succeeded",
        ]
    finally:
        await connection.close()


@pytest.mark.asyncio
async def test_asyncpg_worker_decodes_progress_values(
    database_url: str, async_psycopg_pool, asyncpg_pool
) -> None:
    task_id = enqueue(database_url, "async.progress", {})
    connection = await asyncpg.connect(database_url)
    try:

        async def handler(_payload: object, context: AsyncHandlerContext) -> dict[str, object]:
            updated = await context.set_progress({"phase": "working"})
            observed = await context.get_progress()
            assert observed is updated
            assert observed.value == {"phase": "working"}
            return {"progress": observed.value, "revision": observed.revision}

        worker = AsyncWorker.from_asyncpg(
            asyncpg_pool, worker_name="python-asyncpg-progress"
        ).handle("async.progress", handler)

        assert await worker.run_once() is True
        assert outcome(database_url, task_id) == (
            "succeeded",
            {"progress": {"phase": "working"}, "revision": 1},
        )
    finally:
        await connection.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("driver", ["psycopg", "asyncpg"])
async def test_async_worker_notifications_wake_continuous_dispatch_and_stop_drains(
    database_url: str, driver: str, async_psycopg_pool, asyncpg_pool
) -> None:
    queue = f"async-notify-{driver}"
    handled = asyncio.Event()
    release = asyncio.Event()

    async def handler(_payload: object, _context: AsyncHandlerContext) -> dict[str, bool]:
        handled.set()
        await release.wait()
        return {"handled": True}

    if driver == "psycopg":
        query_connection = await psycopg.AsyncConnection.connect(database_url, autocommit=True)

        async def notification_connection() -> Any:
            return await psycopg.AsyncConnection.connect(database_url, autocommit=True)

        worker = AsyncWorker.from_psycopg(
            async_psycopg_pool,
            queue=queue,
            poll_ms=5_000,
        ).handle("async.notification", handler)
    else:
        query_connection = await asyncpg.connect(database_url)

        async def notification_connection() -> Any:
            return await asyncpg.connect(database_url)

        worker = AsyncWorker.from_asyncpg(
            asyncpg_pool,
            queue=queue,
            poll_ms=5_000,
        ).handle("async.notification", handler)

    run = asyncio.create_task(worker.run())
    try:
        # Enqueue only after the claim that LISTEN starts found nothing. Then only the
        # notification can wake the worker before its 5 s poll.
        await eventually_async(
            lambda: idle_listening(worker), f"the {driver} worker never waited for a notification"
        )
        task_id = await asyncio.to_thread(
            enqueue, database_url, "async.notification", {}, queue=queue
        )
        await asyncio.wait_for(handled.wait(), timeout=2)
        worker.stop()
        await asyncio.sleep(0.05)
        assert not run.done()
        release.set()
        await run_ends_after_stop(run)
        assert outcome(database_url, task_id) == ("succeeded", {"handled": True})
    finally:
        release.set()
        worker.stop()
        # A bound here lets a failed wait above reach pytest.
        await asyncio.wait((run,), timeout=STOP_SECONDS)
        await query_connection.close()


def task_state(database_url: str, task_id: str) -> str | None:
    """Read the live state of a task, or its final state once it has an outcome."""
    with psycopg.connect(database_url) as connection:
        row = connection.execute(
            "SELECT coalesce("
            "(SELECT state FROM workhorse.task_outcome WHERE task_id = %s), "
            "(SELECT state FROM workhorse.task_runtime WHERE task_id = %s))",
            (task_id, task_id),
        ).fetchone()
    assert row is not None
    return None if row[0] is None else str(row[0])


# SM-1014: a full or paused worker stopped running tick_v1, so no due task left scheduled.
@pytest.mark.asyncio
@pytest.mark.parametrize("pause", ["local", "remote"])
async def test_saturated_and_paused_async_worker_keeps_promoting_due_tasks(
    database_url: str, pause: str, async_psycopg_pool, asyncpg_pool
) -> None:
    queue = f"async-maintenance-{pause}"
    worker_id = f"python-async-maintenance-{pause}"
    handled = asyncio.Event()
    release = asyncio.Event()

    async def handler(_payload: object, _context: AsyncHandlerContext) -> dict[str, bool]:
        handled.set()
        await release.wait()
        return {"handled": True}

    worker = AsyncWorker.from_psycopg(
        async_psycopg_pool,
        queue=queue,
        worker_name=worker_id,
        concurrency=1,
        poll_ms=5_000,
        maintenance_interval_ms=100,
        registry_interval_ms=100,
    ).handle("async.maintenance", handler)

    def enqueue_delayed() -> str:
        # Nothing serves this queue, so only the worker's tick can promote the task.
        with psycopg.connect(database_url) as connection:
            return Queue(connection).enqueue(
                "async.unserved",
                {},
                EnqueueOptions(
                    queue=f"{queue}-unserved",
                    run_at=datetime.now(UTC) + timedelta(milliseconds=300),
                ),
            )

    async def has_state(task_id: str, state: str) -> bool:
        return await asyncio.to_thread(task_state, database_url, task_id) == state

    async def promoted(task_id: str) -> None:
        await eventually_async(
            lambda: has_state(task_id, "ready"), "the worker did not promote the due task"
        )

    held_id = await asyncio.to_thread(enqueue, database_url, "async.maintenance", {}, queue=queue)
    run = asyncio.create_task(worker.run())
    try:
        await asyncio.wait_for(handled.wait(), timeout=5)
        # Every slot is held, so the worker has nothing to claim with.
        await promoted(await asyncio.to_thread(enqueue_delayed))

        if pause == "local":
            worker.pause()
        else:
            with psycopg.connect(database_url, autocommit=True) as connection:
                connection.execute(
                    "SELECT * FROM workhorse.set_worker_paused_v1(%s, true, %s, %s, %s)",
                    (worker.worker_id, "test", "remote pause", "pause-request"),
                )
            deadline = time.monotonic() + 5
            while not worker.is_paused():
                assert time.monotonic() < deadline, "the remote pause did not reach the worker"
                await asyncio.sleep(0.02)
        release.set()
        await eventually_async(
            lambda: has_state(held_id, "succeeded"), "the held task did not finish"
        )
        waiting_id = await asyncio.to_thread(
            enqueue, database_url, "async.maintenance", {}, queue=queue
        )
        # A paused worker claims nothing but still promotes due tasks.
        await promoted(await asyncio.to_thread(enqueue_delayed))
        assert await asyncio.to_thread(task_state, database_url, waiting_id) == "ready"
    finally:
        release.set()
        worker.stop()
        await run_ends_after_stop(run)


@pytest.mark.asyncio
async def test_async_worker_completes_checkpointing_tasks_at_high_concurrency(
    database_url: str,
) -> None:
    """Checkpoint bridging must not starve on the event loop's default thread pool."""
    concurrency = 64
    queue = "async-checkpoint-storm"
    task_ids = [
        enqueue(database_url, "async.checkpoint.storm", {"index": index}, queue=queue)
        for index in range(concurrency)
    ]
    pool = psycopg_pool.AsyncConnectionPool(
        database_url, min_size=4, max_size=8, kwargs={"autocommit": True}, open=False
    )
    await pool.open(wait=True)
    # The observer uses its own connection so a starved thread pool cannot hide the failure.
    observer = await psycopg.AsyncConnection.connect(database_url, autocommit=True)
    try:

        async def handler(payload: Any, context: AsyncHandlerContext) -> dict[str, object]:
            async def first() -> dict[str, int]:
                await asyncio.sleep(0.01)
                return {"index": int(payload["index"])}

            prepared = await context.checkpoint("prepare", first)

            async def second() -> dict[str, object]:
                progress = await context.set_progress({"phase": "working"})
                return {"revision": progress.revision}

            finished = await context.checkpoint("finish", second)
            return {"prepared": prepared, "finished": finished}

        worker = AsyncWorker.from_psycopg(
            pool,
            queue=queue,
            worker_name="python-async-checkpoint-storm",
            concurrency=concurrency,
            poll_ms=50,
        ).handle("async.checkpoint.storm", handler)

        run = asyncio.create_task(worker.run())
        try:

            async def settled() -> bool:
                cursor = await observer.execute(
                    "SELECT count(*) FROM workhorse.task_outcome "
                    "WHERE task_id = ANY(%s) AND state = 'succeeded'",
                    (task_ids,),
                )
                row = await cursor.fetchone()
                assert row is not None
                return int(row[0]) == concurrency

            await eventually_async(
                settled, "checkpointing tasks never settled at concurrency 64", timeout_s=60
            )
            worker.stop()
            await asyncio.wait_for(run, timeout=30)
        finally:
            worker.stop()
            run.cancel()
            with suppress(asyncio.CancelledError, TimeoutError):
                await asyncio.wait_for(asyncio.shield(run), timeout=15)
    finally:
        await observer.close()
        await pool.close()


def test_bridge_threads_add_a_thread_for_every_call_that_blocks() -> None:
    """Nested context calls each hold a thread, so the pool must not cap them."""

    def live() -> int:
        return sum(
            1
            for thread in threading.enumerate()
            if thread.name.startswith("workhorse-async-bridge")
        )

    threads = _BridgeThreads()
    release = threading.Event()
    blocked = [threads.run(release.wait) for _ in range(48)]
    try:
        deadline = time.monotonic() + 10
        while live() < 48:
            assert time.monotonic() < deadline, f"only {live()} of 48 calls got a thread"
            time.sleep(0.01)
        release.set()
        assert [call.result(10) for call in blocked] == [True] * 48
        # Idle threads take later calls, so a settled pool stops growing.
        for _ in range(100):
            assert threads.run(lambda: 7).result(10) == 7
        assert live() == 48
    finally:
        release.set()
        threads.close()
    with pytest.raises(RuntimeError):
        threads.run(lambda: 1)


async def notification_listening(worker: AsyncWorker) -> bool:
    return worker._inner._notification_listening.is_set()


async def idle_listening(worker: AsyncWorker) -> bool:
    """Tell whether the worker listens and waits after an empty claim that started after its
    latest wake, with no claim in flight."""
    inner = worker._inner
    with inner._state_lock:
        slots = inner._dispatch_slots
        return (
            inner._notification_listening.is_set()
            and slots is not None
            and slots.listened_at_last_wait
            and slots.empty_wait is not None
            and slots.empty_wait[1] == inner._dispatch_wake_version
            and slots.whole_claims == 0
            and not any(slots.cohort_claims)
        )


# SM-1071: run() cancels the listener, which skipped remove_listener and released a
# connection that still carried the callback, so asyncpg warned on every stop.
@pytest.mark.asyncio
@pytest.mark.filterwarnings("error::asyncpg.InterfaceWarning")
async def test_asyncpg_run_removes_the_notification_listener_before_release(
    database_url: str,
) -> None:
    # A release that raises never returns its connection, so close() would wait forever.
    pool = await asyncpg.create_pool(database_url, min_size=3, max_size=3)
    reported: list[BaseException] = []
    try:
        worker = AsyncWorker.from_asyncpg(
            pool, queue="sm-1071-listener", poll_ms=5_000, on_notification_error=reported.append
        )
        run = asyncio.create_task(worker.run())
        try:
            await eventually_async(
                lambda: notification_listening(worker), "the asyncpg listener never started"
            )
        finally:
            worker.stop()
            await run_ends_after_stop(run)

        assert reported == []
        assert pool.get_idle_size() == 3
    finally:
        pool.terminate()


# SM-1074: the async worker left the core's Psycopg listener enabled, so every run also
# opened a sync listener thread that failed against the async pool and reported each retry.
@pytest.mark.asyncio
@pytest.mark.parametrize("driver", ["psycopg", "asyncpg"])
async def test_async_worker_run_starts_only_its_own_notification_listener(
    driver: str, async_psycopg_pool, asyncpg_pool
) -> None:
    reported: list[BaseException] = []
    options: dict[str, Any] = {
        "queue": f"sm-1074-{driver}",
        "poll_ms": 5_000,
        "on_notification_error": reported.append,
    }
    worker = (
        AsyncWorker.from_psycopg(async_psycopg_pool, **options)
        if driver == "psycopg"
        else AsyncWorker.from_asyncpg(asyncpg_pool, **options)
    )
    core_listeners: list[object] = []
    start_core_listener = worker._inner._start_notification_listener

    def record_core_listener(hub: Any) -> Any:
        listener = start_core_listener(hub)
        core_listeners.append(listener)
        return listener

    worker._inner._start_notification_listener = record_core_listener  # type: ignore[method-assign]
    run = asyncio.create_task(worker.run())
    try:
        await eventually_async(
            lambda: notification_listening(worker), f"the {driver} listener never started"
        )
        # Give a failing core listener time to report and retry.
        await asyncio.sleep(0.5)
    finally:
        worker.stop()
        await run_ends_after_stop(run)

    assert core_listeners == [None]
    assert reported == []


class RefusingListenerConnection:
    """Stand in for an asyncpg connection whose UNLISTEN fails."""

    def __init__(self, error: BaseException) -> None:
        self.error = error

    def is_in_transaction(self) -> bool:
        return False

    def is_closed(self) -> bool:
        return False

    async def add_listener(self, _channel: str, _callback: object) -> None:
        return None

    async def remove_listener(self, _channel: str, _callback: object) -> None:
        raise self.error


class RecordingPool:
    def __init__(self, connection: RefusingListenerConnection) -> None:
        self.connection = connection
        self.released: list[object] = []
        self.max_size = 10

    async def acquire(self, *, timeout: float | None = None) -> RefusingListenerConnection:
        assert timeout is not None
        return self.connection

    async def release(self, connection: object) -> None:
        self.released.append(connection)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error", [OSError("unlisten failed"), asyncio.CancelledError()], ids=["error", "cancelled"]
)
async def test_a_failed_listener_removal_still_releases_the_connection(
    error: BaseException,
) -> None:
    connection = RefusingListenerConnection(error)
    pool = RecordingPool(connection)
    reported: list[BaseException] = []
    worker = AsyncWorker.from_asyncpg(
        pool,  # type: ignore[arg-type]
        queue="sm-1071-refusal",
        on_notification_error=reported.append,
    )
    worker._start_run()
    hub = worker._attach_hub()
    subscription = hub.listener.subscribe(
        worker.queues,
        worker._inner._wake_from_notification,
        reported.append,
        worker._inner._set_notification_listening,
    )
    await eventually_async(lambda: notification_listening(worker), "the listener never started")
    listener = subscription.close()
    assert listener is not None
    with suppress(asyncio.CancelledError):
        await asyncio.wait_for(listener, timeout=2)
    worker._detach_hub()

    assert pool.released == [connection]
    assert not await notification_listening(worker)
    if isinstance(error, OSError):
        assert reported == [error]


# SM-1074: the core falls back to a Psycopg pool heartbeat factory, which cannot open a sync
# connection from an async pool. Dedicated heartbeats must use the hub of the async pool.
@pytest.mark.parametrize("driver", ["psycopg", "asyncpg"])
async def test_async_worker_heartbeats_never_use_the_core_pool_factory(
    driver: str, async_psycopg_pool, asyncpg_pool
) -> None:
    worker = (
        AsyncWorker.from_psycopg(async_psycopg_pool, queue="sm-1074-heartbeats")
        if driver == "psycopg"
        else AsyncWorker.from_asyncpg(asyncpg_pool, queue="sm-1074-heartbeats")
    )

    assert worker._inner._heartbeat_executor_factory is None
    assert worker._inner._hub_source == worker._core_hub


@pytest.mark.asyncio
async def test_an_async_handler_is_called_on_the_event_loop(
    database_url: str,
    async_psycopg_pool,
    asyncpg_pool,
) -> None:
    # A handler that reads the running loop before it returns its awaitable must find the loop of
    # the worker, as a plain ``await handler(...)`` does.
    task_id = enqueue(database_url, "async.loop", {})
    seen: list[asyncio.AbstractEventLoop | None] = []

    def handler(_payload: Any, _context: AsyncHandlerContext) -> Any:
        try:
            seen.append(asyncio.get_running_loop())
        except RuntimeError:
            seen.append(None)

        async def result() -> dict[str, bool]:
            return {"ok": True}

        return result()

    worker = AsyncWorker.from_psycopg(async_psycopg_pool, worker_name="python-async-loop").handle(
        "async.loop", handler
    )
    assert await worker.run_once() is True
    assert seen == [asyncio.get_running_loop()]
    assert outcome(database_url, task_id) == ("succeeded", {"ok": True})
