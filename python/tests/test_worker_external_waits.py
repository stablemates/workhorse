from __future__ import annotations
# ruff: noqa


from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from threading import Event, Thread
from time import sleep
from typing import Any

import psycopg
import pytest

from workhorse import (
    AsyncHandlerContext,
    AsyncQueue,
    AsyncWorker,
    EnqueueOptions,
    HandlerContext,
    HumanWaitConflictError,
    HumanWaitIdempotencyConflictError,
    Queue,
    SignalIdempotencyConflictError,
    SignalReceiveConflictError,
    SignalWaitLeaseLostError,
    Worker,
)
from workhorse._drivers import SyncExecutor


def test_signal_wait_suspends_and_replays_the_delivered_payload(database_url: str) -> None:
    handler_calls = 0

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        queue = Queue(enqueue_connection)
        task_id = queue.enqueue("signal.approval", {})
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> dict[str, object]:
            nonlocal handler_calls
            handler_calls += 1
            approval = context.wait_for_signal("approval")
            return {"approval": approval}

        worker = Worker(worker_pool, worker_name="python-signal-worker").handle(
            "signal.approval", handle
        )

        assert worker.run_once() is True
        assert worker_connection.execute(
            "SELECT state, current_attempt, worker_id FROM workhorse.task_runtime"
            " WHERE task_id = %s",
            (task_id,),
        ).fetchone() == ("scheduled", 1, None)

        delivered = queue.send_signal(
            task_id,
            "approval",
            {"approved": True},
            idempotency_key="approval-delivery",
            requested_by="billing-service",
        )
        enqueue_connection.commit()
        assert delivered.status == "delivered"
        assert delivered.payload == {"approved": True}
        with pytest.raises(SignalIdempotencyConflictError):
            queue.send_signal(
                task_id,
                "approval",
                {"approved": False},
                idempotency_key="approval-delivery",
                requested_by="billing-service",
            )
        enqueue_connection.rollback()

        assert worker.run_once() is True
        assert handler_calls == 2
        assert worker_connection.execute(
            "SELECT state, current_attempt, result FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone() == ("succeeded", 1, {"approval": {"approved": True}})


@pytest.mark.parametrize("version", [None, "inbox-V1"])
def test_signal_inbox_rejects_a_task_without_the_exact_version(
    database_url: str, version: str | None
) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        queue = Queue(connection)
        task_id = queue.enqueue("signal.inbox", {}, EnqueueOptions(handler_version=version))
        status = queue.send_inbox_signal(
            task_id,
            "updates",
            "ready",
            idempotency_key="one",
            requested_by="service",
            expected_handler_version="inbox-v1",
        )
        assert status == "stale"
        cursor = connection.execute(
            "SELECT 1 FROM workhorse.task_signal_inbox WHERE task_id = %s", (task_id,)
        )
        assert cursor.fetchone() is None


def test_signal_inbox_replays_by_receive_id_across_suspension(
    database_url: str, worker_pool
) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        queue = Queue(connection)
        task_id = queue.enqueue("signal.inbox", {}, EnqueueOptions(handler_version="inbox-v1"))

        def send(key: str, value: int) -> str:
            return queue.send_inbox_signal(
                task_id,
                "updates",
                {"value": value},
                idempotency_key=key,
                requested_by="service",
                expected_handler_version="inbox-v1",
            )

        assert send("one", 1) == "accepted"
        assert send("one", 1) == "duplicate"
        with pytest.raises(SignalIdempotencyConflictError):
            send("one", 9)
        assert send("two", 2) == "accepted"

        def handle(_payload: object, context: HandlerContext) -> list[object]:
            with pytest.raises(ValueError, match="receive ID"):
                context.receive_signal("updates", " bad")
            with pytest.raises(ValueError, match="timeout_ms"):
                context.receive_signal("updates", "first", timeout_ms=0)
            return [
                context.receive_signal("updates", "first"),
                context.receive_signal("updates", "first"),
                context.receive_signal("updates", "second"),
                context.receive_signal("updates", "third", timeout_ms=60_000),
            ]

        worker = Worker(worker_pool).handle_versioned("signal.inbox", "inbox-v1", handle)
        assert worker.run_once()
        assert connection.execute(
            "SELECT state, current_attempt, wait_name FROM workhorse.task_runtime WHERE task_id = %s",
            (task_id,),
        ).fetchone() == ("scheduled", 1, "third")
        assert send("three", 3) == "accepted"
        assert worker.run_once()
        assert connection.execute(
            "SELECT state, current_attempt, result FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone() == ("succeeded", 1, [{"value": index} for index in (1, 1, 2, 3)])
        assert send("four", 4) == "stale"


@pytest.mark.asyncio
async def test_async_signal_inbox_rejects_reuse_for_another_mailbox(
    database_url: str, async_psycopg_pool
) -> None:
    async with await psycopg.AsyncConnection.connect(database_url, autocommit=True) as connection:
        queue = AsyncQueue.from_psycopg(connection)
        task_id = await queue.enqueue(
            "async.inbox", {}, EnqueueOptions(max_attempts=3, handler_version="inbox-v1")
        )

        async def handle(_payload: object, context: AsyncHandlerContext) -> object:
            assert await context.receive_signal("updates", "first", timeout_ms=60_000) == "ready"
            assert await context.receive_signal("updates", "first") == "ready"
            return await context.receive_signal("other", "first")

        worker = AsyncWorker.from_psycopg(async_psycopg_pool).handle_versioned(
            "async.inbox", "inbox-v1", handle
        )
        assert await worker.run_once()
        request = dict(
            idempotency_key="one", requested_by="service", expected_handler_version="inbox-v1"
        )
        assert await queue.send_inbox_signal(task_id, "updates", "ready", **request) == "accepted"
        assert await queue.send_inbox_signal(task_id, "updates", "ready", **request) == "duplicate"
        with pytest.raises(SignalIdempotencyConflictError):
            await queue.send_inbox_signal(task_id, "updates", "changed", **request)
        assert await worker.run_once()
        cursor = await connection.execute(
            "SELECT state, current_attempt, error->>'name' FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        )
        assert await cursor.fetchone() == ("failed", 1, SignalReceiveConflictError.__name__)


def test_human_wait_replays_only_for_equal_context(database_url: str) -> None:
    handler_calls = 0

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        queue = Queue(enqueue_connection)
        task_id = queue.enqueue("account.review", {"accountId": "account-42"})
        enqueue_connection.commit()

        def handle(payload: object, context: HandlerContext) -> dict[str, object]:
            nonlocal handler_calls
            handler_calls += 1
            decision = context.wait_for_human(
                "review",
                {"accountId": payload["accountId"], "prompt": "Approve this account?"},  # type: ignore[index]
            )
            return {"decision": decision}

        worker = Worker(worker_pool, worker_name="python-human-worker").handle(
            "account.review", handle
        )

        assert worker.run_once() is True
        completed = queue.complete_human_wait(
            task_id,
            "review",
            {"approved": True},
            idempotency_key="review-completion",
            requested_by="reviewer-42",
        )
        enqueue_connection.commit()
        assert completed.status == "completed"
        assert completed.payload == {"approved": True}
        with pytest.raises(HumanWaitIdempotencyConflictError):
            queue.complete_human_wait(
                task_id,
                "review",
                {"approved": False},
                idempotency_key="review-completion",
                requested_by="reviewer-42",
            )
        enqueue_connection.rollback()

        assert worker.run_once() is True
        assert handler_calls == 2
        assert worker_connection.execute(
            "SELECT state, current_attempt, result FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone() == ("succeeded", 1, {"decision": {"approved": True}})


def test_human_wait_rejects_changed_context_on_replay(database_url: str) -> None:
    prompt = "Approve?"
    conflicts: list[HumanWaitConflictError] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        queue = Queue(enqueue_connection)
        task_id = queue.enqueue("human.conflict", {})
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> object:
            try:
                return context.wait_for_human("review", {"prompt": prompt})
            except HumanWaitConflictError as error:
                conflicts.append(error)
                return {"conflict": True}

        worker = Worker(worker_pool, worker_name="python-human-conflict-worker").handle(
            "human.conflict", handle
        )
        assert worker.run_once() is True
        queue.complete_human_wait(
            task_id,
            "review",
            {"approved": True},
            idempotency_key="human-conflict-completion",
            requested_by="reviewer",
        )
        enqueue_connection.commit()

        prompt = "Reject?"
        assert worker.run_once() is True
        assert len(conflicts) == 1
        assert conflicts[0].task_id == task_id


def test_signal_wait_uses_the_shorter_caller_timeout(database_url: str) -> None:
    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue("signal.timeout", {})
        enqueue_connection.commit()
        worker = Worker(
            worker_pool,
            worker_name="python-signal-timeout-worker",
            maintenance_interval_ms=100,
        ).handle(
            "signal.timeout",
            lambda _payload, context: context.wait_for_signal("approval", timeout_ms=40),
        )

        assert worker.run_once() is True
        timeout_ms = worker_connection.execute(
            "SELECT extract(epoch FROM timeout_at - created_at) * 1000 "
            "FROM workhorse.task_signal_wait WHERE task_id = %s AND signal_name = 'approval'",
            (task_id,),
        ).fetchone()
        assert timeout_ms is not None
        assert float(timeout_ms[0]) == pytest.approx(40, abs=5)

        # The next tick, not the dispatch pass, settles the elapsed wait.
        sleep(0.1)
        assert worker.run_once() is False
        assert worker_connection.execute(
            "SELECT state, error->>'name' FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone() == ("failed", "DeadlineExceeded")


def test_signal_wait_uses_an_earlier_task_deadline(database_url: str) -> None:
    # PostgreSQL keeps a task out of a claim after its deadline. Thus the deadline must be far
    # enough away that a loaded host claims the task first. The wait timeout is longer still. The
    # enqueue keeps whole milliseconds, so the deadline has no smaller part.
    later = datetime.now(UTC) + timedelta(seconds=60)
    deadline = later.replace(microsecond=later.microsecond // 1000 * 1000)

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue(
            "signal.deadline",
            {},
            EnqueueOptions(deadline=deadline),
        )
        enqueue_connection.commit()
        worker = Worker(worker_pool, worker_name="python-signal-deadline-worker").handle(
            "signal.deadline",
            lambda _payload, context: context.wait_for_signal("approval", timeout_ms=600_000),
        )

        assert worker.run_once() is True, "the worker did not claim the task before its deadline"
        # The wait also writes its end into the runtime deadline, so both must equal the enqueued
        # deadline. A comparison of the two values only would pass for any wait timeout.
        assert worker_connection.execute(
            "SELECT signal.timeout_at, runtime.deadline_at "
            "FROM workhorse.task_signal_wait signal "
            "JOIN workhorse.task_runtime runtime ON runtime.task_id = signal.task_id "
            "WHERE signal.task_id = %s AND signal.signal_name = 'approval'",
            (task_id,),
        ).fetchone() == (deadline, deadline), "the signal wait does not end at the task deadline"


def test_signal_payload_limit_counts_utf8_json_bytes(database_url: str) -> None:
    payload = {"text": "🙂" * 6_000}

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        queue = Queue(enqueue_connection)
        task_id = queue.enqueue("signal.unicode", {})
        enqueue_connection.commit()
        worker = Worker(worker_pool, worker_name="python-signal-unicode-worker").handle(
            "signal.unicode", lambda _payload, context: context.wait_for_signal("content")
        )

        assert worker.run_once() is True
        delivered = queue.send_signal(
            task_id,
            "content",
            payload,
            idempotency_key="unicode-content",
            requested_by="content-service",
        )
        assert delivered.status == "delivered"
        assert delivered.payload == payload


def test_signal_wait_rejects_a_stale_fence_with_its_specific_error(database_url: str) -> None:
    observed: list[SignalWaitLeaseLostError] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
        psycopg.connect(database_url, autocommit=True) as competing_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue("signal.stale", {})
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> dict[str, bool]:
            assert competing_connection.execute(
                "SELECT workhorse.complete_v1(%s, %s, %s, %s)",
                (task_id, worker.worker_id, context.task.fence_token, "{}"),
            ).fetchone() == (True,)
            try:
                context.wait_for_signal("too-late")
            except SignalWaitLeaseLostError as error:
                observed.append(error)
            return {"ignored": True}

        worker = Worker(worker_pool, worker_name="python-signal-stale-worker").handle(
            "signal.stale", handle
        )
        assert worker.run_once() is True
        assert len(observed) == 1
        assert observed[0].task_id == task_id


class _BlockingWaitCursor:
    def __init__(self, cursor: object, reached: Event, release: Event) -> None:
        self._cursor = cursor
        self._reached = reached
        self._release = release

    @property
    def description(self) -> object:
        return self._cursor.description  # type: ignore[union-attr]

    def __enter__(self) -> _BlockingWaitCursor:
        self._cursor.__enter__()  # type: ignore[union-attr]
        return self

    def __exit__(self, *args: object) -> object:
        return self._cursor.__exit__(*args)  # type: ignore[union-attr]

    def execute(self, query: str, parameters: Sequence[object] = ()) -> object:
        result = self._cursor.execute(query, parameters)  # type: ignore[union-attr]
        if "wait_for_signal_v1" in query:
            self._reached.set()
            assert self._release.wait(timeout=5)
        return result

    def fetchall(self) -> object:
        return self._cursor.fetchall()  # type: ignore[union-attr]


class _BlockingWaitConnection:
    autocommit = True

    def __init__(self, connection: object, reached: Event, release: Event) -> None:
        self._connection = connection
        self._reached = reached
        self._release = release

    def cursor(self, *, row_factory: Any = None) -> _BlockingWaitCursor:
        return _BlockingWaitCursor(
            self._connection.cursor(row_factory=row_factory),  # type: ignore[union-attr]
            self._reached,
            self._release,
        )


def test_concurrent_same_name_signal_waits_coalesce(database_url: str, worker_pool) -> None:
    wait_query_reached = Event()
    release_wait_query = Event()

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue("signal.concurrent", {})
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> None:
            errors: list[BaseException] = []

            def wait() -> None:
                try:
                    context.wait_for_signal("approval")
                except BaseException as error:
                    errors.append(error)

            first = Thread(target=wait)
            second = Thread(target=wait)
            first.start()
            assert wait_query_reached.wait(timeout=5)
            second.start()
            sleep(0.02)
            release_wait_query.set()
            first.join(timeout=5)
            second.join(timeout=5)
            assert len(errors) == 2

        worker = Worker(
            worker_pool,
            worker_name="python-signal-coalesce-worker",
            _executor=SyncExecutor(
                _BlockingWaitConnection(worker_connection, wait_query_reached, release_wait_query)
            ),
        ).handle("signal.concurrent", handle)

        assert worker.run_once() is True
        assert worker_connection.execute(
            "SELECT count(*) FROM workhorse.task_event "
            "WHERE task_id = %s AND event_type = 'signal_rejected'",
            (task_id,),
        ).fetchone() == (0,)
