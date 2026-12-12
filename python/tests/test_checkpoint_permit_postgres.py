"""Check charges and task transitions from another PostgreSQL session."""

from __future__ import annotations

import asyncio
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from threading import Event, Lock
from typing import Any

import asyncpg
import psycopg
import pytest
from eventual_conditions import eventually
from log_capture import ProviderRecords, provider_records, stdout_records
from psycopg_pool import AsyncConnectionPool, ConnectionPool

from workhorse import (
    AsyncHandlerContext,
    AsyncWorker,
    BudgetDefinition,
    CheckpointInputConflictError,
    CheckpointLeaseLostError,
    CheckpointPermit,
    CheckpointPermitConfigurationError,
    CheckpointPermitConflictError,
    EnqueueOptions,
    HandlerContext,
    Queue,
    RateLimit,
    Worker,
    checkpoint_input_fingerprint,
)
from workhorse._drivers import (
    AsyncpgExecutor,
    AsyncPsycopgExecutor,
    PooledAsyncPsycopgExecutor,
    PooledSyncExecutor,
    SyncExecutor,
)
from workhorse._statements import STATEMENTS
from workhorse.worker import _DurableWaitSuspension

__all__ = ["provider_records", "stdout_records"]

PERMIT = CheckpointPermit("api", 2)
EVENT = "workhorse.task.checkpoint_permit"


def enqueue(connection: psycopg.Connection[Any], burst: int = 2, delay: int = 60_000) -> str:
    queue = Queue(connection)
    queue.sync_budgets(
        "service",
        [
            BudgetDefinition("api", rate=RateLimit(1, 86_400_000, burst)),
            BudgetDefinition("claim", rate=RateLimit(1, 86_400_000, 5)),
            BudgetDefinition("cap", max_active=1),
        ],
    )
    return queue.enqueue(
        "translate",
        {},
        EnqueueOptions(
            budget="claim", max_attempts=3, retry_policy={"type": "fixed", "delayMs": delay}
        ),
    )


def tokens(connection: psycopg.Connection[Any], name: str = "api") -> float:
    return float(
        connection.execute(
            "SELECT tokens FROM workhorse.budget_bucket WHERE budget_name = %s", (name,)
        ).fetchone()[0]
    )


def make_due(connection: psycopg.Connection[Any], task_id: str) -> None:
    connection.execute(
        "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() WHERE task_id = %s",
        (task_id,),
    )


