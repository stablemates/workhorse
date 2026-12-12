from __future__ import annotations

import os
import subprocess
import sys
import time
from collections import Counter
from collections.abc import Callable, Sequence
from contextlib import suppress
from pathlib import Path
from threading import Event, Lock, Thread
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

import asyncpg
import psycopg
import pytest
from psycopg_pool import ConnectionPool

from workhorse import (
    Admin,
    AdminAudit,
    AsyncAdmin,
    Debounce,
    EnqueueOptions,
    EnqueueRequest,
    EnqueueResult,
    FastTierUnsupportedError,
    HandlerContext,
    Json,
    Queue,
    QueueHistory,
    Throttle,
    Worker,
)
from workhorse._drivers import PooledSyncExecutor
from workhorse._statements import STATEMENTS, DriverStatement

pytestmark = pytest.mark.integration


def _audit() -> AdminAudit:
    return AdminAudit(
        actor="python-fast-tier-test", reason="exercise the fast tier", request_id=str(uuid4())
    )


def _make_fast(database_url: str, queue_name: str) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        assert Admin(connection).set_queue_tier(queue_name, "fast", _audit()) == "fast"


def _outcomes(database_url: str, task_ids: list[str]) -> list[tuple[str, str, int]]:
    with psycopg.connect(database_url, autocommit=True) as connection:
        rows = connection.execute(
            "SELECT task_id::text, state, attempt FROM workhorse.fast_task_outcome "
            "WHERE task_id = ANY(%s::uuid[])",
            (task_ids,),
        ).fetchall()
    return [(str(row[0]), str(row[1]), int(row[2])) for row in rows]


def _run_until(worker: Worker, done: Callable[[], bool], timeout: float = 20.0) -> None:
    thread = Thread(target=worker.run)
    thread.start()
    try:
        deadline = time.monotonic() + timeout
        while not done():
            assert time.monotonic() < deadline, "worker did not finish in time"
            time.sleep(0.02)
    finally:
        worker.stop()
        thread.join(timeout=10)
    assert not thread.is_alive()


def test_fast_queue_rejects_full_tier_enqueue_features(database_url: str) -> None:
    _make_fast(database_url, "fast-enqueue")
    with psycopg.connect(database_url, autocommit=True) as connection:
        queue = Queue(connection)
        with pytest.raises(FastTierUnsupportedError) as keyed:
            queue.enqueue("keyed", {}, EnqueueOptions(queue="fast-enqueue", concurrency_key="a"))
        assert (keyed.value.queue, keyed.value.feature) == ("fast-enqueue", "concurrency keys")

        with pytest.raises(FastTierUnsupportedError) as debounced:
            queue.enqueue_many(
                [
                    EnqueueRequest("plain", {}, EnqueueOptions(queue="fast-enqueue")),
                    EnqueueRequest(
                        "debounced",
                        {},
                        EnqueueOptions(
                            queue="fast-enqueue",
                            debounce=Debounce(key="k", window_ms=1_000, schedule="reset"),
                        ),
                    ),
                ]
            )
        assert (debounced.value.feature, debounced.value.ordinal) == ("debounce", 2)

        task_id = queue.enqueue("plain", {"n": 1}, EnqueueOptions(queue="fast-enqueue"))
        snapshot = Admin(connection).get_task(task_id)
        assert snapshot is not None and snapshot.state == "ready"


def test_fast_queue_throttles_an_enqueue_and_writes_no_throttled_event(database_url: str) -> None:
    _make_fast(database_url, "fast-throttle")
    throttle = Throttle(key="digest", scope="fast-throttle", window_ms=60_000)
    options = EnqueueOptions(queue="fast-throttle", throttle=throttle)
    with psycopg.connect(database_url, autocommit=True) as connection:
        queue = Queue(connection)
        first = queue.enqueue_with_result("digest", {"n": 1}, options)
        assert first.outcome == "accepted"
        assert queue.enqueue_with_result("digest", {"n": 1}, options) == EnqueueResult(
            task_id=first.task_id, outcome="coalesced"
        )
        events = connection.execute(
            "SELECT count(*) FROM workhorse.task_event WHERE task_id = %s::uuid", (first.task_id,)
        ).fetchone()
        assert events == (0,)

        # A member that runs alone reports a fast-tier rejection with its ordinal in the batch.
        with pytest.raises(FastTierUnsupportedError) as keyed:
            queue.enqueue_many_with_results(
                [
                    EnqueueRequest("plain", {}, EnqueueOptions(queue="fast-throttle")),
                    EnqueueRequest(
                        "keyed",
                        {},
                        EnqueueOptions(
                            queue="fast-throttle",
                            concurrency_key="tenant-a",
                            throttle=Throttle(key="keyed", scope="fast-throttle", window_ms=60_000),
                        ),
                    ),
                ]
            )
        assert (keyed.value.queue, keyed.value.feature, keyed.value.ordinal) == (
            "fast-throttle",
            "concurrency keys",
            2,
        )


