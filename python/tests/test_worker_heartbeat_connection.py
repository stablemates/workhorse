from __future__ import annotations
# ruff: noqa


import asyncio
import sys
import traceback
from threading import Event, Lock, Thread, current_thread, enumerate as threads
from time import monotonic, sleep
from typing import Any

import asyncpg
import psycopg
import pytest

from workhorse import (
    AsyncHandlerContext,
    AsyncWorker,
    EnqueueOptions,
    HandlerContext,
    Queue,
    StaleLeaseError,
    Worker,
)
import workhorse.worker as worker_module
from workhorse._drivers import SyncExecutor

worker_pool: Any

pytestmark = pytest.mark.integration

# The acceptance scenario: a handler's checkpoint statement is held for ten seconds.
CHECKPOINT_HOLD_SECONDS = 10
HEARTBEAT_MS = 1_000
# A round whose COMMIT ends after the round bound renews nothing. A 3 s lease outlives only one such
# round, and a loaded host can delay two COMMITs in sequence. So both tests use a lease that outlives
# the hold. They wait for the renewals while the checkpoint is held.
HELD_LEASE_MS = 30_000
RENEWALS_DURING_HOLD = 3


class StatementLog:
    """Record each statement a connection sends to PostgreSQL, with the time it was sent."""

    def __init__(self) -> None:
        self._lock = Lock()
        self.entries: list[tuple[float, str]] = []

    def record(self, statement: object) -> None:
        with self._lock:
            self.entries.append((monotonic(), str(statement)))

    def statements(self) -> list[str]:
        with self._lock:
            return [statement for _, statement in self.entries]

    def times(self, fragment: str) -> list[float]:
        with self._lock:
            return [at for at, statement in self.entries if fragment in statement]

    def cursor_factory(self) -> type[psycopg.Cursor[Any]]:
        log = self

        class LoggedCursor(psycopg.Cursor[Any]):
            def execute(self, query: Any, params: Any = None, **kwargs: Any) -> Any:
                log.record(query)
                return super().execute(query, params, **kwargs)

        return LoggedCursor


# A connection that the test opens stops waiting for PostgreSQL after these bounds. A lock that
# another session holds then fails the test in seconds. The worker's own connections keep the
# settings that the worker gives them.
TEST_CONNECTION_OPTIONS = "-c statement_timeout=30s -c lock_timeout=30s"


def connect(database_url: str, **kwargs: Any) -> psycopg.Connection[Any]:
    return psycopg.connect(
        database_url, connect_timeout=10, options=TEST_CONNECTION_OPTIONS, **kwargs
    )


def stall_report(database_url: str) -> str:
    """Describe what the worker waits for: the sessions of the test database and each thread."""
    lines: list[str] = []
    try:
        with connect(database_url, autocommit=True) as observer:
            rows = observer.execute(
                "SELECT pid, state, wait_event_type, wait_event, pg_blocking_pids(pid), "
                "left(query, 160) FROM pg_stat_activity "
                "WHERE datname = current_database() AND pid <> pg_backend_pid()"
            ).fetchall()
        lines.extend(f"session {row}" for row in rows)
    except psycopg.Error as error:
        lines.append(f"pg_stat_activity was not read: {error!r}")
    frames = sys._current_frames()
    for thread in threads():
        frame = frames.get(thread.ident or 0)
        if frame is not None and thread is not current_thread():
            stack = "".join(traceback.format_stack(frame)[-8:])
            lines.append(f"thread {thread.name}:\n{stack}")
    return "\n".join(lines)


def wait_for_start(started: Event, database_url: str) -> None:
    """Wait for a handler to start. If it does not start in 30 s, report what the worker waits for."""
    if not started.wait(30):
        pytest.fail(f"the handler did not start within 30 s\n{stall_report(database_url)}")


def join_run(run: Thread) -> None:
    """Wait 30 s for a `run_once` thread that the test released, and check that it returned.

    Call it in `finally`, so the check also runs after a failure. A failure here keeps the earlier
    one as its context.
    """
    run.join(30)
    assert not run.is_alive(), "run_once did not return within 30 s after the test released it"


def enqueue(database_url: str, task_type: str, queue: str) -> str:
    with connect(database_url) as connection:
        task_id = Queue(connection, default_queue=queue).enqueue(
            task_type, {}, EnqueueOptions(max_attempts=1)
        )
        connection.commit()
    return task_id


def outcome(database_url: str, task_id: str) -> tuple[Any, ...] | None:
    with connect(database_url, autocommit=True) as observer:
        return observer.execute(
            "SELECT state FROM workhorse.task_outcome WHERE task_id = %s", (task_id,)
        ).fetchone()


class CheckpointHold:
    """Block every checkpoint statement for the hold, starting once the handler runs."""

    def __init__(self, database_url: str) -> None:
        self.handler_running = Event()
        self.lock_held = Event()
        self.held_from = 0.0
        self._thread = Thread(target=self._hold, args=(database_url,))
        self._thread.start()

    def _hold(self, database_url: str) -> None:
        if not self.handler_running.wait(30):
            return
        with connect(database_url) as blocker:
            blocker.execute("LOCK TABLE workhorse.task_checkpoint IN ACCESS EXCLUSIVE MODE")
            self.held_from = monotonic()
            self.lock_held.set()
            sleep(CHECKPOINT_HOLD_SECONDS)
            blocker.rollback()

    def enter(self) -> None:
        """Called by the handler: wait for the lock so its checkpoint statement blocks."""
        self.handler_running.set()
        assert self.lock_held.wait(30), "the checkpoint hold did not take the lock"

    def join(self) -> None:
        self._thread.join(CHECKPOINT_HOLD_SECONDS + 30)
        assert not self._thread.is_alive(), "the checkpoint hold did not end"


class RenewalObserver:
    """Count the lease renewals that the heartbeat makes while the checkpoint is held.

    A thread polls `workhorse.task_runtime`. It stops after `RENEWALS_DURING_HOLD` renewals, at the
    end of the hold, when the task has finished, or when the test stops it.
    """

    def __init__(self, database_url: str, task_id: str, hold: CheckpointHold) -> None:
        self.renewed_at: list[float] = []
        self._database_url = database_url
        self._task_id = task_id
        self._hold = hold
        self._stop = Event()
        self._errors: list[BaseException] = []
        self._thread = Thread(target=self._run)
        self._thread.start()

    def _current_expiry(self) -> Any:
        """Read the lease expiry, or None after the task finished."""
        with connect(self._database_url, autocommit=True) as observer:
            row = observer.execute(
                "SELECT expires_at FROM workhorse.task_runtime WHERE task_id = %s", (self._task_id,)
            ).fetchone()
        return None if row is None else row[0]

    def _run(self) -> None:
        try:
            self._observe()
        except BaseException as error:
            self._errors.append(error)

    def _observe(self) -> None:
        while not self._hold.lock_held.wait(0.05):
            if self._stop.is_set():
                return
        held_until = self._hold.held_from + CHECKPOINT_HOLD_SECONDS
        expiry = self._current_expiry()
        while expiry is not None and len(self.renewed_at) < RENEWALS_DURING_HOLD:
            if self._stop.is_set():
                return
            current = self._current_expiry()
            # A read that ends after the hold counts nothing, also when the task has finished.
            if current is None or monotonic() >= held_until:
                return
            if current > expiry:
                expiry = current
                self.renewed_at.append(monotonic())
            sleep(0.02)

    def finish(self, *, stop: bool = False) -> None:
        """Wait for the observer, and raise its error. With `stop`, end it within one poll first.

        The observer must end before the scratch database goes.
        """
        if stop:
            self._stop.set()
        self._thread.join(CHECKPOINT_HOLD_SECONDS + 30)
        assert not self._thread.is_alive(), "the renewal observer did not end"
        if self._errors:
            raise self._errors[0]

    def assert_renewed(self) -> None:
        assert len(self.renewed_at) == RENEWALS_DURING_HOLD, (
            f"the heartbeat renewed the lease {len(self.renewed_at)} times while the checkpoint "
            f"was held, not {RENEWALS_DURING_HOLD}"
        )