@pytest.mark.parametrize("throw", [False, True])
def test_permit_suspends_then_replays_in_the_same_attempt(
    database_url: str, worker_pool: ConnectionPool, provider_records: ProviderRecords, throw: bool
) -> None:
    effects = []
    claims = []
    with psycopg.connect(database_url, autocommit=True) as connection:
        task_id = enqueue(connection)

        def handle(_payload: object, context: HandlerContext) -> str:
            claims.append((context.task.attempt, context.task.fence_token))

            def first() -> None:
                assert tokens(connection) == 0
                effects.append("first")

            def second() -> str:
                effects.append("second")
                return "translated"

            assert context.checkpoint("first", first, None, permit=PERMIT) is None
            assert context.checkpoint("first", first, permit=CheckpointPermit("claim")) is None
            assert context.get_checkpoint(
                "first"
            ).input_fingerprint == checkpoint_input_fingerprint(None)
            try:
                return context.checkpoint("second", second, permit=PERMIT)
            except _DurableWaitSuspension:
                if throw:
                    raise RuntimeError("replacement") from None
                return "incorrect completion"

        def run() -> None:
            worker = Worker(
                worker_pool, worker_name="python-permit", maintenance_interval_ms=3600000
            )
            assert worker.handle("translate", handle).run_once()

        run()
        assert connection.execute(
            "SELECT state, current_attempt, worker_id, fence_token, permit_wait_fence "
            "FROM workhorse.task_runtime WHERE task_id = %s",
            (task_id,),
        ).fetchone() == ("scheduled", 1, None, 0, claims[0][1])
        assert effects == ["first"]
        assert provider_records.events().count("workhorse.handler.signal_swallowed") == 1
        assert "workhorse.task.completed" not in provider_records.events()
        assert tokens(connection, "claim") == 4
        connection.execute(
            "UPDATE workhorse.budget_bucket SET tokens = 2 WHERE budget_name = 'api'"
        )
        make_due(connection, task_id)
        run()
        assert connection.execute(
            "SELECT state, current_attempt, result FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone() == ("succeeded", 1, "translated")
        assert effects == ["first", "second"]
        assert claims[0][0] == claims[1][0] == 1 and claims[0][1] != claims[1][1]
        assert tokens(connection, "claim") == pytest.approx(3, abs=0.01)
        assert [
            record[3]["workhorse.operation.status"]
            for record in provider_records.records
            if record[1] == EVENT
        ] == ["granted", "existing", "scheduled", "existing", "existing", "granted"]
        assert provider_records.events().count("workhorse.task.checkpoint_saved") == 2


@pytest.mark.parametrize(
    ("permit", "reason"),
    [
        (CheckpointPermit("claim"), "own_budget"),
        (CheckpointPermit("missing"), "missing_budget"),
        (CheckpointPermit("cap"), "no_rate"),
        (CheckpointPermit("api", 3), "over_burst"),
    ],
)
def test_wrapped_refusal_uses_the_right_retry_policy(
    database_url: str, worker_pool: ConnectionPool, permit: CheckpointPermit, reason: str
) -> None:
    errors = []

    def handle(_payload: object, context: HandlerContext) -> None:
        try:
            context.checkpoint("text", lambda: pytest.fail("not granted"), permit=permit)
        except (CheckpointPermitConfigurationError, CheckpointPermitConflictError) as error:
            errors.append(error)
            worker.stop()
            raise RuntimeError("wrapped") from error

    with psycopg.connect(database_url, autocommit=True) as connection:
        task_id = enqueue(connection, delay=0)
        worker = Worker(worker_pool, retry_delay_ms=3_600_000)
        assert worker.handle("translate", handle).run_once()
        (error,) = errors
        assert (error.name, error.budget, error.cost, error.reason) == (
            "text",
            permit.budget,
            permit.cost,
            reason,
        )
        if reason == "own_budget":
            assert connection.execute(
                "SELECT state, current_attempt, error->>'name' FROM workhorse.task_outcome "
                "WHERE task_id = %s",
                (task_id,),
            ).fetchone() == ("failed", 1, "CheckpointPermitConflictError")
        else:
            assert isinstance(error, CheckpointPermitConfigurationError)
            assert connection.execute(
                "SELECT state, current_attempt, run_at <= clock_timestamp() "
                "FROM workhorse.task_runtime WHERE task_id = %s",
                (task_id,),
            ).fetchone() == ("ready", 2, True)


@pytest.mark.parametrize("driver", ["asyncpg", "psycopg"])
async def test_async_committed_grant_null_hit_and_input_conflict(
    database_url: str,
    asyncpg_pool: asyncpg.Pool,
    async_psycopg_pool: AsyncConnectionPool,
    driver: str,
) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        task_id = enqueue(connection)
    observed = []

    async def effect() -> None:
        observed.append(
            await asyncpg_pool.fetchval(
                "SELECT tokens FROM workhorse.budget_bucket WHERE budget_name = 'api'"
            )
        )

    async def handle(_payload: object, context: AsyncHandlerContext) -> None:
        assert await context.checkpoint("text", effect, None, permit=PERMIT) is None
        assert await context.checkpoint("text", effect, permit=CheckpointPermit("unknown")) is None
        try:
            await context.checkpoint("text", effect, input=1, permit=PERMIT)
        except CheckpointInputConflictError as error:
            observed.append((error.stored_fingerprint, error.requested_fingerprint))
            raise

    worker = (
        AsyncWorker.from_asyncpg(asyncpg_pool)
        if driver == "asyncpg"
        else AsyncWorker.from_psycopg(async_psycopg_pool)
    )
    assert await asyncio.wait_for(worker.handle("translate", handle).run_once(), 10)
    assert observed == [0, (checkpoint_input_fingerprint(None), checkpoint_input_fingerprint(1))]
    assert (
        await asyncpg_pool.fetchval(
            "SELECT error->>'name' FROM workhorse.task_outcome WHERE task_id = $1", task_id
        )
        == "CheckpointInputConflictError"
    )


@pytest.mark.parametrize("driver", ["asyncpg", "psycopg"])
@pytest.mark.parametrize("during_save", [False, True])
async def test_completed_task_starts_no_ordinary_operation_after_a_stale_permit(
    database_url: str,
    asyncpg_pool: asyncpg.Pool,
    async_psycopg_pool: AsyncConnectionPool,
    driver: str,
    during_save: bool,
) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        task_id = enqueue(connection)
    worker_name = "python-stale-permit"
    calls = []
    refused = []

    async def handle(_payload: object, context: AsyncHandlerContext) -> None:
        async def complete() -> None:
            assert await asyncpg_pool.fetchval(
                "SELECT workhorse.complete_v1($1::uuid, $2::text, $3::bigint, '{}'::jsonb)",
                task_id,
                worker.worker_id,
                context.task.fence_token,
            )

        async def effect() -> None:
            calls.append("permitted")
            await complete()

        async def ordinary() -> None:
            calls.append("ordinary")

        if not during_save:
            await complete()
        for name, operation, permit in (("first", effect, PERMIT), ("later", ordinary, None)):
            try:
                await context.checkpoint(name, operation, permit=permit)
            except CheckpointLeaseLostError as error:
                refused.append(error.checkpoint_name)

    worker = (
        AsyncWorker.from_asyncpg(asyncpg_pool, worker_name=worker_name)
        if driver == "asyncpg"
        else AsyncWorker.from_psycopg(async_psycopg_pool, worker_name=worker_name)
    )
    assert await asyncio.wait_for(worker.handle("translate", handle).run_once(), 10)
    assert refused == ["first", "later"]
    assert calls == (["permitted"] if during_save else [])
    assert (
        await asyncpg_pool.fetchval(
            "SELECT state FROM workhorse.task_outcome WHERE task_id = $1", task_id
        )
        == "succeeded"
    )


def test_an_effect_before_a_failed_save_needs_another_charge(
    database_url: str, worker_pool: ConnectionPool
) -> None:
    keys = []
    with psycopg.connect(database_url, autocommit=True) as connection:
        task_id = enqueue(connection, 4)

        def handle(_payload: object, context: HandlerContext) -> str:
            def effect() -> str:
                keys.append(context.task.id + ":text")
                if len(keys) == 1:
                    raise ConnectionError("reply lost after provider effect")
                return "ok"

            return context.checkpoint("text", effect, permit=PERMIT)

        assert Worker(worker_pool).handle("translate", handle).run_once()
        assert tokens(connection) == 2
        make_due(connection, task_id)
        assert Worker(worker_pool).handle("translate", handle).run_once()
        assert tokens(connection) == pytest.approx(0, abs=0.01)
        assert keys == [task_id + ":text"] * 2
        assert connection.execute("SELECT state FROM workhorse.task_outcome").fetchone() == (
            "succeeded",
        )


def test_a_caller_transaction_cannot_authorize_an_operation(database_url: str) -> None:
    with (
        psycopg.connect(database_url, autocommit=True) as connection,
        connection.transaction(),
        pytest.raises(ValueError, match="autocommit"),
    ):
        SyncExecutor(connection).rows(STATEMENTS.checkpoint_permit)


async def test_async_drivers_reject_caller_transactions(
    asyncpg_pool: asyncpg.Pool, async_psycopg_pool: AsyncConnectionPool
) -> None:
    async with asyncpg_pool.acquire() as connection, connection.transaction():
        with pytest.raises(ValueError, match="idle asyncpg"):
            await AsyncpgExecutor(connection).rows(STATEMENTS.checkpoint_permit)
    async with (
        async_psycopg_pool.connection() as psycopg_connection,
        psycopg_connection.transaction(),
    ):
        with pytest.raises(ValueError, match="autocommit"):
            await AsyncPsycopgExecutor(psycopg_connection).rows(STATEMENTS.checkpoint_permit)


@pytest.mark.parametrize("asynchronous", [False, True])
async def test_custom_executors_cannot_authorize_a_rolled_back_grant(
    database_url: str,
    worker_pool: ConnectionPool,
    async_psycopg_pool: AsyncConnectionPool,
    asynchronous: bool,
) -> None:
    events = []

    def uncommitted(parameters: Sequence[object]) -> list[dict[str, Any]]:
        events.append("permit SQL")
        with psycopg.connect(database_url, row_factory=psycopg.rows.dict_row) as connection:
            rows = connection.execute(STATEMENTS.checkpoint_permit.psycopg, parameters).fetchall()
            connection.rollback()
            return rows

    class CustomSync(PooledSyncExecutor):
        def rows(self, statement: Any, parameters: Sequence[object] = ()) -> Any:
            if statement is STATEMENTS.checkpoint_permit:
                return uncommitted(parameters)
            return super().rows(statement, parameters)

    class CustomAsync(PooledAsyncPsycopgExecutor):
        async def rows(self, statement: Any, parameters: Sequence[object] = ()) -> Any:
            if statement is STATEMENTS.checkpoint_permit:
                return await asyncio.to_thread(uncommitted, parameters)
            return await super().rows(statement, parameters)

    def handle(_payload: object, context: HandlerContext) -> None:
        context.checkpoint("ordinary", lambda: events.append("ordinary"))
        context.checkpoint("text", lambda: events.append("operation"), permit=PERMIT)

    async def handle_async(_payload: object, context: AsyncHandlerContext) -> None:
        async def effect() -> None:
            events.append("operation")

        async def ordinary() -> None:
            events.append("ordinary")

        await context.checkpoint("ordinary", ordinary)
        await context.checkpoint("text", effect, permit=PERMIT)

    with psycopg.connect(database_url, autocommit=True) as connection:
        task_id = enqueue(connection)
        if asynchronous:
            worker = AsyncWorker(CustomAsync(async_psycopg_pool), async_psycopg_pool, "psycopg")
            assert await asyncio.wait_for(worker.handle("translate", handle_async).run_once(), 10)
        else:
            sync = Worker(worker_pool, _executor=CustomSync(worker_pool))
            assert sync.handle("translate", handle).run_once()
        assert events == ["ordinary"]
        assert connection.execute(
            "SELECT state, current_attempt FROM workhorse.task_runtime WHERE task_id = %s",
            (task_id,),
        ).fetchone() == ("scheduled", 2)


def test_a_cached_hit_on_the_task_budget_still_takes_the_budget_lock(
    database_url: str, worker_pool: ConnectionPool
) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        enqueue(connection)

        def handle(_payload: object, context: HandlerContext) -> str:
            assert context.checkpoint("text", lambda: "stored") == "stored"
            with ThreadPoolExecutor(max_workers=1) as pool:
                with connection.transaction():
                    connection.execute(
                        "SELECT pg_advisory_xact_lock("
                        "hashtextextended('workhorse:budget:claim', 0))"
                    )
                    hit = pool.submit(
                        context.checkpoint,
                        "text",
                        lambda: "wrong",
                        permit=CheckpointPermit("claim"),
                    )
                    eventually(
                        lambda: connection.execute(
                            "SELECT EXISTS (SELECT FROM pg_locks WHERE NOT granted "
                            "AND locktype = 'advisory' "
                            "AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))"
                        ).fetchone()[0],
                        "the cached hit skipped the budget lock",
                    )
                return hit.result(5)

        assert Worker(worker_pool).handle("translate", handle).run_once()
        assert connection.execute("SELECT result FROM workhorse.task_outcome").fetchone() == (
            "stored",
        )
        assert tokens(connection, "claim") == 4


@pytest.mark.parametrize("refill", [True, False])
def test_ten_checkpoints_drain_five_saves_before_rechecking(
    database_url: str, worker_pool: ConnectionPool, provider_records: ProviderRecords, refill: bool
) -> None:
    worker = Worker(worker_pool, heartbeat_ms=100, lease_ms=5000, maintenance_interval_ms=3600000)
    execute = worker._executor.rows
    lock = Lock()
    held = Event()
    release = Event()
    denied = Event()
    saves = []
    requests = []
    effects = []
    names = [str(index) for index in range(10)]
    permit = CheckpointPermit("api")

    def rows(statement: Any, parameters: Sequence[object] = ()) -> Any:
        if statement is STATEMENTS.save_checkpoint:
            with lock:
                saves.append(parameters[3])
                if len(saves) == 5:
                    held.set()
            assert release.wait(15)
        result = execute(statement, parameters)
        if statement is STATEMENTS.checkpoint_permit:
            requests.append((parameters[3], parameters[-1], result[0]["status"]))
            if result[0]["status"] == "denied":
                denied.set()
        return result

    worker._executor.rows = rows
    with psycopg.connect(database_url, autocommit=True) as connection:
        Queue(connection).sync_budgets(
            "service", [BudgetDefinition("api", rate=RateLimit(1, 12000, 5))]
        )
        task_id = Queue(connection).enqueue("ten", {})

        def advance_refill_clock() -> None:
            connection.execute(
                "UPDATE workhorse.budget_bucket "
                "SET refilled_at = refilled_at - interval '60 seconds'"
            )

        def heartbeat() -> Any:
            return connection.execute("SELECT heartbeat_at FROM workhorse.task_runtime").fetchone()[
                0
            ]

        def handle(_payload: object, context: HandlerContext) -> None:
            def run(name: str) -> None:
                context.checkpoint(name, lambda: effects.append(name), permit=permit)

            with ThreadPoolExecutor(max_workers=10) as pool:
                futures = [pool.submit(run, name) for name in names]
                if not release.is_set():
                    try:
                        assert held.wait(5) and denied.wait(5)
                        before = heartbeat()
                        eventually(
                            lambda: heartbeat() != before,
                            "heartbeat did not renew while saves drained",
                        )
                        with worker_pool.connection(timeout=1) as available:
                            assert available.execute("SELECT 1").fetchone() == (1,)
                        assert len(requests) == 6
                        assert requests[-1][1:] == (False, "denied")
                        if refill:
                            advance_refill_clock()
                    finally:
                        release.set()
                for future in futures:
                    future.result(timeout=10)

        assert worker.handle("ten", handle).run_once()
        assert requests[6] == (requests[5][0], True, "granted" if refill else "scheduled")
        assert provider_records.events().count(EVENT) == len(requests) - 1
        if not refill:
            assert len(effects) == len(saves) == 5
            assert connection.execute("SELECT state FROM workhorse.task_runtime").fetchone() == (
                "scheduled",
            )
            advance_refill_clock()
            make_due(connection, task_id)
            assert Worker(worker_pool).handle("ten", handle).run_once()
        assert sorted(effects) == names
        assert (
            sorted(
                row[0]
                for row in connection.execute(
                    "SELECT checkpoint_name FROM workhorse.task_checkpoint"
                )
            )
            == names
        )
        assert connection.execute(
            "SELECT state, current_attempt FROM workhorse.task_outcome"
        ).fetchone() == ("succeeded", 1)