def test_tier_change_requires_an_empty_queue_and_history_is_opt_in(database_url: str) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        queue = Queue(connection)
        admin = Admin(connection)
        queue.enqueue("live", {}, EnqueueOptions(queue="tier-change"))
        with pytest.raises(FastTierUnsupportedError) as refused:
            admin.set_queue_tier("tier-change", "fast", _audit())
        assert refused.value.feature == "tier change"
        with pytest.raises(ValueError, match="tier must be"):
            admin.set_queue_tier("tier-change", "medium", _audit())  # type: ignore[arg-type]

        admin.purge_queue("tier-change", _audit())
        assert admin.set_queue_tier("tier-change", "fast", _audit()) == "fast"
        assert admin.set_queue_history("tier-change", record_attempts=True) == QueueHistory(
            record_attempts=True, record_claims=False
        )
        assert admin.set_queue_tier("tier-change", "full", _audit()) == "full"


def test_worker_runs_fast_tasks_within_its_concurrency(
    database_url: str, worker_pool: ConnectionPool
) -> None:
    _make_fast(database_url, "fast-run")
    with psycopg.connect(database_url, autocommit=True) as connection:
        task_ids = Queue(connection).enqueue_many(
            [
                EnqueueRequest("square", {"n": n}, EnqueueOptions(queue="fast-run"))
                for n in range(40)
            ]
        )
    lock = Lock()
    running = 0
    peak = 0

    def square(payload: dict[str, int], _context: HandlerContext) -> Json:
        nonlocal running, peak
        with lock:
            running += 1
            peak = max(peak, running)
        time.sleep(0.001 * (payload["n"] % 3))
        with lock:
            running -= 1
        return {"square": payload["n"] ** 2}

    worker = Worker(
        worker_pool, worker_name="python-fast-runner", queue="fast-run", concurrency=4, poll_ms=5
    ).handle("square", square)
    _run_until(worker, lambda: len(_outcomes(database_url, task_ids)) == len(task_ids))

    assert peak <= 4
    outcomes = _outcomes(database_url, task_ids)
    assert all(state == "succeeded" and attempt == 1 for _, state, attempt in outcomes)
    with psycopg.connect(database_url, autocommit=True) as connection:
        snapshot = Admin(connection).get_task(task_ids[7])
        remaining = connection.execute(
            "SELECT count(*) FROM workhorse.fast_task_runtime WHERE queue_name = 'fast-run'"
        ).fetchone()
    assert snapshot is not None and snapshot.result == {"square": 49}
    assert remaining == (0,)


@pytest.mark.parametrize(
    ("feature", "operation"),
    [
        ("checkpoints", lambda context: context.checkpoint("step", lambda: 1)),
        ("progress", lambda context: context.set_progress({"done": 1})),
        ("durable waits", lambda context: context.sleep("pause", 10)),
        ("signal waits", lambda context: context.wait_for_signal("go", timeout_ms=1_000)),
        ("signal waits", lambda context: context.receive_signal("go", "first")),
        ("child tasks", lambda context: context.run_child("child", "leaf", {})),
    ],
)
def test_fast_task_context_rejects_durable_features(
    database_url: str,
    worker_pool: ConnectionPool,
    feature: str,
    operation: Callable[[HandlerContext], object],
) -> None:
    _make_fast(database_url, "fast-guard")
    with psycopg.connect(database_url, autocommit=True) as connection:
        task_id = Queue(connection).enqueue(
            "guarded", {}, EnqueueOptions(queue="fast-guard", max_attempts=1)
        )
    rejections: list[BaseException] = []

    def guarded(_payload: object, context: HandlerContext) -> Json:
        try:
            operation(context)
        except FastTierUnsupportedError as error:
            rejections.append(error)
            raise
        raise AssertionError("the fast-tier context should reject the operation")

    worker = Worker(worker_pool, worker_name="python-fast-guard", queue="fast-guard").handle(
        "guarded", guarded
    )
    assert worker.run_once() is True

    assert len(rejections) == 1
    rejection = rejections[0]
    assert isinstance(rejection, FastTierUnsupportedError)
    assert (rejection.queue, rejection.feature) == ("fast-guard", feature)
    with psycopg.connect(database_url, autocommit=True) as connection:
        snapshot = Admin(connection).get_task(task_id)
    assert snapshot is not None and snapshot.state == "failed"