def assert_the_handler_resumed(
    database_url: str, task_id: str, handler_resumed_at: list[float]
) -> None:
    if not handler_resumed_at:
        with connect(database_url, autocommit=True) as observer:
            settled = observer.execute(
                "SELECT state, error FROM workhorse.task_outcome WHERE task_id = %s", (task_id,)
            ).fetchone()
        pytest.fail(f"the handler did not resume after the held checkpoint; outcome {settled}")


@pytest.mark.slow
def test_a_held_checkpoint_does_not_delay_heartbeats(database_url: str) -> None:
    task_id = enqueue(database_url, "checkpoint.held", "heartbeat-connection")
    heartbeat_log = StatementLog()
    hold = CheckpointHold(database_url)
    handler_resumed_at: list[float] = []

    def handler(_payload: Any, context: HandlerContext) -> dict[str, bool]:
        hold.enter()
        context.checkpoint("held", lambda: {"held": True})
        handler_resumed_at.append(monotonic())
        return {"ok": True}

    def heartbeat_executor() -> tuple[SyncExecutor, Any]:
        lease = worker_pool.connection()
        connection = lease.__enter__()

        class LoggedConnection:
            def cursor(self, *, row_factory: Any = None) -> Any:
                base = connection.cursor(row_factory=row_factory)

                class LoggedCursor:
                    @property
                    def description(self) -> Any:
                        return base.description

                    def __enter__(self) -> Any:
                        base.__enter__()
                        return self

                    def __exit__(self, *args: object) -> Any:
                        return base.__exit__(*args)

                    def execute(self, query: Any, params: Any = None) -> Any:
                        heartbeat_log.record(query)
                        return base.execute(query, params)

                    def fetchall(self) -> Any:
                        return base.fetchall()

                return LoggedCursor()

        def close() -> None:
            lease.__exit__(None, None, None)

        return SyncExecutor(LoggedConnection()), close

    renewals = RenewalObserver(database_url, task_id, hold)
    try:
        with psycopg.connect(database_url, autocommit=True) as worker_connection:
            worker = Worker(
                worker_pool,
                queue="heartbeat-connection",
                worker_name="python-heartbeat-connection",
                lease_ms=HELD_LEASE_MS,
                heartbeat_ms=HEARTBEAT_MS,
                _executor=SyncExecutor(worker_connection),
                _heartbeat_executor_factory=heartbeat_executor,
            ).handle("checkpoint.held", handler)
            assert worker.run_once() is True
            hold.join()
            renewals.finish()
    finally:
        renewals.finish(stop=True)

    assert_the_handler_resumed(database_url, task_id, handler_resumed_at)
    # The reserved heartbeat connection renewed the lease while the checkpoint statement waited
    # for the lock.
    renewals.assert_renewed()
    # The checkpoint statement stayed blocked for the hold.
    assert handler_resumed_at[0] - hold.held_from >= CHECKPOINT_HOLD_SECONDS - 1
    assert outcome(database_url, task_id) == ("succeeded",)


@pytest.mark.slow
@pytest.mark.asyncio
async def test_a_held_async_checkpoint_does_not_delay_heartbeats(
    database_url: str, asyncpg_pool
) -> None:
    task_id = enqueue(database_url, "checkpoint.held.async", "heartbeat-connection-async")
    heartbeat_log = StatementLog()
    hold = CheckpointHold(database_url)
    handler_resumed_at: list[float] = []

    async def handler(_payload: Any, context: AsyncHandlerContext) -> dict[str, bool]:
        async def operation() -> dict[str, bool]:
            return {"held": True}

        await asyncio.to_thread(hold.enter)
        await context.checkpoint("held", operation)
        handler_resumed_at.append(monotonic())
        return {"ok": True}

    class LoggedConnection:
        """Forward an asyncpg connection and log each heartbeat statement."""

        def __init__(self, connection: asyncpg.Connection) -> None:
            self._connection = connection

        async def fetch(self, sql: str, *parameters: object) -> Any:
            heartbeat_log.record(sql)
            return await self._connection.fetch(sql, *parameters)

        # A heartbeat round prepares its statements and sends BEGIN and COMMIT as simple queries.
        async def prepare(self, sql: str) -> Any:
            heartbeat_log.record(sql)
            return await self._connection.prepare(sql)

        async def execute(self, sql: str, *parameters: object) -> str:
            heartbeat_log.record(sql)
            return str(await self._connection.execute(sql, *parameters))

        def is_in_transaction(self) -> bool:
            return bool(self._connection.is_in_transaction())

        async def close(self) -> None:
            await self._connection.close()

    class LoggedPool:
        def get_max_size(self) -> int:
            return asyncpg_pool.get_max_size()

        async def acquire(self, *, timeout: float | None = None) -> LoggedConnection:
            return LoggedConnection(await asyncpg_pool.acquire(timeout=timeout))

        async def release(self, connection: LoggedConnection) -> None:
            await asyncpg_pool.release(connection._connection)

    logged_pool = LoggedPool()
    renewals = RenewalObserver(database_url, task_id, hold)
    worker = AsyncWorker.from_asyncpg(
        logged_pool,
        queue="heartbeat-connection-async",
        worker_name="python-async-heartbeat-connection",
        lease_ms=HELD_LEASE_MS,
        heartbeat_ms=HEARTBEAT_MS,
    ).handle("checkpoint.held.async", handler)
    try:
        assert await worker.run_once() is True
        await asyncio.to_thread(hold.join)
        await asyncio.to_thread(renewals.finish)
    finally:
        worker.stop()
        await asyncio.to_thread(renewals.finish, stop=True)

    assert_the_handler_resumed(database_url, task_id, handler_resumed_at)
    # The heartbeat renewed the lease while the checkpoint statement waited for the lock.
    renewals.assert_renewed()
    # The checkpoint statement stayed blocked for the hold.
    assert handler_resumed_at[0] - hold.held_from >= CHECKPOINT_HOLD_SECONDS - 1
    assert outcome(database_url, task_id) == ("succeeded",)


def test_a_dispatch_pass_leaves_promotion_and_recovery_to_the_tick(
    database_url: str, async_psycopg_pool, asyncpg_pool
) -> None:
    log = StatementLog()
    with psycopg.connect(
        database_url, autocommit=True, cursor_factory=log.cursor_factory()
    ) as worker_connection:
        worker = Worker(
            worker_pool,
            queue="dispatch-pass",
            worker_name="python-dispatch-pass",
            maintenance_interval_ms=3_600_000,
            registry_interval_ms=0,
            _executor=SyncExecutor(worker_connection),
        ).handle("dispatch.pass", lambda _payload, _context: {"ok": True})
        worker.run_once()
        assert any("tick_v1" in statement for statement in log.statements())

        enqueue(database_url, "dispatch.pass", "dispatch-pass")
        before = len(log.statements())
        assert worker.run_once() is True
        dispatch_pass = log.statements()[before:]

    assert any("claim_many_v2" in statement for statement in dispatch_pass)
    for statement in dispatch_pass:
        assert "promote_v1" not in statement, dispatch_pass
        assert "recover_expired" not in statement, dispatch_pass


# A failing round must not end an attempt, so these leases outlive the whole test.
RETRY_LEASE_MS = 30_000
# 100 ms is the smallest supported heartbeat interval.
RETRY_HEARTBEAT_MS = 100
# The watchdog lease is short enough to lapse inside the test, and long enough for several rounds.
WATCHDOG_LEASE_MS = 1_000
WATCHDOG_HEARTBEAT_MS = 100


def lease_expiry(database_url: str, task_id: str) -> Any:
    """Read the lease PostgreSQL granted the claiming worker."""
    with connect(database_url, autocommit=True) as observer:
        row = observer.execute(
            "SELECT expires_at FROM workhorse.task_runtime WHERE task_id = %s", (task_id,)
        ).fetchone()
    assert row is not None and row[0] is not None, "claimed task has no lease expiry"
    return row[0]


def wait_for_lease_renewal(database_url: str, task_id: str, previous: Any) -> Any:
    deadline = monotonic() + 10
    while monotonic() < deadline:
        current = lease_expiry(database_url, task_id)
        if current > previous:
            return current
        sleep(0.02)
    raise AssertionError("no round renewed the lease")


class FailingHeartbeatExecutor:
    """Wrap the reserved heartbeat executor and fail the rounds the test names."""

    def __init__(self, executor: SyncExecutor, failing: Any, failed: Event) -> None:
        self._executor = executor
        self._failing = failing
        self._failed = failed

    def rows(self, statement: Any, parameters: Any = ()) -> Any:
        # The round also sends its transaction settings through rows; only the heartbeat fails.
        if "heartbeat_many_v2" in statement.psycopg and self._failing():
            self._failed.set()
            raise RuntimeError("heartbeat round failed")
        return self._executor.rows(statement, parameters)

    def command(self, statement: Any, parameters: Any = ()) -> None:
        self._executor.command(statement, parameters)


def heartbeat_executor_factory(failing: Any, failed: Event) -> Any:
    """Reserve a pooled connection per round, as the worker's own factory does."""

    def open_executor() -> tuple[Any, Any]:
        lease = worker_pool.connection()
        connection = lease.__enter__()

        def close() -> None:
            lease.__exit__(None, None, None)

        return FailingHeartbeatExecutor(SyncExecutor(connection), failing, failed), close

    return open_executor


def test_a_failed_heartbeat_round_leaves_tasks_running_and_the_next_round_renews(
    database_url: str,
) -> None:
    task_id = enqueue(database_url, "heartbeat.retry", "heartbeat-retry")
    started = Event()
    release = Event()
    failed = Event()
    cancelled: list[bool] = []
    rounds = Lock()
    round_count = 0

    def failing() -> bool:
        nonlocal round_count
        with rounds:
            round_count += 1
            # The first round renews, so the test sees a working heartbeat before it breaks one.
            return round_count == 2

    def handler(_payload: Any, context: HandlerContext) -> dict[str, bool]:
        started.set()
        while not release.wait(0.02):
            if context.cancellation.cancelled:
                cancelled.append(True)
                break
        return {"ok": True}

    worker = Worker(
        worker_pool,
        queue="heartbeat-retry",
        worker_name="python-heartbeat-retry",
        lease_ms=RETRY_LEASE_MS,
        heartbeat_ms=RETRY_HEARTBEAT_MS,
        _heartbeat_executor_factory=heartbeat_executor_factory(failing, failed),
    ).handle("heartbeat.retry", handler)

    processed: list[bool] = []
    run = Thread(target=lambda: processed.append(worker.run_once()))
    run.start()
    try:
        wait_for_start(started, database_url)
        claimed = lease_expiry(database_url, task_id)
        renewed = wait_for_lease_renewal(database_url, task_id, claimed)
        assert failed.wait(30)
        # The round after the failure renews the lease, and no attempt was cancelled by the failure.
        wait_for_lease_renewal(database_url, task_id, renewed)
        assert cancelled == []
    finally:
        release.set()
        join_run(run)

    assert processed == [True]
    assert cancelled == []
    assert outcome(database_url, task_id) == ("succeeded",)


def test_a_handler_is_aborted_when_no_heartbeat_is_accepted_within_the_lease(
    database_url: str,
) -> None:
    enqueue(database_url, "heartbeat.watchdog", "heartbeat-watchdog")
    started = Event()
    failed = Event()
    cancelled_after: list[float] = []

    def handler(_payload: Any, context: HandlerContext) -> dict[str, bool]:
        started.set()
        claimed_at = monotonic()
        while not context.cancellation.cancelled:
            sleep(0.02)
            assert monotonic() - claimed_at < 30, "the watchdog never aborted the handler"
        cancelled_after.append(monotonic() - claimed_at)
        return {"ok": True}

    log = StatementLog()
    with psycopg.connect(
        database_url, autocommit=True, cursor_factory=log.cursor_factory()
    ) as worker_connection:
        worker = Worker(
            worker_pool,
            queue="heartbeat-watchdog",
            worker_name="python-heartbeat-watchdog",
            lease_ms=WATCHDOG_LEASE_MS,
            heartbeat_ms=WATCHDOG_HEARTBEAT_MS,
            _executor=SyncExecutor(worker_connection),
            # Every round fails, so no heartbeat is ever accepted.
            _heartbeat_executor_factory=heartbeat_executor_factory(lambda: True, failed),
        ).handle("heartbeat.watchdog", handler)

        processed: list[bool] = []
        run = Thread(target=lambda: processed.append(worker.run_once()))
        run.start()
        wait_for_start(started, database_url)
        run.join(60)
        assert not run.is_alive()

    assert processed == [True]
    assert cancelled_after, "the watchdog never aborted the handler"
    # The watchdog measures one lease from the claim request, not from the first failed round.
    assert cancelled_after[0] >= WATCHDOG_LEASE_MS / 1000 - 0.3
    assert cancelled_after[0] <= 3 * WATCHDOG_LEASE_MS / 1000
    # The attempt recorded a lost lease, so the worker settled nothing through fail_v1. The task
    # returns through lease recovery instead.
    assert not any("fail_v2" in statement for statement in log.statements()), log.statements()