class _RecordingExecutor:
    """Run every statement, and record each statement and each error that PostgreSQL raises."""

    dialect = "psycopg"

    def __init__(self, pool: ConnectionPool, tier_read_delay: float = 0.0) -> None:
        self._inner = PooledSyncExecutor(pool)
        self._lock = Lock()
        self._tier_read_delay = tier_read_delay
        self.statements: list[DriverStatement] = []
        self.errors: list[BaseException] = []

    def rows(self, statement: DriverStatement, parameters: Sequence[object] = ()) -> list[Any]:
        with self._lock:
            self.statements.append(statement)
        if statement == STATEMENTS.queue_tier:
            time.sleep(self._tier_read_delay)
        try:
            return self._inner.rows(statement, parameters)
        except psycopg.Error as error:
            with self._lock:
                self.errors.append(error)
            raise


def test_worker_reads_the_tier_and_sends_no_fast_claim_to_a_full_tier_queue(
    database_url: str, worker_pool: ConnectionPool
) -> None:
    executor = _RecordingExecutor(worker_pool)
    worker = Worker(
        worker_pool, worker_name="python-prober", queue="full-queue", _executor=executor
    ).handle("full-work", lambda _payload, _context: {"ok": True})
    task_ids: list[str] = []
    for _ in range(2):
        with psycopg.connect(database_url, autocommit=True) as connection:
            task_ids.append(
                Queue(connection).enqueue("full-work", {}, EnqueueOptions(queue="full-queue"))
            )
        assert worker.run_once() is True
        # The tier read holds the queue on claim_many until the next probe interval.
        assert "full-queue" in worker._full_tier_until
        # End the interval, so the next claim probes the tier again.
        worker._full_tier_until["full-queue"] = float("-inf")
    with psycopg.connect(database_url, autocommit=True) as connection:
        admin = Admin(connection)
        states = [admin.get_task(task_id) for task_id in task_ids]
    assert [snapshot.state if snapshot else None for snapshot in states] == [
        "succeeded",
        "succeeded",
    ]
    # Each probe read the tier, and no probe sent a fast claim that PostgreSQL rejects.
    assert executor.statements.count(STATEMENTS.queue_tier) == 2
    assert STATEMENTS.complete_many_and_claim not in executor.statements
    assert executor.errors == []

    # A queue that moves to the fast tier reaches the worker at its next probe.
    _make_fast(database_url, "full-queue")
    with psycopg.connect(database_url, autocommit=True) as connection:
        fast_task = Queue(connection).enqueue("full-work", {}, EnqueueOptions(queue="full-queue"))
    assert worker.run_once() is True
    assert _outcomes(database_url, [fast_task]) == [(fast_task, "succeeded", 1)]
    assert "full-queue" in worker._fast_tier_queues
    assert executor.errors == []


def test_worker_starts_the_lease_of_a_claimed_task_at_its_claim_not_at_a_slow_tier_read(
    database_url: str, worker_pool: ConnectionPool
) -> None:
    # The tier read takes longer than the whole lease.
    executor = _RecordingExecutor(worker_pool, tier_read_delay=0.8)
    ran: list[str] = []

    def work(_payload: object, context: HandlerContext) -> Json:
        ran.append(context.task.id)
        time.sleep(0.1)
        return {"ok": True}

    worker = Worker(
        worker_pool,
        worker_name="python-slow-probe",
        queue="full-queue",
        lease_ms=500,
        heartbeat_ms=100,
        _executor=executor,
    ).handle("full-work", work)
    with psycopg.connect(database_url, autocommit=True) as connection:
        task_id = Queue(connection).enqueue("full-work", {}, EnqueueOptions(queue="full-queue"))
    assert worker.run_once() is True

    assert ran == [task_id]
    with psycopg.connect(database_url, autocommit=True) as connection:
        snapshot = Admin(connection).get_task(task_id)
    assert snapshot is not None and snapshot.state == "succeeded"