# The first round leaves at about 0.5 s, and the local window from the claim ends at about 1 s. The
# answer arrives at about 1.25 s, while the lease that PostgreSQL renewed still runs to about 1.5 s,
# so only the local check can end the attempt.
LATE_ANSWER_LEASE_MS = 1_000
LATE_ANSWER_HEARTBEAT_MS = 500


def test_an_accepted_answer_after_the_lease_window_ended_does_not_renew_it(
    database_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A late answer cannot open a window that ended, even while the watchdog thread is delayed.

    The first round's answer arrives after the local lease window ended. The watchdog thread is
    held, so only the heartbeat thread can see the ended window. It must not renew, and the
    attempt must end with lease loss before the watchdog runs.
    """
    enqueue(database_url, "heartbeat.late-answer", "heartbeat-late-answer")
    watchdog_release = Event()
    started = Event()
    reasons: list[BaseException | None] = []
    cancelled_while_watchdog_held: list[bool] = []
    original_earliest = worker_module._earliest_expiration

    def held_watchdog(task: Any) -> Any:
        # The watchdog thread reads the expiration first, so this holds it before its first check.
        assert watchdog_release.wait(30)
        return original_earliest(task)

    monkeypatch.setattr(worker_module, "_earliest_expiration", held_watchdog)

    def handler(_payload: Any, context: HandlerContext) -> dict[str, bool]:
        started.set()
        assert context.cancellation.wait(timeout=5), "the late answer did not end the attempt"
        cancelled_while_watchdog_held.append(not watchdog_release.is_set())
        reasons.append(context.cancellation.reason)
        watchdog_release.set()
        return {"ok": True}

    worker = Worker(
        worker_pool,
        queue="heartbeat-late-answer",
        worker_name="python-heartbeat-late-answer",
        lease_ms=LATE_ANSWER_LEASE_MS,
        heartbeat_ms=LATE_ANSWER_HEARTBEAT_MS,
    ).handle("heartbeat.late-answer", handler)
    original_rows = worker._heartbeat_rows
    answered: list[list[str]] = []

    def late_rows(parameters: Any, deadline: float) -> Any:
        rows = original_rows(parameters, deadline)
        if not answered:
            # PostgreSQL renewed the lease, but the answer arrives after the local window ended.
            sleep(0.75)
        answered.append([str(row["status"]) for row in rows])
        return rows

    worker._heartbeat_rows = late_rows  # type: ignore[method-assign]
    processed: list[bool] = []
    run = Thread(target=lambda: processed.append(worker.run_once()))
    run.start()
    try:
        wait_for_start(started, database_url)
        run.join(30)
    finally:
        watchdog_release.set()
        join_run(run)

    assert processed == [True]
    assert answered[0] == ["accepted"]
    assert cancelled_while_watchdog_held == [True]
    assert len(reasons) == 1 and isinstance(reasons[0], StaleLeaseError)


# PostgreSQL may end the reserved heartbeat connection while the worker idles between tasks. The
# lease outlives the whole test, so only a lost reconnect could end an attempt. The round bound of
# this interval, 375 ms, keeps most rounds within it on a loaded host.
TERMINATION_LEASE_MS = 10_000
TERMINATION_HEARTBEAT_MS = 500
# The tasks the test runs at most before the idle worker holds a connection that it can identify.
RESERVATION_ATTEMPTS = 5


class BlockingTask:
    """A handler gate: the handler reports that it runs, then blocks until the test releases it."""

    def __init__(self) -> None:
        self.started = Event()
        self.started_at = 0.0
        self.release = Event()
        self.cancelled = False
        self.reason: BaseException | None = None

    def reset(self) -> None:
        """Block the next task too. Call it only while no task of this gate runs."""
        self.started.clear()
        self.release.clear()

    def handler(self, _payload: Any, context: HandlerContext) -> dict[str, bool]:
        self.started_at = monotonic()
        self.started.set()
        while not self.release.wait(0.02):
            if context.cancellation.cancelled:
                self.cancelled = True
                self.reason = context.cancellation.reason
                break
        return {"ok": True}

    async def async_handler(self, _payload: Any, context: AsyncHandlerContext) -> dict[str, bool]:
        self.started_at = monotonic()
        self.started.set()
        while not self.release.is_set():
            if context.cancellation.cancelled:
                self.cancelled = True
                self.reason = context.cancellation.reason
                break
            await asyncio.sleep(0.02)
        return {"ok": True}


def heartbeat_backends(database_url: str) -> list[tuple[int, str, str]]:
    """List the backends whose latest statement was part of a heartbeat round, excluding the
    observer, with their state and latest statement.

    A round ends with the COMMIT of its transaction, and no other worker statement sends one.
    """
    with connect(database_url, autocommit=True) as observer:
        rows = observer.execute(
            "SELECT pid, state, query FROM pg_stat_activity WHERE datname = current_database() "
            "AND pid <> pg_backend_pid() "
            "AND (query LIKE '%workhorse.heartbeat_many_v2%' OR query = 'COMMIT')"
        ).fetchall()
    return [(int(row[0]), str(row[1]), str(row[2])) for row in rows]


def wait_for_heartbeat_backend(database_url: str, other_than: int | None = None) -> int:
    """Wait for a heartbeat round on a backend other than `other_than`, and return that backend.

    Under load, a round can pass its bound. The worker then replaces the connection (ADR 0071),
    so for a short time two backends can show a heartbeat round.
    """
    deadline = monotonic() + 10
    while monotonic() < deadline:
        pids = [
            pid for pid, _state, _query in heartbeat_backends(database_url) if pid != other_than
        ]
        if pids:
            return pids[0]
        sleep(0.02)
    raise AssertionError("no backend ran a heartbeat round")


def wait_for_outcome(database_url: str, task_id: str) -> Any:
    deadline = monotonic() + 10
    while monotonic() < deadline:
        row = outcome(database_url, task_id)
        if row is not None:
            return row
        sleep(0.02)
    raise AssertionError("the task never settled")


class RoundsInFlight:
    """Count the heartbeat rounds of one worker core that still run.

    Each round runs on its own thread. A round that passed its deadline can still hold its
    connection after the reservation stopped counting it, so only this count shows its end.
    """

    def __init__(self, core: Worker) -> None:
        self._lock = Lock()
        self._running = 0
        run_round = core._run_heartbeat_round

        def counted(heartbeat_round: Any, reservation: Any) -> None:
            with self._lock:
                self._running += 1
            try:
                run_round(heartbeat_round, reservation)
            finally:
                with self._lock:
                    self._running -= 1

        core._run_heartbeat_round = counted  # type: ignore[method-assign]

    def running(self) -> int:
        with self._lock:
            return self._running


def held_heartbeat_connection(core: Worker, rounds: RoundsInFlight) -> object:
    """Wait until no heartbeat round of `core` runs, and return the connection its reservation holds.

    The heartbeat thread ends only between rounds, once no lease is left, and `rounds` shows that
    no round thread still runs. The reservation is then settled when it holds one idle connection,
    lends none, and opens or closes none.
    """
    reservation = core._reservation
    assert reservation is not None
    deadline = monotonic() + 10
    while monotonic() < deadline:
        with core._heartbeat_lock:
            rounds_ended = core._heartbeat_thread is None and rounds.running() == 0
        with reservation._condition:
            held = reservation._idle
            if (
                rounds_ended
                and held is not None
                and reservation._lent is None
                and reservation._acquirer is None
                and not reservation._disposing
            ):
                return held
        sleep(0.02)
    raise AssertionError("the heartbeat reservation never settled")


def reserve_an_identified_heartbeat_connection(
    database_url: str,
    core: Worker,
    rounds: RoundsInFlight,
    queue: str,
    task_type: str,
    before: BlockingTask,
) -> tuple[int, object]:
    """Run tasks until the idle worker holds a connection whose last round ended.

    Return the backend of that connection and the connection the reservation holds. The worker
    sends no round while it is idle, so the connection that ended the last round of a task is the
    one it holds. Under load, a round can pass its bound, and the worker replaces its connection
    (ADR 0071). A replacement that ran no round yet is not visible, so the test then runs one more
    task.
    """
    backends: list[tuple[int, str, str]] = []
    for _attempt in range(RESERVATION_ATTEMPTS):
        before.reset()
        before_id = enqueue(database_url, f"{task_type}.before", queue)
        wait_for_start(before.started, database_url)
        # A renewal shows that a round of this task ended on the connection.
        wait_for_lease_renewal(database_url, before_id, lease_expiry(database_url, before_id))
        before.release.set()
        assert wait_for_outcome(database_url, before_id) == ("succeeded",)
        held = held_heartbeat_connection(core, rounds)
        backends = heartbeat_backends(database_url)
        # The same connection is still held after the read, so no round replaced it meanwhile.
        if (
            len(backends) == 1
            and backends[0][1:] == ("idle", "COMMIT")
            and held_heartbeat_connection(core, rounds) is held
        ):
            return backends[0][0], held
    raise AssertionError(f"the worker replaced its heartbeat connection in every task: {backends}")


def terminate_the_idle_heartbeat_connection(
    database_url: str,
    core: Worker,
    queue: str,
    task_type: str,
    before: BlockingTask,
    after: BlockingTask,
) -> None:
    """Drive tasks, end the reserved heartbeat backend while idle, then drive a second task.

    The worker runs no round before the first task, so the count covers every round of the test.
    """
    rounds = RoundsInFlight(core)
    # The idle worker still holds the reserved connection, so the termination hits it between rounds.
    reserved, held = reserve_an_identified_heartbeat_connection(
        database_url, core, rounds, queue, task_type, before
    )
    with connect(database_url, autocommit=True) as observer:
        terminated = observer.execute("SELECT pg_terminate_backend(%s)", (reserved,)).fetchone()
    assert terminated == (True,)
    sleep(0.1)

    after_id = enqueue(database_url, f"{task_type}.after", queue)
    wait_for_start(after.started, database_url)
    claimed = lease_expiry(database_url, after_id)
    # The first round finds the connection dead and discards it; a later round renews on a new one.
    replacement = wait_for_heartbeat_backend(database_url, other_than=reserved)
    assert replacement != reserved
    wait_for_lease_renewal(database_url, after_id, claimed)
    after.release.set()
    assert wait_for_outcome(database_url, after_id) == ("succeeded",)
    # The worker gave up the connection whose backend the test ended.
    assert held_heartbeat_connection(core, rounds) is not held
    assert before.cancelled is False
    assert after.cancelled is False


def test_a_terminated_idle_heartbeat_connection_is_replaced_on_the_next_round(
    database_url: str,
) -> None:
    """A dead reserved connection fails one round; the worker keeps running and reconnects.

    PostgreSQL can end the reserved heartbeat backend while the worker idles. The failure surfaces
    only when the next round runs, and that round counts as unknown under SM-808's rule.
    """
    queue = "heartbeat-terminated"
    before = BlockingTask()
    after = BlockingTask()
    worker = (
        Worker(
            worker_pool,
            queue=queue,
            worker_name="python-heartbeat-terminated",
            lease_ms=TERMINATION_LEASE_MS,
            heartbeat_ms=TERMINATION_HEARTBEAT_MS,
            poll_ms=50,
        )
        .handle("heartbeat.terminated.before", before.handler)
        .handle("heartbeat.terminated.after", after.handler)
    )
    errors: list[BaseException] = []

    def run() -> None:
        try:
            worker.run()
        except BaseException as error:
            errors.append(error)

    running = Thread(target=run)
    running.start()
    try:
        terminate_the_idle_heartbeat_connection(
            database_url, worker, queue, "heartbeat.terminated", before, after
        )
        assert running.is_alive()
    finally:
        before.release.set()
        after.release.set()
        worker.stop()
        running.join(30)

    assert not running.is_alive()
    assert errors == []


@pytest.mark.asyncio
@pytest.mark.parametrize("driver", ["psycopg", "asyncpg"])
async def test_a_terminated_idle_async_heartbeat_connection_is_replaced_on_the_next_round(
    database_url: str, driver: str, async_psycopg_pool, asyncpg_pool
) -> None:
    """The async worker's reserved connection recovers from the same termination as the sync one."""
    queue = f"heartbeat-terminated-{driver}"
    before = BlockingTask()
    after = BlockingTask()
    options: dict[str, Any] = {
        "queue": queue,
        "worker_name": f"python-async-heartbeat-terminated-{driver}",
        "lease_ms": TERMINATION_LEASE_MS,
        "heartbeat_ms": TERMINATION_HEARTBEAT_MS,
        "poll_ms": 50,
    }
    if driver == "psycopg":
        worker = AsyncWorker.from_psycopg(async_psycopg_pool, **options)
    else:
        worker = AsyncWorker.from_asyncpg(asyncpg_pool, **options)
    worker.handle("heartbeat.terminated.before", before.async_handler).handle(
        "heartbeat.terminated.after", after.async_handler
    )

    running = asyncio.create_task(worker.run())
    try:
        await asyncio.to_thread(
            terminate_the_idle_heartbeat_connection,
            database_url,
            worker._inner,
            queue,
            "heartbeat.terminated",
            before,
            after,
        )
        assert not running.done()
    finally:
        before.release.set()
        after.release.set()
        worker.stop()
        await asyncio.wait_for(running, timeout=30)


# SM-1442: a round on the dedicated connection has one deadline, and PostgreSQL ends its statement
# by that deadline. Before, a round that waited on a lock kept waiting until the lock was gone.
BOUND_HEARTBEAT_MS = 200


def lock_the_fast_tier_table(blocker: psycopg.Connection[Any]) -> None:
    """Open a transaction that makes every heartbeat statement wait until it commits.

    heartbeat_many_v2 skips a locked row and reports it busy, so a row lock no longer makes a round
    wait. The function always locks rows of workhorse.fast_task_runtime first, and that step needs a
    table lock that EXCLUSIVE mode refuses. The full-tier table stays free, so enqueue and claim of a
    full-tier task do not wait.
    """
    blocker.execute("LOCK TABLE workhorse.fast_task_runtime IN EXCLUSIVE MODE")


def active_heartbeats(observer: psycopg.Connection[Any]) -> list[float]:
    """The age in milliseconds of each active heartbeat statement in the test database."""
    rows = observer.execute(
        """SELECT extract(epoch FROM clock_timestamp() - query_start) * 1000
             FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'active'
              AND query LIKE '%%workhorse.heartbeat_many_v2%%'"""
    ).fetchall()
    return [float(row[0]) for row in rows]


def sample_heartbeats_while_locked(database_url: str) -> list[list[float]]:
    """Hold the fast-tier table lock for eight intervals, and sample the heartbeat statements."""
    samples: list[list[float]] = []
    with (
        connect(database_url) as blocker,
        connect(database_url, autocommit=True) as observer,
    ):
        lock_the_fast_tier_table(blocker)
        until = monotonic() + 8 * BOUND_HEARTBEAT_MS / 1000
        while monotonic() < until:
            samples.append(active_heartbeats(observer))
            sleep(0.02)
        blocker.commit()
    return samples


def assert_one_bounded_statement(samples: list[list[float]]) -> None:
    assert any(samples), "no heartbeat statement waited on the table lock"
    assert max(len(sample) for sample in samples) <= 1, samples
    # A statement ends by its round's deadline. The slack allows for a slow host, and stays far
    # below the 1.6 s that the lock was held.
    assert max(age for sample in samples for age in sample) < 5 * BOUND_HEARTBEAT_MS, samples


def test_a_heartbeat_round_that_waits_on_a_lock_ends_on_the_server_by_its_deadline(
    database_url: str,
) -> None:
    task_id = enqueue(database_url, "heartbeat.bound", "heartbeat-bound")
    task = BlockingTask()
    worker = Worker(
        worker_pool,
        queue="heartbeat-bound",
        worker_name="python-heartbeat-bound",
        lease_ms=30_000,
        heartbeat_ms=BOUND_HEARTBEAT_MS,
    ).handle("heartbeat.bound", task.handler)
    processed: list[bool] = []
    run = Thread(target=lambda: processed.append(worker.run_once()))
    run.start()
    try:
        wait_for_start(task.started, database_url)
        samples = sample_heartbeats_while_locked(database_url)
    finally:
        task.release.set()
        join_run(run)

    assert_one_bounded_statement(samples)
    assert processed == [True]
    assert not task.cancelled
    assert outcome(database_url, task_id) == ("succeeded",)


@pytest.mark.asyncio
@pytest.mark.parametrize("driver", ["psycopg", "asyncpg"])
async def test_an_async_heartbeat_round_that_waits_on_a_lock_ends_on_the_server_by_its_deadline(
    database_url: str, driver: str, async_psycopg_pool, asyncpg_pool
) -> None:
    queue = f"heartbeat-bound-{driver}"
    task_id = enqueue(database_url, "heartbeat.bound", queue)
    task = BlockingTask()
    options: dict[str, Any] = {
        "queue": queue,
        "worker_name": f"python-async-heartbeat-bound-{driver}",
        "lease_ms": 30_000,
        "heartbeat_ms": BOUND_HEARTBEAT_MS,
    }
    if driver == "psycopg":
        worker = AsyncWorker.from_psycopg(async_psycopg_pool, **options)
    else:
        worker = AsyncWorker.from_asyncpg(asyncpg_pool, **options)
    worker.handle("heartbeat.bound", task.async_handler)
    run = asyncio.create_task(worker.run_once())
    try:
        await asyncio.to_thread(wait_for_start, task.started, database_url)
        samples = await asyncio.to_thread(sample_heartbeats_while_locked, database_url)
    finally:
        task.release.set()
        processed = await asyncio.wait_for(run, timeout=30)

    assert_one_bounded_statement(samples)
    assert processed is True
    assert not task.cancelled
    assert outcome(database_url, task_id) == ("succeeded",)


# The fixed schedule (SM-1444): a round falls due one interval after the previous round started, so
# one timed-out round does not move the next round toward the end of the lease. The lease is 2.3
# intervals, shorter than the default of 3. The table lock makes the first round end on the server at
# about 1.4 intervals. The fixed schedule sends the next round at 2 intervals, inside the lease. A
# schedule that waits one interval after the failed round ends sends it at about 2.4 intervals,
# after the lease.
#
# The lease starts when the claim leaves, so the claim, the start of the handler, and the second
# round must end in 0.3 intervals. The delays of a loaded host are absolute, so the interval is 4 s,
# which gives them 1.2 s. A trace of the TypeScript test ran at a 1-minute load of 46 on 32 cores.
# The delay from the claim to the handler was up to 654 ms, and the second round took up to 221 ms
# (SM-1479).
MARGIN_HEARTBEAT_MS = 4_000
MARGIN_LEASE_MS = 9_200


def heartbeats_reach(
    observer: psycopg.Connection[Any], blocker_pid: int, waits: bool, deadline: float
) -> bool:
    """Return whether a heartbeat statement waits on the lock of `blocker_pid` (`waits` true), or
    no statement waits on it (`waits` false). An answer after the monotonic time `deadline` does
    not count."""
    while True:
        row = observer.execute(
            "SELECT count(*) FROM pg_stat_activity WHERE %s = ANY(pg_blocking_pids(pid)) "
            "AND query LIKE '%%heartbeat_many%%'",
            (blocker_pid,),
        ).fetchone()
        assert row is not None
        if monotonic() > deadline:
            return False
        if (row[0] > 0) == waits:
            return True
        sleep(0.01)


class MarginTrace:
    """Record the claim, each heartbeat round, and the table lock of one margin test.

    The worker measures the lease from the moment its claim left, so the trace starts there.
    """

    def __init__(self, core: Worker) -> None:
        self.claims: list[float] = []
        self.rounds = RecordedRounds(core, failures=True)
        self.locked_at = 0.0
        self.unlocked_at = 0.0
        execute = core._execute_claimed_task

        def recorded(task: Any, claim_sent_at: float) -> None:
            self.claims.append(claim_sent_at)
            execute(task, claim_sent_at)

        core._execute_claimed_task = recorded  # type: ignore[method-assign]

    def describe(self, task: BlockingTask) -> str:
        """The trace in seconds after the claim left, for a failure message."""
        origin = self.claims[0] if self.claims else task.started_at
        rounds = ", ".join(
            f"{started - origin:.3f}-{ended - origin:.3f} {'/'.join(statuses)}"
            for started, ended, statuses in self.rounds.after(0)
        )
        return (
            f"handler at {task.started_at - origin:.3f} s, table lock "
            f"{self.locked_at - origin:.3f}-{self.unlocked_at - origin:.3f} s, rounds [{rounds}], "
            f"cancellation reason {task.reason!r}"
        )

    def assert_kept(self, task: BlockingTask) -> None:
        """Check that the attempt kept its lease. If not, tell a missed precondition from a lost
        margin."""
        if not task.cancelled:
            return
        later = self.rounds.after(1)
        if any(started < self.unlocked_at for started, _ended, _statuses in later):
            pytest.fail(
                "precondition not met: a later round started while the table lock was held: "
                + self.describe(task)
            )
        pytest.fail(f"the worker ended the attempt: {self.describe(task)}")


def time_out_one_round(database_url: str, task: BlockingTask, trace: MarginTrace) -> None:
    """Hold the table lock until the first round times out, then release the handler after the
    lease."""
    wait_for_start(task.started, database_url)
    started = monotonic()
    interval = MARGIN_HEARTBEAT_MS / 1000
    with (
        connect(database_url, autocommit=True) as observer,
        connect(database_url) as blocker,
    ):
        lock_the_fast_tier_table(blocker)
        trace.locked_at = monotonic()
        # The first round falls due one interval after the lease registered, just before the
        # handler started. A lock that comes later than half an interval can miss that round.
        held = monotonic() - started
        assert held <= interval / 2, (
            f"precondition not met: the table lock came {held:.3f} s after the handler started"
        )
        # Hold the lock until the first round waits on it and then stops. While the lock is held,
        # the statement stops only when its round times out. Then release the lock before the
        # second round.
        pid = blocker.info.backend_pid
        assert heartbeats_reach(observer, pid, True, started + 1.5 * interval), (
            "precondition not met: the first round did not wait on the table lock"
        )
        assert heartbeats_reach(observer, pid, False, started + 1.9 * interval), (
            "precondition not met: the first round did not time out"
        )
        blocker.commit()
        trace.unlocked_at = monotonic()
        released = trace.unlocked_at - started
        assert released <= 1.9 * interval, (
            f"precondition not met: the table lock ended {released:.3f} s after the handler started"
        )
    # Run past the end of the lease from the claim, so only a renewal keeps the task.
    sleep(max(0.0, started + 2.6 * interval - monotonic()))
    task.release.set()


def test_one_timed_out_heartbeat_round_leaves_a_renewal_margin(database_url: str) -> None:
    task_id = enqueue(database_url, "heartbeat.margin", "heartbeat-margin")
    task = BlockingTask()
    worker = Worker(
        worker_pool,
        queue="heartbeat-margin",
        worker_name="python-heartbeat-margin",
        lease_ms=MARGIN_LEASE_MS,
        heartbeat_ms=MARGIN_HEARTBEAT_MS,
    ).handle("heartbeat.margin", task.handler)
    trace = MarginTrace(worker)
    processed: list[bool] = []
    run = Thread(target=lambda: processed.append(worker.run_once()))
    run.start()
    try:
        time_out_one_round(database_url, task, trace)
    finally:
        task.release.set()
        join_run(run)

    assert processed == [True]
    trace.assert_kept(task)
    assert outcome(database_url, task_id) == ("succeeded",)


@pytest.mark.asyncio
@pytest.mark.parametrize("driver", ["psycopg", "asyncpg"])
async def test_one_timed_out_async_heartbeat_round_leaves_a_renewal_margin(
    database_url: str, driver: str, async_psycopg_pool, asyncpg_pool
) -> None:
    queue = f"heartbeat-margin-{driver}"
    task_id = enqueue(database_url, "heartbeat.margin", queue)
    task = BlockingTask()
    options: dict[str, Any] = {
        "queue": queue,
        "worker_name": f"python-async-heartbeat-margin-{driver}",
        "lease_ms": MARGIN_LEASE_MS,
        "heartbeat_ms": MARGIN_HEARTBEAT_MS,
    }
    if driver == "psycopg":
        worker = AsyncWorker.from_psycopg(async_psycopg_pool, **options)
    else:
        worker = AsyncWorker.from_asyncpg(asyncpg_pool, **options)
    worker.handle("heartbeat.margin", task.async_handler)
    trace = MarginTrace(worker._inner)
    run = asyncio.create_task(worker.run_once())
    try:
        await asyncio.to_thread(time_out_one_round, database_url, task, trace)
    finally:
        task.release.set()
        processed = await asyncio.wait_for(run, timeout=30)

    assert processed is True
    trace.assert_kept(task)
    assert outcome(database_url, task_id) == ("succeeded",)


def test_a_failed_heartbeat_round_opens_its_replacement_before_the_next_round(
    database_url: str,
) -> None:
    # SM-1444: rounds start on a fixed schedule, so the next round can start soon after a failed
    # one. The failed round opens the replacement as it ends, so the connect starts before the
    # next round.
    heartbeat_ms = 2_000
    task_id = enqueue(database_url, "heartbeat.replacement", "heartbeat-replacement")
    task = BlockingTask()
    failed = Event()
    opens: list[float] = []
    rounds = Lock()
    round_count = 0

    def failing() -> bool:
        nonlocal round_count
        with rounds:
            round_count += 1
            return round_count == 2

    open_failing = heartbeat_executor_factory(failing, failed)

    def counted() -> tuple[Any, Any]:
        opens.append(monotonic())
        return open_failing()

    worker = Worker(
        worker_pool,
        queue="heartbeat-replacement",
        worker_name="python-heartbeat-replacement",
        lease_ms=30_000,
        heartbeat_ms=heartbeat_ms,
        _heartbeat_executor_factory=counted,
    ).handle("heartbeat.replacement", task.handler)
    processed: list[bool] = []
    run = Thread(target=lambda: processed.append(worker.run_once()))
    run.start()
    try:
        wait_for_start(task.started, database_url)
        assert failed.wait(30)
        failed_at = monotonic()
        # The first round opened one connection and kept it. The failed round discarded it, and
        # opened the next one long before the next round falls due.
        deadline = failed_at + heartbeat_ms / 1000 / 2
        while len(opens) < 2 and monotonic() < deadline:
            sleep(0.01)
        assert len(opens) == 2, opens
        assert opens[1] - failed_at < heartbeat_ms / 1000 / 2
    finally:
        task.release.set()
        join_run(run)

    assert processed == [True]
    assert not task.cancelled
    assert outcome(database_url, task_id) == ("succeeded",)


# SM-1443: heartbeat_many_v2 skips a row that another transaction locks and reports the lease busy.
# A busy lease gets no renewal and no ownership verdict, and the worker retries it soon.
BUSY_HEARTBEAT_MS = 400


class RecordedRounds:
    """Record when each heartbeat round of a worker started and ended, and its statuses."""

    def __init__(self, worker: Worker, *, failures: bool = False) -> None:
        """With `failures`, also record each round that raised, with the error as its status."""
        self._lock = Lock()
        self.entries: list[tuple[float, float, list[str]]] = []
        original = worker._heartbeat_rows

        def recorded(parameters: Any, deadline: float) -> Any:
            started = monotonic()
            try:
                rows = original(parameters, deadline)
            except BaseException as error:
                if failures:
                    with self._lock:
                        self.entries.append((started, monotonic(), [type(error).__name__]))
                raise
            with self._lock:
                self.entries.append((started, monotonic(), [str(row["status"]) for row in rows]))
            return rows

        worker._heartbeat_rows = recorded  # type: ignore[method-assign]

    def after(self, index: int) -> list[tuple[float, float, list[str]]]:
        with self._lock:
            return self.entries[index:]

    def count(self) -> int:
        with self._lock:
            return len(self.entries)


def wait_for_round(rounds: RecordedRounds, since: int, status: str) -> tuple[float, float]:
    deadline = monotonic() + 10
    while monotonic() < deadline:
        for started, ended, statuses in rounds.after(since):
            if statuses == [status]:
                return started, ended
        sleep(0.005)
    raise AssertionError(f"no heartbeat round reported {status}")


def observe_a_busy_round(
    database_url: str, task_id: str, task: BlockingTask, rounds: RecordedRounds
) -> None:
    """Lock the task's row, see one round report it busy at once, then see a round renew it."""
    wait_for_start(task.started, database_url)
    with connect(database_url) as blocker:
        blocker.execute(
            "SELECT FROM workhorse.task_runtime WHERE task_id = %s FOR UPDATE", (task_id,)
        )
        locked_from = rounds.count()
        held_expiry = lease_expiry(database_url, task_id)
        started, ended = wait_for_round(rounds, locked_from, "busy")
        # A busy round does not wait on the row lock, so it ends long before its round bound.
        assert ended - started < BUSY_HEARTBEAT_MS * 3 / 4 / 1000 / 2, ended - started
        assert lease_expiry(database_url, task_id) == held_expiry
        released_from = rounds.count()
        blocker.commit()
    wait_for_round(rounds, released_from, "accepted")
    wait_for_lease_renewal(database_url, task_id, held_expiry)
    task.release.set()


def test_a_heartbeat_round_reports_a_locked_row_busy_without_waiting(database_url: str) -> None:
    task_id = enqueue(database_url, "heartbeat.busy", "heartbeat-busy")
    task = BlockingTask()
    worker = Worker(
        worker_pool,
        queue="heartbeat-busy",
        worker_name="python-heartbeat-busy",
        lease_ms=30_000,
        heartbeat_ms=BUSY_HEARTBEAT_MS,
    ).handle("heartbeat.busy", task.handler)
    rounds = RecordedRounds(worker)
    processed: list[bool] = []
    run = Thread(target=lambda: processed.append(worker.run_once()))
    run.start()
    try:
        observe_a_busy_round(database_url, task_id, task, rounds)
    finally:
        task.release.set()
        join_run(run)

    assert processed == [True]
    assert not task.cancelled
    assert outcome(database_url, task_id) == ("succeeded",)


@pytest.mark.asyncio
@pytest.mark.parametrize("driver", ["psycopg", "asyncpg"])
async def test_an_async_heartbeat_round_reports_a_locked_row_busy_without_waiting(
    database_url: str, driver: str, async_psycopg_pool, asyncpg_pool
) -> None:
    queue = f"heartbeat-busy-{driver}"
    task_id = enqueue(database_url, "heartbeat.busy", queue)
    task = BlockingTask()
    options: dict[str, Any] = {
        "queue": queue,
        "worker_name": f"python-async-heartbeat-busy-{driver}",
        "lease_ms": 30_000,
        "heartbeat_ms": BUSY_HEARTBEAT_MS,
    }
    if driver == "psycopg":
        worker = AsyncWorker.from_psycopg(async_psycopg_pool, **options)
    else:
        worker = AsyncWorker.from_asyncpg(asyncpg_pool, **options)
    worker.handle("heartbeat.busy", task.async_handler)
    rounds = RecordedRounds(worker._inner)
    run = asyncio.create_task(worker.run_once())
    try:
        await asyncio.to_thread(observe_a_busy_round, database_url, task_id, task, rounds)
    finally:
        task.release.set()
        processed = await asyncio.wait_for(run, timeout=30)

    assert processed is True
    assert not task.cancelled
    assert outcome(database_url, task_id) == ("succeeded",)


# A row that stays locked keeps every round busy. Busy is no verdict, so the attempt runs until its
# lease watchdog ends it, one lease after the last accepted renewal.
CONTINUOUS_BUSY_LEASE_MS = 1_000
CONTINUOUS_BUSY_HEARTBEAT_MS = 200


def test_a_lease_that_stays_busy_is_lost_when_the_watchdog_ends_it(database_url: str) -> None:
    task_id = enqueue(database_url, "heartbeat.always-busy", "heartbeat-always-busy")
    started = Event()
    locked = Event()
    started_at: list[float] = []
    reasons: list[BaseException | None] = []
    cancelled_at: list[float] = []

    def handler(_payload: Any, context: HandlerContext) -> dict[str, bool]:
        started_at.append(monotonic())
        started.set()
        assert locked.wait(30), "the test did not lock the task's row"
        assert context.cancellation.wait(timeout=30), "the watchdog never aborted the handler"
        cancelled_at.append(monotonic())
        reasons.append(context.cancellation.reason)
        return {"ok": True}

    worker = Worker(
        worker_pool,
        queue="heartbeat-always-busy",
        worker_name="python-heartbeat-always-busy",
        lease_ms=CONTINUOUS_BUSY_LEASE_MS,
        heartbeat_ms=CONTINUOUS_BUSY_HEARTBEAT_MS,
    ).handle("heartbeat.always-busy", handler)
    rounds = RecordedRounds(worker)
    processed: list[bool] = []
    run = Thread(target=lambda: processed.append(worker.run_once()))
    run.start()
    try:
        wait_for_start(started, database_url)
        with connect(database_url) as blocker:
            blocker.execute(
                "SELECT FROM workhorse.task_runtime WHERE task_id = %s FOR UPDATE", (task_id,)
            )
            locked_at = monotonic()
            locked.set()
            deadline = monotonic() + 30
            while not cancelled_at and monotonic() < deadline:
                sleep(0.01)
            recorded = rounds.after(0)
            blocker.commit()
    finally:
        locked.set()
        join_run(run)

    assert processed == [True]
    assert len(reasons) == 1 and isinstance(reasons[0], StaleLeaseError), (
        f"the watchdog did not end the attempt with a lost lease: {reasons}"
    )
    # Every round sent while the row was locked reported it busy, and retries ran between the slots.
    held = [entry for entry in recorded if entry[0] >= locked_at]
    assert held and all(statuses == ["busy"] for _, _, statuses in held), held
    assert len(held) > CONTINUOUS_BUSY_LEASE_MS // CONTINUOUS_BUSY_HEARTBEAT_MS, held
    # The watchdog measures one lease from the last accepted renewal, or from the claim request,
    # which left before the handler started.
    accepted = [entry[0] for entry in recorded if entry[2] == ["accepted"]]
    renewed_at = max([started_at[0] - 0.3, *accepted])
    assert cancelled_at[0] >= renewed_at + CONTINUOUS_BUSY_LEASE_MS / 1000 - 0.01
    assert cancelled_at[0] <= max([started_at[0], *accepted]) + 2 * CONTINUOUS_BUSY_LEASE_MS / 1000