def test_expired_fast_claim_reruns_once_and_rejects_the_stale_completion(
    database_url: str,
    worker_pool: ConnectionPool,
) -> None:
    _make_fast(database_url, "fast-crash")
    with psycopg.connect(database_url, autocommit=True) as connection:
        task_ids = Queue(connection).enqueue_many(
            [
                EnqueueRequest("effect", {"n": n}, EnqueueOptions(queue="fast-crash"))
                for n in range(12)
            ]
        )
        # A worker that crashed after claiming leaves three leases to expire.
        crashed = connection.execute(
            "SELECT task_id::text, fence_token FROM workhorse.complete_many_and_claim_v1("
            "'crashed', '{}', '{}', '{}', 'fast-crash', 3, 100) WHERE task_id IS NOT NULL"
        ).fetchall()
        assert len(crashed) == 3
        time.sleep(0.2)
        connection.execute("SELECT * FROM workhorse.recover_expired_telemetry_v1(100, 0)")

    effects: Counter[str] = Counter()
    lock = Lock()

    def effect(_payload: object, context: HandlerContext) -> Json:
        with lock:
            effects[context.task.id] += 1
        return {"ok": True}

    worker = Worker(
        worker_pool, worker_name="python-survivor", queue="fast-crash", concurrency=3, poll_ms=5
    ).handle("effect", effect)
    _run_until(worker, lambda: len(_outcomes(database_url, task_ids)) == len(task_ids))

    outcomes = _outcomes(database_url, task_ids)
    assert sorted(task_id for task_id, _, _ in outcomes) == sorted(task_ids)
    assert all(state == "succeeded" for _, state, _ in outcomes)
    assert all(effects[task_id] == 1 for task_id in task_ids)
    with psycopg.connect(database_url, autocommit=True) as connection:
        stale = connection.execute(
            "SELECT accepted FROM workhorse.complete_many_and_claim_v1("
            "'crashed', %s::uuid[], %s::bigint[], ARRAY['{}'::jsonb], 'fast-crash', 0, 30000)",
            ([crashed[0][0]], [crashed[0][1]]),
        ).fetchone()
        recorded = connection.execute(
            "SELECT count(*) FROM workhorse.fast_task_outcome WHERE task_id = %s::uuid",
            (crashed[0][0],),
        ).fetchone()
    assert stale is not None and stale[0] == []
    assert recorded == (1,)


FAST_CRASH_FIXTURE = Path(__file__).parent / "fixtures" / "fast_crash_worker.py"
# The killed worker's sessions carry this name, so the test can find what its process left open.
FAST_CRASH_CHILD = "python-fast-crash-child"


def _wait_for(condition: Callable[[], bool]) -> None:
    deadline = time.monotonic() + 20
    while not condition():
        assert time.monotonic() < deadline, "the fast crash scenario stalled"
        time.sleep(0.01)


@pytest.mark.skipif(os.name == "nt", reason="POSIX process signals are required")
def test_killed_fast_worker_loses_no_buffered_completion(
    database_url: str, worker_pool: ConnectionPool
) -> None:
    """Kill a real worker process while its completions and refill claims are in flight.

    A trigger holds every outcome insert of the queue on an advisory lock the test owns, so the
    worker's first completion statement waits inside PostgreSQL. Later completions wait in the
    worker's memory behind it. The worker is then killed, its sessions end, and a second worker
    recovers every task.
    """
    queue_name, concurrency, total = "python-fast-kill", 4, 12
    _make_fast(database_url, queue_name)
    with psycopg.connect(database_url, autocommit=True) as connection:
        task_ids = Queue(connection).enqueue_many(
            [
                EnqueueRequest("effect", {"n": n}, EnqueueOptions(queue=queue_name, max_attempts=3))
                for n in range(total)
            ]
        )
        connection.execute(
            "CREATE TABLE fast_crash_invocation "
            "(task_id uuid NOT NULL, attempt integer NOT NULL, worker text NOT NULL)"
        )
        connection.execute(
            "CREATE FUNCTION hold_fast_outcome() RETURNS trigger LANGUAGE plpgsql AS $$ "
            "BEGIN PERFORM pg_advisory_xact_lock(1172); RETURN NEW; END; $$"
        )
        connection.execute(
            "CREATE TRIGGER hold_fast_outcome AFTER INSERT ON workhorse.fast_task_outcome "
            f"FOR EACH ROW WHEN (NEW.queue_name = '{queue_name}') "
            "EXECUTE FUNCTION hold_fast_outcome()"
        )

    with psycopg.connect(database_url, autocommit=True) as holder:
        row = holder.execute(
            "SELECT pg_backend_pid() FROM (SELECT pg_advisory_lock(1172)) held"
        ).fetchone()
        assert row is not None
        holder_pid = row[0]
        separator = "&" if urlsplit(database_url).query else "?"
        process = subprocess.Popen(
            [
                sys.executable,
                str(FAST_CRASH_FIXTURE),
                f"{database_url}{separator}application_name={FAST_CRASH_CHILD}",
                queue_name,
                str(concurrency),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        try:

            def held() -> bool:
                # Every slot's handler has run, and a completion statement waits on the lock.
                row = holder.execute(
                    "SELECT (SELECT count(DISTINCT task_id) FROM fast_crash_invocation), "
                    "(SELECT count(*) FROM pg_stat_activity "
                    "WHERE %s::integer = ANY(pg_blocking_pids(pid)))",
                    (holder_pid,),
                ).fetchone()
                assert row is not None
                return row[0] >= concurrency and row[1] > 0

            _wait_for(held)
        finally:
            process.kill()
            # pytest prints a failed test's captured output, which then includes the worker's.
            print(process.communicate(timeout=10)[0].decode(errors="replace"))

        # The kernel closes the dead process's sockets, but a session waiting on a lock does not
        # notice until it next talks to the client. Ending the sessions rolls their statements back.
        def ended() -> bool:
            row = holder.execute(
                "SELECT count(*) FROM pg_stat_activity, pg_terminate_backend(pid) "
                "WHERE application_name = %s",
                (FAST_CRASH_CHILD,),
            ).fetchone()
            return row == (0,)

        _wait_for(ended)
        holder.execute("SELECT pg_advisory_unlock(1172)")
        holder.execute("DROP TRIGGER hold_fast_outcome ON workhorse.fast_task_outcome")

        # No completion committed, and every task the killed worker ran still holds its lease.
        assert _outcomes(database_url, task_ids) == []
        active = {
            str(row[0])
            for row in holder.execute(
                "SELECT task_id FROM workhorse.fast_task_runtime "
                "WHERE queue_name = %s AND state = 'active' AND attempt = 1",
                (queue_name,),
            )
        }
        crashed_runs = [
            (str(row[0]), row[1])
            for row in holder.execute("SELECT task_id, attempt FROM fast_crash_invocation")
        ]
        ran = {task_id for task_id, _ in crashed_runs}
        assert len(ran) >= concurrency
        assert len(crashed_runs) == len(ran)
        assert all(attempt == 1 for _, attempt in crashed_runs)
        assert ran <= active

        holder.execute(
            "UPDATE workhorse.fast_task_runtime "
            "SET expires_at = clock_timestamp() - interval '1 millisecond' "
            "WHERE queue_name = %s AND state = 'active'",
            (queue_name,),
        )
        holder.execute("SELECT * FROM workhorse.recover_expired_telemetry_v1(100, 0)")

    survivor_runs: Counter[tuple[str, int]] = Counter()
    lock = Lock()

    def effect(_payload: object, context: HandlerContext) -> Json:
        with lock:
            survivor_runs[(context.task.id, context.task.attempt)] += 1
        return {"ok": True}

    worker = Worker(
        worker_pool, worker_name="python-fast-survivor", queue=queue_name, concurrency=3, poll_ms=5
    ).handle("effect", effect)
    _run_until(worker, lambda: len(_outcomes(database_url, task_ids)) == len(task_ids))

    # A task the killed worker held runs again as attempt 2. Every other task runs once.
    expected = {task_id: 2 if task_id in active else 1 for task_id in task_ids}
    assert sorted(_outcomes(database_url, task_ids)) == sorted(
        (task_id, "succeeded", attempt) for task_id, attempt in expected.items()
    )
    assert survivor_runs == Counter(expected.items())


class _CrashAfterCompletions:
    """Run statements until some completions are written, then fail every statement.

    From the crash on, nothing the worker sends reaches PostgreSQL. That models the process
    vanishing with its handlers done and their outcomes unwritten.
    """

    dialect = "psycopg"

    def __init__(self, pool: ConnectionPool, completions: int) -> None:
        self._inner = PooledSyncExecutor(pool)
        self._lock = Lock()
        self._remaining = completions
        self.crashed = Event()

    def rows(self, statement: DriverStatement, parameters: Sequence[object] = ()) -> list[Any]:
        with self._lock:
            if statement is STATEMENTS.complete_many_and_claim and parameters[1]:
                task_ids = parameters[1]
                assert isinstance(task_ids, list)
                self._remaining -= len(task_ids)
                if self._remaining < 0:
                    self.crashed.set()
            if self.crashed.is_set():
                raise psycopg.OperationalError("the worker process vanished")
        return self._inner.rows(statement, parameters)


# Concurrency 4 has one cohort and 16 has two, so the crash drops every cohort's batch at once.
@pytest.mark.parametrize("concurrency", [4, 16])
def test_crash_mid_batch_loses_no_task_and_records_one_outcome_each(
    database_url: str, concurrency: int
) -> None:
    queue_name = f"fast-batch-crash-{concurrency}"
    _make_fast(database_url, queue_name)
    total = concurrency * 15
    with psycopg.connect(database_url, autocommit=True) as connection:
        task_ids = Queue(connection).enqueue_many(
            [
                EnqueueRequest("effect", {"n": n}, EnqueueOptions(queue=queue_name, max_attempts=3))
                for n in range(total)
            ]
        )

    effects: Counter[str] = Counter()
    lock = Lock()

    def effect(_payload: object, context: HandlerContext) -> Json:
        with lock:
            effects[context.task.id] += 1
        return {"ok": True}

    # Six connections leave four for cohorts, so concurrency 16 keeps its default of two.
    with ConnectionPool(
        database_url, min_size=1, max_size=6, kwargs={"autocommit": True}, open=True
    ) as pool:
        executor = _CrashAfterCompletions(pool, total // 3)
        crashing = Worker(
            pool,
            worker_name=f"python-crashing-{concurrency}",
            queue=queue_name,
            concurrency=concurrency,
            # A lease long enough that no host stall lets one lapse before the crash.
            lease_ms=30_000,
            poll_ms=5,
            _executor=executor,
        ).handle("effect", effect)
        assert crashing.cohorts == (1 if concurrency < 8 else 2)
        thread = Thread(target=lambda: _run_and_ignore(crashing))
        thread.start()
        assert executor.crashed.wait(timeout=20), "the worker never reached the crash"
        crashing.stop()
        thread.join(timeout=10)
        assert not thread.is_alive()

        # Expire the dead worker's leases rather than waiting them out.
        with psycopg.connect(database_url, autocommit=True) as connection:
            connection.execute(
                "UPDATE workhorse.fast_task_runtime SET expires_at = clock_timestamp() - "
                "interval '1 ms' WHERE queue_name = %s AND state = 'active'",
                (queue_name,),
            )
            connection.execute("SELECT * FROM workhorse.recover_expired_telemetry_v1(100, 0)")
        survivor = Worker(
            pool,
            worker_name=f"python-survivor-{concurrency}",
            queue=queue_name,
            concurrency=concurrency,
            poll_ms=5,
        ).handle("effect", effect)
        _run_until(survivor, lambda: len(_outcomes(database_url, task_ids)) == total)

    outcomes = _outcomes(database_url, task_ids)
    assert len({task_id for task_id, _, _ in outcomes}) == total
    assert len(outcomes) == total
    assert all(state == "succeeded" for _, state, _ in outcomes)
    assert all(effects[task_id] >= 1 for task_id in task_ids)
    rerun = [task_id for task_id in task_ids if effects[task_id] > 1]
    # Only the tasks the worker held at the crash run again, and it never holds more than its
    # concurrency. The bound needs every lease to stay live until the crash. A lease that lapses
    # first ends its attempt and frees its slot. The worker claims another task in its place, so
    # the lapsed task runs again on top of the ones held at the crash (SM-1072).
    assert 0 < len(rerun) <= concurrency
    assert max(effects.values()) == 2


def _run_and_ignore(worker: Worker) -> None:
    # The crash surfaces as a statement error. The test checks what reached the database.
    with suppress(Exception):
        worker.run()


@pytest.mark.asyncio
async def test_async_admin_sets_the_tier_and_history_over_asyncpg(database_url: str) -> None:
    connection = await asyncpg.connect(database_url)
    try:
        admin = AsyncAdmin.from_asyncpg(connection)
        assert await admin.set_queue_tier("async-tier", "fast", _audit()) == "fast"
        assert await admin.set_queue_history("async-tier", record_claims=True) == QueueHistory(
            record_attempts=False, record_claims=True
        )
    finally:
        await connection.close()
