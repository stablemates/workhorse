from __future__ import annotations
# ruff: noqa


import gc
import weakref
from contextlib import suppress
from datetime import UTC, datetime, timedelta
from threading import Event, Lock, Thread, current_thread
from time import monotonic, sleep
from typing import Any

import psycopg
import pytest
from eventual_conditions import eventually

import workhorse.worker as worker_module
from workhorse import (
    CancellationRequestedError,
    CheckpointConflictError,
    CheckpointLeaseLostError,
    DeadlineExceededError,
    EnqueueOptions,
    ExecutionTimeoutError,
    HandlerContext,
    ProgressLeaseLostError,
    ProgressRateLimitError,
    Queue,
    StaleLeaseError,
    TaskContractValidationError,
    TaskContractVersion,
    TaskTypeContracts,
    WaitConflictError,
    Worker,
)
from workhorse._statements import PROTOCOL_VERSION, STATEMENTS
from workhorse._drivers import PooledSyncExecutor, SyncExecutor
from workhorse._notifications import SharedTaskNotificationListener
from workhorse._version import WORKHORSE_VERSION


def test_contract_sync_validates_payload_and_worker_result(database_url: str) -> None:
    contracts = {
        "contract.python": TaskTypeContracts(
            current_version="current",
            versions={
                "current": TaskContractVersion(
                    payload_schema={
                        "type": "object",
                        "required": ["name"],
                        "properties": {"name": {"type": "string"}},
                    },
                    result_schema={
                        "type": "object",
                        "required": ["ok"],
                        "properties": {"ok": {"const": True}},
                    },
                )
            },
        )
    }
    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        queue = Queue(enqueue_connection)
        queue.sync_contracts(contracts)
        with pytest.raises(TaskContractValidationError):
            queue.enqueue("contract.python", {"name": 42})
        task_id = queue.enqueue(
            "contract.python",
            {"name": "accepted"},
            EnqueueOptions(max_attempts=1),
        )
        enqueue_connection.commit()

        worker = Worker(worker_pool, worker_name="python-contract-worker").handle(
            "contract.python", lambda _payload, _context: {"ok": False}
        )
        assert worker.run_once() is True
        outcome = worker_connection.execute(
            "SELECT state FROM workhorse.task_outcome WHERE task_id = %s", (task_id,)
        ).fetchone()
        assert outcome == ("failed",)


def test_worker_participates_in_slow_maintenance(database_url: str) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        connection.execute(
            "UPDATE workhorse.maintenance_state SET last_completed_at = NULL "
            "WHERE routine_name = 'terminal_storage'"
        )
        worker = Worker(worker_pool, worker_name="python-slow-maintenance-worker")

        assert worker.run_once() is False
        completed_at = connection.execute(
            "SELECT last_completed_at FROM workhorse.maintenance_state "
            "WHERE routine_name = 'terminal_storage'"
        ).fetchone()
        assert completed_at is not None
        assert completed_at[0] is not None


def test_checkpoint_replays_the_saved_value_without_repeating_the_operation(
    database_url: str,
) -> None:
    operation_calls = 0
    handler_calls = 0

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue(
            "checkpoint.replay",
            {},
            EnqueueOptions(max_attempts=2, retry_policy={"type": "fixed", "delayMs": 1}),
        )
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> dict[str, object]:
            nonlocal handler_calls, operation_calls
            handler_calls += 1

            def prepare() -> dict[str, int]:
                nonlocal operation_calls
                operation_calls += 1
                return {"prepared": operation_calls}

            prepared = context.checkpoint("prepare", prepare)
            if handler_calls == 1:
                raise RuntimeError("retry after the durable boundary")
            return {"prepared": prepared}

        def checkpoint_worker() -> Worker:
            # A worker ticks on its first sweep and, with this interval, never again. A shorter
            # interval lets a slow first pass tick after the failure, promote the retry, and run
            # the second attempt itself.
            return Worker(
                worker_pool,
                worker_name="python-checkpoint-worker",
                maintenance_interval_ms=3_600_000,
            ).handle("checkpoint.replay", handle)

        assert checkpoint_worker().run_once() is True
        assert handler_calls == 1
        eventually(
            lambda: (
                worker_connection.execute(
                    "SELECT state = 'scheduled' AND run_at <= clock_timestamp() "
                    "FROM workhorse.task_runtime WHERE task_id = %s",
                    (task_id,),
                ).fetchone()
                == (True,)
            ),
            "the retry never came due",
        )
        # The next worker's first tick promotes the due retry, and its claim replays the checkpoint.
        assert checkpoint_worker().run_once() is True

        outcome = worker_connection.execute(
            "SELECT state, current_attempt, result FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone()
        assert outcome == ("succeeded", 2, {"prepared": {"prepared": 1}})
        assert handler_calls == 2
        assert operation_calls == 1


def test_durable_sleeps_release_ownership_and_survive_a_swallowed_sentinel(
    database_url: str,
) -> None:
    handler_calls = 0
    conflicts: list[WaitConflictError] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue("wait.replay", {})
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> dict[str, int]:
            nonlocal handler_calls
            handler_calls += 1
            with suppress(BaseException):
                context.sleep("relative", 30_000)
            if handler_calls >= 2:
                try:
                    context.sleep_until("relative", datetime.now(UTC) - timedelta(seconds=1))
                except WaitConflictError as error:
                    conflicts.append(error)
                context.sleep_until("absolute", datetime.now(UTC) - timedelta(seconds=1))
            return {"handlerCalls": handler_calls}

        worker = Worker(
            worker_pool, worker_name="python-wait-worker", maintenance_interval_ms=100
        ).handle("wait.replay", handle)

        assert worker.run_once() is True
        suspended = worker_connection.execute(
            "SELECT state, current_attempt, worker_id, fence_token FROM workhorse.task_runtime "
            "WHERE task_id = %s",
            (task_id,),
        ).fetchone()
        assert suspended == ("scheduled", 1, None, 0)
        assert worker_connection.execute(
            "SELECT count(*) FROM workhorse.attempt_history WHERE task_id = %s", (task_id,)
        ).fetchone() == (0,)

        worker_connection.execute(
            "UPDATE workhorse.task_wait SET wake_at = clock_timestamp() - interval '1 millisecond' "
            "WHERE task_id = %s AND wait_name = 'relative'",
            (task_id,),
        )
        worker_connection.execute(
            "UPDATE workhorse.task_runtime "
            "SET run_at = clock_timestamp() - interval '1 millisecond' "
            "WHERE task_id = %s",
            (task_id,),
        )
        sleep(0.1)
        assert worker.run_once() is True
        outcome = worker_connection.execute(
            "SELECT state, current_attempt, result FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone()
        assert outcome == ("succeeded", 1, {"handlerCalls": 2})
        assert len(conflicts) == 1
        assert conflicts[0].task_id == task_id


def test_checkpoint_conflict_is_typed_at_the_handler_context(database_url: str) -> None:
    conflicts: list[CheckpointConflictError] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
        psycopg.connect(database_url, autocommit=True) as competing_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue("checkpoint.conflict", {})
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> dict[str, bool]:
            assert context.get_checkpoint("prepare") is None
            saved = competing_connection.execute(
                "SELECT status FROM workhorse.save_checkpoint_v1(%s, %s, %s, %s, %s)",
                (task_id, worker.worker_id, context.task.fence_token, "prepare", '{"v":1}'),
            ).fetchone()
            assert saved == ("saved",)
            try:
                context.checkpoint("prepare", lambda: {"v": 2})
            except CheckpointConflictError as error:
                conflicts.append(error)
            return {"conflict": True}

        worker = Worker(worker_pool, worker_name="python-conflict-worker").handle(
            "checkpoint.conflict", handle
        )
        assert worker.run_once() is True
        assert len(conflicts) == 1
        assert conflicts[0].task_id == task_id
        assert conflicts[0].checkpoint_name == "prepare"


def test_concurrent_same_name_checkpoints_share_one_operation(database_url: str) -> None:
    operation_started = Event()
    release_operation = Event()
    operation_calls = 0

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue("checkpoint.concurrent", {})
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> dict[str, object]:
            nonlocal operation_calls
            values: list[object] = []
            errors: list[BaseException] = []

            def operation() -> dict[str, int]:
                nonlocal operation_calls
                operation_calls += 1
                operation_started.set()
                assert release_operation.wait(timeout=5)
                return {"call": operation_calls}

            def run_checkpoint() -> None:
                try:
                    values.append(context.checkpoint("shared", operation))
                except BaseException as error:
                    errors.append(error)

            first = Thread(target=run_checkpoint)
            second = Thread(target=run_checkpoint)
            first.start()
            assert operation_started.wait(timeout=5)
            second.start()
            sleep(0.02)
            release_operation.set()
            first.join(timeout=5)
            second.join(timeout=5)
            assert errors == []
            return {"values": values}

        worker = Worker(worker_pool, worker_name="python-coalesce-worker").handle(
            "checkpoint.concurrent", handle
        )
        assert worker.run_once() is True
        assert operation_calls == 1
        outcome = worker_connection.execute(
            "SELECT result FROM workhorse.task_outcome WHERE task_id = %s", (task_id,)
        ).fetchone()
        assert outcome == ({"values": [{"call": 1}, {"call": 1}]},)


def test_checkpoint_rejects_a_stale_fence_with_its_specific_error(database_url: str) -> None:
    observed: list[CheckpointLeaseLostError] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
        psycopg.connect(database_url, autocommit=True) as competing_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue("checkpoint.stale", {})
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> dict[str, bool]:
            completed = competing_connection.execute(
                "SELECT workhorse.complete_v1(%s, %s, %s, %s)",
                (task_id, worker.worker_id, context.task.fence_token, "{}"),
            ).fetchone()
            assert completed == (True,)
            try:
                context.checkpoint("too-late", lambda: {"saved": False})
            except CheckpointLeaseLostError as error:
                observed.append(error)
            return {"ignored": True}

        worker = Worker(worker_pool, worker_name="python-stale-checkpoint-worker").handle(
            "checkpoint.stale", handle
        )
        assert worker.run_once() is True
        assert len(observed) == 1
        assert observed[0].task_id == task_id
        assert observed[0].checkpoint_name == "too-late"


def test_handler_context_reports_and_reads_latest_progress(database_url: str) -> None:
    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue("progress.report", {})
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> object:
            assert context.get_progress() is None
            updated = context.set_progress({"stage": "reading"})
            observed = context.get_progress()
            assert observed is updated
            assert observed.task_id == task_id
            assert observed.revision == 1
            return observed.value

        worker = Worker(worker_pool, worker_name="python-progress-worker").handle(
            "progress.report", handle
        )
        assert worker.run_once() is True
        assert worker_connection.execute(
            "SELECT progress_value, revision FROM workhorse.task_progress WHERE task_id = %s",
            (task_id,),
        ).fetchone() == ({"stage": "reading"}, 1)


def test_handler_context_returns_typed_progress_errors(database_url: str) -> None:
    observed_rate_limits: list[ProgressRateLimitError] = []
    observed_lease_losses: list[ProgressLeaseLostError] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
        psycopg.connect(database_url, autocommit=True) as competing_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue("progress.errors", {})
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> None:
            context.set_progress({"step": 1})
            competing_connection.execute(
                "UPDATE workhorse.task_progress "
                "SET updated_at = clock_timestamp() + interval '1 second' WHERE task_id = %s",
                (task_id,),
            )
            try:
                context.set_progress({"step": 2})
            except ProgressRateLimitError as error:
                observed_rate_limits.append(error)
            completed = competing_connection.execute(
                "SELECT workhorse.complete_v1(%s, %s, %s, %s)",
                (task_id, worker.worker_id, context.task.fence_token, "{}"),
            ).fetchone()
            assert completed == (True,)
            try:
                context.set_progress({"step": 3})
            except ProgressLeaseLostError as error:
                observed_lease_losses.append(error)

        worker = Worker(worker_pool, worker_name="python-progress-errors").handle(
            "progress.errors", handle
        )
        assert worker.run_once() is True

    assert len(observed_rate_limits) == 1
    assert observed_rate_limits[0].task_id == task_id
    assert observed_rate_limits[0].retry_after_ms > 0
    assert len(observed_lease_losses) == 1
    assert observed_lease_losses[0].task_id == task_id


def test_registered_handler_claims_exclusively_and_records_its_result(database_url: str) -> None:
    handler_started = Event()
    release_handler = Event()
    worker_error: list[BaseException] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as first_connection,
        psycopg.connect(database_url, autocommit=True) as second_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue("email.send", {"to": "reader@example.com"})
        enqueue_connection.commit()

        first_worker = Worker(worker_pool, worker_name="python-worker-one")

        def handle(payload: Any, _context: object) -> dict[str, object]:
            handler_started.set()
            assert release_handler.wait(timeout=5)
            return {"deliveredTo": payload["to"]}

        first_worker.handle("email.send", handle)

        def run_first_worker() -> None:
            try:
                assert first_worker.run_once() is True
            except BaseException as error:
                worker_error.append(error)

        thread = Thread(target=run_first_worker)
        thread.start()
        assert handler_started.wait(timeout=5)

        second_called = False

        def handle_second(_payload: object, _context: object) -> None:
            nonlocal second_called
            second_called = True

        second_worker = Worker(worker_pool, worker_name="python-worker-two").handle(
            "email.send", handle_second
        )
        assert second_worker.run_once() is False

        release_handler.set()
        thread.join(timeout=5)
        assert not thread.is_alive()
        assert worker_error == []
        assert second_called is False

        outcome = second_connection.execute(
            "SELECT state, result FROM workhorse.task_outcome WHERE task_id = %s", (task_id,)
        ).fetchone()
        assert outcome == ("succeeded", {"deliveredTo": "reader@example.com"})


def test_run_once_refills_a_bounded_concurrency_slot(database_url: str) -> None:
    started: list[int] = []
    releases = [Event(), Event(), Event()]
    two_started = Event()
    third_started = Event()
    worker_error: list[BaseException] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        queue = Queue(enqueue_connection)
        task_ids = [queue.enqueue("bounded", {"sequence": sequence}) for sequence in range(3)]
        enqueue_connection.commit()

        def handle(payload: Any, _context: object) -> dict[str, int]:
            sequence = int(payload["sequence"])
            started.append(sequence)
            if len(started) == 2:
                two_started.set()
            if len(started) == 3:
                third_started.set()
            assert releases[sequence].wait(timeout=5)
            return {"sequence": sequence}

        worker = Worker(
            worker_pool,
            worker_name="python-bounded-worker",
            concurrency=2,
        ).handle("bounded", handle)

        def run_worker() -> None:
            try:
                assert worker.run_once() is True
            except BaseException as error:
                worker_error.append(error)

        thread = Thread(target=run_worker)
        thread.start()
        assert two_started.wait(timeout=5)
        assert len(started) == 2

        releases[started[0]].set()
        assert third_started.wait(timeout=5)
        assert len(started) == 3

        for release in releases:
            release.set()
        thread.join(timeout=5)
        assert not thread.is_alive()
        assert worker_error == []

        outcomes = worker_connection.execute(
            "SELECT task_id::text, state FROM workhorse.task_outcome "
            "WHERE task_id = ANY(%s::uuid[]) ORDER BY task_id",
            (task_ids,),
        ).fetchall()
        assert outcomes == sorted((task_id, "succeeded") for task_id in task_ids)


@pytest.mark.parametrize("late_priority", [None, 50], ids=["members-on-time", "one-member-late"])
def test_batch_handler_orders_members_and_settles_each_outcome(
    database_url: str, late_priority: int | None
) -> None:
    delivered: list[tuple[int, str]] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        queue = Queue(enqueue_connection)
        tasks = [
            queue.enqueue(
                "email.batch",
                {"priority": priority},
                EnqueueOptions(priority=priority, max_attempts=1),
            )
            for priority in (10, 90, 50)
        ]
        enqueue_connection.commit()

        def handle_batch(items: Any) -> list[dict[str, object]]:
            delivered.extend((item.payload["priority"], item.context.task.queue) for item in items)
            assert all(not hasattr(item.context, "sleep") for item in items)
            return [
                {"status": "succeeded", "result": {"position": 0}},
                {"status": "failed", "error": RuntimeError("provider rejected member")},
                {"status": "succeeded", "result": {"position": 2}},
            ]

        worker = Worker(
            worker_pool,
            worker_name="python-batch-worker",
            concurrency=3,
        ).handle_batch(
            "email.batch",
            max_size=3,
            # The batch must hold all three members. A short linger dispatches the first members
            # without a member that starts late, as on a loaded host. The handler then returns three
            # outcomes for fewer tasks, and the arity check fails the batch. A full batch dispatches
            # as soon as its third member arrives, so the long linger costs no time.
            linger_ms=60_000,
            handler=handle_batch,
        )
        # The probe holds one member for 300 ms before it joins the batch, as a loaded host can.
        join_batch = worker._handlers["email.batch"]

        def join_batch_late(payload: Any, context: HandlerContext) -> Any:
            if payload["priority"] == late_priority:
                sleep(0.3)
            return join_batch(payload, context)

        worker._handlers["email.batch"] = join_batch_late

        assert worker.run_once() is True
        assert delivered == [(90, "default"), (50, "default"), (10, "default")]

        outcomes = worker_connection.execute(
            "SELECT task_id::text, state, result, error->>'message' "
            "FROM workhorse.task_outcome WHERE task_id = ANY(%s::uuid[])",
            (tasks,),
        ).fetchall()
        by_task = {row[0]: row[1:] for row in outcomes}
        assert by_task[tasks[1]] == ("succeeded", {"position": 0}, None)
        assert by_task[tasks[2]] == ("failed", None, "provider rejected member")
        assert by_task[tasks[0]] == ("succeeded", {"position": 2}, None)

        evidence = worker_connection.execute(
            "SELECT event_type, count(*) FROM workhorse.task_event "
            "WHERE task_id = ANY(%s::uuid[]) AND event_type = 'batch_dispatched' "
            "GROUP BY event_type",
            (tasks,),
        ).fetchall()
        assert evidence == [("batch_dispatched", 3)]


def test_batch_handler_keeps_queues_separate_until_linger_expires(database_url: str) -> None:
    batches: list[list[tuple[str, int]]] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        queue = Queue(enqueue_connection)
        for queue_name, value in (("email", 1), ("billing", 2)):
            queue.enqueue(
                "provider.batch",
                {"value": value},
                EnqueueOptions(queue=queue_name),
            )
        enqueue_connection.commit()

        started_at = monotonic()

        def handle_batch(items: Any) -> list[dict[str, object]]:
            assert monotonic() - started_at >= 0.05
            batches.append([(item.context.task.queue, item.payload["value"]) for item in items])
            return [{"status": "succeeded", "result": None} for _item in items]

        worker = Worker(
            worker_pool,
            queues=("email", "billing"),
            worker_name="python-partial-batch-worker",
            concurrency=2,
        ).handle_batch("provider.batch", max_size=2, linger_ms=80, handler=handle_batch)

        assert worker.run_once() is True
        assert sorted(batches) == [[("billing", 2)], [("email", 1)]]


def test_batch_handler_failure_shapes_fail_every_member(database_url: str) -> None:
    class BatchAbort(BaseException):
        pass

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        queue = Queue(enqueue_connection)
        tasks_by_type = {
            task_type: [
                queue.enqueue(task_type, {"value": value}, EnqueueOptions(max_attempts=1))
                for value in (1, 2)
            ]
            for task_type in ("batch.thrown", "batch.arity", "batch.invalid", "batch.abort")
        }
        enqueue_connection.commit()

        def thrown(_items: Any) -> list[dict[str, object]]:
            raise RuntimeError("provider batch failed")

        def aborted(_items: Any) -> list[dict[str, object]]:
            raise BatchAbort("provider aborted batch")

        worker = Worker(
            worker_pool,
            worker_name="python-invalid-batch-worker",
            concurrency=6,
        )
        # Each batch must hold both of its members. A short linger dispatches a member alone when
        # its peer starts late, as on a loaded host or when it waits for a free slot. The arity
        # handler then returns 1 outcome for 1 task, and the task succeeds. A full batch dispatches
        # as soon as its second member arrives, so the long linger costs no time. Four batch types
        # hold at most four waiting members, so a peer always finds one of the six slots free.
        worker.handle_batch("batch.thrown", max_size=2, linger_ms=60_000, handler=thrown)
        worker.handle_batch(
            "batch.arity",
            max_size=2,
            linger_ms=60_000,
            handler=lambda _items: [{"status": "succeeded", "result": None}],
        )
        worker.handle_batch(
            "batch.invalid",
            max_size=2,
            linger_ms=60_000,
            handler=lambda _items: [
                {"status": "unknown", "result": None},
                {"status": "succeeded", "result": None},
            ],
        )
        worker.handle_batch("batch.abort", max_size=2, linger_ms=60_000, handler=aborted)

        assert worker.run_once() is True
        all_tasks = [task_id for tasks in tasks_by_type.values() for task_id in tasks]
        outcomes = worker_connection.execute(
            "SELECT task_id::text, state, error->>'message' FROM workhorse.task_outcome "
            "WHERE task_id = ANY(%s::uuid[])",
            (all_tasks,),
        ).fetchall()
        assert {row[1] for row in outcomes} == {"failed"}
        messages = {row[0]: row[2] for row in outcomes}
        assert {messages[task_id] for task_id in tasks_by_type["batch.thrown"]} == {
            "provider batch failed"
        }
        assert all(
            "returned 1 outcomes for 2 tasks" in messages[task_id]
            for task_id in tasks_by_type["batch.arity"]
        )
        assert all(
            "invalid outcome at index 0" in messages[task_id]
            for task_id in tasks_by_type["batch.invalid"]
        )
        assert all(
            "raised BatchAbort: provider aborted batch" in messages[task_id]
            for task_id in tasks_by_type["batch.abort"]
        )

        evidence_count = worker_connection.execute(
            "SELECT count(*) FROM workhorse.task_event "
            "WHERE task_id = ANY(%s::uuid[]) AND event_type = 'batch_failed'",
            (all_tasks,),
        ).fetchone()
        assert evidence_count == (8,)


def test_batch_evidence_failure_does_not_change_settlement(database_url: str) -> None:
    class EvidenceFailingCursor:
        def __init__(self, cursor: object) -> None:
            self.cursor = cursor

        @property
        def description(self) -> object:
            return self.cursor.description  # type: ignore[union-attr]

        def __enter__(self) -> EvidenceFailingCursor:
            self.cursor.__enter__()  # type: ignore[union-attr]
            return self

        def __exit__(self, *args: object) -> object:
            return self.cursor.__exit__(*args)  # type: ignore[union-attr]

        def execute(self, query: str, parameters: object = ()) -> object:
            if "record_batch_dispatch_v1" in query:
                raise RuntimeError("evidence store unavailable")
            return self.cursor.execute(query, parameters)  # type: ignore[union-attr]

        def fetchall(self) -> object:
            return self.cursor.fetchall()  # type: ignore[union-attr]

    class EvidenceFailingConnection:
        autocommit = True

        def __init__(self, connection: object) -> None:
            self.connection = connection

        def cursor(self, *, row_factory: Any = None) -> EvidenceFailingCursor:
            return EvidenceFailingCursor(self.connection.cursor(row_factory=row_factory))  # type: ignore[union-attr]

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        queue = Queue(enqueue_connection)
        tasks = [queue.enqueue("batch.no-evidence", {"value": value}) for value in (1, 2)]
        enqueue_connection.commit()

        worker = Worker(
            worker_pool,
            worker_name="python-evidence-failure-worker",
            concurrency=2,
            _executor=SyncExecutor(EvidenceFailingConnection(worker_connection)),  # type: ignore[arg-type]
        ).handle_batch(
            "batch.no-evidence",
            max_size=2,
            linger_ms=100,
            handler=lambda items: [
                {"status": "succeeded", "result": item.payload} for item in items
            ],
        )

        assert worker.run_once() is True
        outcomes = worker_connection.execute(
            "SELECT state, result FROM workhorse.task_outcome "
            "WHERE task_id = ANY(%s::uuid[]) ORDER BY result->>'value'",
            (tasks,),
        ).fetchall()
        assert outcomes == [("succeeded", {"value": 1}), ("succeeded", {"value": 2})]


def test_batch_member_cancellation_does_not_disturb_its_peer(database_url: str) -> None:
    handler_errors: list[BaseException] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
        psycopg.connect(database_url, autocommit=True) as operator_connection,
    ):
        queue = Queue(enqueue_connection)
        canceled_task = queue.enqueue("batch.cancel", {"cancel": True})
        completed_task = queue.enqueue("batch.cancel", {"cancel": False})
        enqueue_connection.commit()

        def handle_batch(items: Any) -> list[dict[str, object]]:
            try:
                canceled = next(item for item in items if item.payload["cancel"] is True)
                status = operator_connection.execute(
                    "SELECT status FROM workhorse.cancel_v1(%s::uuid, %s::text, %s::text)",
                    (canceled.context.task.id, "batch-test", "member canceled"),
                ).fetchone()
                assert status == ("cancel_requested",)
                assert canceled.context.cancellation.wait(timeout=30)
                assert isinstance(canceled.context.cancellation.reason, CancellationRequestedError)
                peer = next(item for item in items if item.payload["cancel"] is False)
                assert not peer.context.cancellation.cancelled
            except BaseException as error:
                # If the handler raises, Workhorse fails the whole batch, and the peer gets a retry
                # and no outcome. The test keeps the error, so that a failure names it.
                handler_errors.append(error)
                raise
            return [
                {"status": "succeeded", "result": {"cancel": item.payload["cancel"]}}
                for item in items
            ]

        worker = Worker(
            worker_pool,
            worker_name="python-batch-cancellation-worker",
            concurrency=2,
            # The worker sees the cancel request only in an accepted heartbeat round. A 500 ms
            # interval gives each round a 375 ms bound. The handler waits 30 s for the request, and
            # the lease is longer than that wait, so it cannot lapse first.
            lease_ms=60_000,
            heartbeat_ms=500,
        ).handle_batch(
            "batch.cancel",
            max_size=2,
            # The batch must hold both members. A short linger dispatches a member alone when its
            # peer starts late, as on a loaded host. Each handler call then finds no matching item,
            # and next() raises StopIteration. A full batch dispatches as soon as its second member
            # arrives, so the long linger costs no time.
            linger_ms=60_000,
            handler=handle_batch,
        )

        assert worker.run_once() is True
        assert handler_errors == []
        outcomes = worker_connection.execute(
            "SELECT task_id::text, state, result, error->>'reason' "
            "FROM workhorse.task_outcome WHERE task_id = ANY(%s::uuid[])",
            ([canceled_task, completed_task],),
        ).fetchall()
        by_task = {row[0]: row[1:] for row in outcomes}
        assert by_task[canceled_task] == ("canceled", None, "member canceled")
        assert by_task[completed_task] == ("succeeded", {"cancel": False}, None)


@pytest.mark.parametrize(
    "late_timed", [None, True, False], ids=["members-on-time", "timed-late", "peer-late"]
)
def test_batch_member_timeout_does_not_disturb_its_peer(
    database_url: str, late_timed: bool | None
) -> None:
    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
        psycopg.connect(database_url, autocommit=True) as operator_connection,
    ):
        queue = Queue(enqueue_connection)
        # The execution timeout starts when the worker claims the task, and it also runs while the
        # timed member waits for its peer. A short timeout ends that wait before a late peer
        # arrives, and the peer then goes to the handler alone. Thus the timeout is long, and the
        # handler makes it due only after the batch holds both members.
        timed_task = queue.enqueue(
            "batch.timeout",
            {"timed": True},
            EnqueueOptions(execution_timeout_ms=60_000, max_attempts=1),
        )
        completed_task = queue.enqueue(
            "batch.timeout",
            {"timed": False},
            EnqueueOptions(max_attempts=1),
        )
        enqueue_connection.commit()

        def handle_batch(items: Any) -> list[dict[str, object]]:
            timed = next(item for item in items if item.payload["timed"] is True)
            # The timeout is now due in PostgreSQL. The next heartbeat round reports it, and the
            # worker ends the timed member with an execution timeout.
            updated = operator_connection.execute(
                "UPDATE workhorse.task_runtime SET attempt_timeout_at = clock_timestamp() "
                "WHERE task_id = %s AND state = 'active'",
                (timed.context.task.id,),
            )
            assert updated.rowcount == 1
            assert timed.context.cancellation.wait(timeout=5)
            assert isinstance(timed.context.cancellation.reason, ExecutionTimeoutError)
            return [
                {"status": "succeeded", "result": {"timed": item.payload["timed"]}}
                for item in items
            ]

        worker = Worker(
            worker_pool,
            worker_name="python-batch-timeout-worker",
            concurrency=2,
            # The peer must keep its lease until the batch ends. A 400 ms interval in a 500 ms lease
            # leaves no margin for one slow round. The lease is longer than the handler's 5 s wait.
            lease_ms=10_000,
            heartbeat_ms=100,
        ).handle_batch(
            "batch.timeout",
            max_size=2,
            # The batch must hold both members. A full batch dispatches as soon as its second member
            # arrives, so the long linger costs no time.
            linger_ms=60_000,
            handler=handle_batch,
        )
        # The probe holds one member for 300 ms before it joins the batch, as a loaded host can.
        join_batch = worker._handlers["batch.timeout"]

        def join_batch_late(payload: Any, context: HandlerContext) -> Any:
            if payload["timed"] is late_timed:
                sleep(0.3)
            return join_batch(payload, context)

        worker._handlers["batch.timeout"] = join_batch_late

        assert worker.run_once() is True
        outcomes = worker_connection.execute(
            "SELECT task_id::text, state, result, error->>'name' "
            "FROM workhorse.task_outcome WHERE task_id = ANY(%s::uuid[])",
            ([timed_task, completed_task],),
        ).fetchall()
        by_task = {row[0]: row[1:] for row in outcomes}
        assert by_task[timed_task] == ("failed", None, "ExecutionTimeout")
        assert by_task[completed_task] == ("succeeded", {"timed": False}, None)


def test_batch_registration_validates_capacity_and_linger(database_url: str) -> None:
    with psycopg.connect(database_url, autocommit=True) as worker_connection:
        worker = Worker(worker_pool, concurrency=2)

        def handler(_items: object) -> list[object]:
            return []

        with pytest.raises(ValueError, match="max_size must be an integer"):
            worker.handle_batch("invalid", handler, max_size=0, linger_ms=1)
        with pytest.raises(ValueError, match="must not exceed worker concurrency"):
            worker.handle_batch("invalid", handler, max_size=3, linger_ms=1)
        with pytest.raises(ValueError, match="linger_ms must be an integer"):
            worker.handle_batch("invalid", handler, max_size=2, linger_ms=-1)


def test_run_once_rotates_claims_across_queues(database_url: str) -> None:
    handled_queues: list[str] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        queue = Queue(enqueue_connection)
        for sequence in range(3):
            queue.enqueue("rotated", {"sequence": sequence}, EnqueueOptions(queue="busy"))
        queue.enqueue("rotated", {"sequence": 3}, EnqueueOptions(queue="quiet"))
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> None:
            handled_queues.append(context.task.queue)

        worker = Worker(
            worker_pool,
            queues=("busy", "quiet"),
            worker_name="python-rotation-worker",
        ).handle("rotated", handle)

        assert worker.run_once() is True
        assert worker.run_once() is False

        assert handled_queues == ["busy", "quiet", "busy", "busy"]


def test_run_pauses_resumes_and_drains_active_slots(database_url: str) -> None:
    started: list[int] = []
    handler_threads: list[Thread] = []
    releases = [Event(), Event(), Event()]
    two_started = Event()
    third_started = Event()
    run_finished = Event()
    worker_error: list[BaseException] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        queue = Queue(enqueue_connection)
        task_ids = [queue.enqueue("controlled", {"sequence": sequence}) for sequence in range(3)]
        enqueue_connection.commit()

        def handle(payload: Any, _context: object) -> None:
            sequence = int(payload["sequence"])
            started.append(sequence)
            handler_threads.append(current_thread())
            if len(started) == 2:
                two_started.set()
            if len(started) == 3:
                third_started.set()
            assert releases[sequence].wait(timeout=5)

        worker = Worker(
            worker_pool,
            worker_name="python-controlled-worker",
            concurrency=2,
            # Only the wake of resume() can start the third task within the 5 s wait below. Without
            # it, the paused loop of a listening worker waits a full poll interval of about 60 s.
            poll_ms=60_000,
            registry_interval_ms=60_000,
        ).handle("controlled", handle)

        class ObservedWake(Event):
            """The run loop's wake event. It shows when the loop waits long with no wake set.

            One lock covers clear(), the start and end of wait(), and the check. Thus the check
            cannot combine a wait of one pass with the clear of the next pass.
            """

            def __init__(self) -> None:
                super().__init__()
                self._observed = Lock()
                self._wait_ends_at: float | None = None

            def clear(self) -> None:
                with self._observed:
                    super().clear()

            def wait(self, timeout: float | None = None) -> bool:
                with self._observed:
                    self._wait_ends_at = float("inf") if timeout is None else monotonic() + timeout
                try:
                    return super().wait(timeout)
                finally:
                    with self._observed:
                        self._wait_ends_at = None

            def waits_long_without_wake(self) -> bool:
                # Before the listener listens, the loop waits at most about 5.5 s. Only the
                # listening loop's wait of about 60 s outlasts the 5 s wait for the third task.
                with self._observed:
                    ends_at = self._wait_ends_at
                    return (
                        ends_at is not None and ends_at - monotonic() > 10 and not super().is_set()
                    )

        # The loop reads the pause after it clears its wake, and waits only after that read.
        wake = ObservedWake()
        worker._wake = wake

        def run_worker() -> None:
            try:
                worker.run()
            except BaseException as error:
                worker_error.append(error)
            finally:
                run_finished.set()

        thread = Thread(target=run_worker)
        thread.start()
        try:
            assert two_started.wait(timeout=5)

            worker.pause()
            assert worker.is_paused() is True
            for sequence in started:
                releases[sequence].set()
            assert not third_started.wait(timeout=0.2)

            # The exit of each released handler wakes the loop too. A handler thread ends after its
            # wake. Thus the test joins both, and then waits until the paused loop waits again.
            for handler_thread in list(handler_threads):
                handler_thread.join(timeout=5)
                assert not handler_thread.is_alive()
            # A slow listener start can cost one short wait first, so this check allows 15 s.
            eventually(
                wake.waits_long_without_wake,
                "the paused loop never started a long wait after the handlers ended",
                timeout_s=15,
            )
            assert not third_started.is_set()

            worker.resume()
            assert worker.is_paused() is False
            # A claim commit comes before the third task starts. Under load, it can take more than 1 s.
            assert third_started.wait(timeout=5)

            worker.stop()
            assert not run_finished.wait(timeout=0.2)
            releases[started[2]].set()
            # A stop can spend its whole stop budget, max(heartbeat_ms, 5 s), on a claim in flight,
            # maintenance, or the draining registry refresh. The default 30 s lease gives a heartbeat
            # interval of 10 s, so the budget is 10 s. The 1 s cleanup window and a margin follow.
            assert run_finished.wait(timeout=15), (
                "the run did not finish within the stop budget of 10 s plus a margin of 5 s"
            )
            thread.join(timeout=5)
            assert not thread.is_alive()
            assert worker_error == []
        finally:
            # A failed assertion must not leave the worker running and keep the process alive.
            for release in releases:
                release.set()
            worker.stop()
            thread.join(timeout=15)

        outcomes = worker_connection.execute(
            "SELECT task_id::text, state FROM workhorse.task_outcome "
            "WHERE task_id = ANY(%s::uuid[]) ORDER BY task_id",
            (task_ids,),
        ).fetchall()
        assert outcomes == sorted((task_id, "succeeded") for task_id in task_ids)


def test_worker_deregisters_after_a_periodic_registration_that_outlives_the_stop(
    database_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """SM-1867: a late periodic registration must not bring back the row of a stopped run."""
    worker_id = "python-late-periodic-registration"
    held = Event()
    gate = Event()
    late_write_done = Event()
    registrations = 0
    send = PooledSyncExecutor.rows

    def gated_rows(executor: PooledSyncExecutor, statement: Any, parameters: Any = ()) -> list[Any]:
        nonlocal registrations
        if statement is not STATEMENTS.register_worker:
            return send(executor, statement, parameters)
        registrations += 1
        # The first refresh registers the run. Hold one periodic refresh, as a full pool does.
        if registrations == 1 or parameters[14] is True or held.is_set():
            return send(executor, statement, parameters)
        held.set()
        assert gate.wait(60)
        try:
            return send(executor, statement, parameters)
        finally:
            late_write_done.set()

    monkeypatch.setattr(PooledSyncExecutor, "rows", gated_rows)
    worker = Worker(worker_pool, worker_name=worker_id, poll_ms=10, registry_interval_ms=100)
    errors: list[BaseException] = []

    def run_worker() -> None:
        try:
            worker.run()
        except BaseException as error:
            errors.append(error)

    def registered() -> bool:
        with psycopg.connect(database_url, autocommit=True) as connection:
            row = connection.execute(
                "SELECT 1 FROM workhorse.worker_registry WHERE worker_id = %s", (worker.worker_id,)
            ).fetchone()
        return row is not None

    thread = Thread(target=run_worker)
    thread.start()
    try:
        eventually(held.is_set, "the worker never sent a periodic registration")
        assert registered()
        worker.stop()
        # The run ends by its stop deadline and cleanup window, while the refresh still waits.
        thread.join(timeout=15)
        assert not thread.is_alive()
    finally:
        gate.set()
    assert errors == []
    assert late_write_done.wait(10)
    eventually(lambda: not registered(), "the late registration left the row of the stopped run")


def test_worker_deregisters_after_a_first_registration_that_commits_during_the_drain(
    database_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """SM-1867: a first registration that passes its deadline and commits later leaves no row."""
    worker_id = "python-late-first-registration"
    queue_name = "python-late-first-registration"
    held = Event()
    gate = Event()
    late_write_done = Event()
    handler_started = Event()
    release_handler = Event()
    draining = Event()
    send = PooledSyncExecutor.rows

    def gated_rows(executor: PooledSyncExecutor, statement: Any, parameters: Any = ()) -> list[Any]:
        if statement is not STATEMENTS.register_worker or held.is_set():
            return send(executor, statement, parameters)
        # Hold the first registration past its deadline, so no refresh of the run succeeds.
        held.set()
        assert gate.wait(60)
        try:
            return send(executor, statement, parameters)
        finally:
            late_write_done.set()

    def handle(_payload: Any, _context: Any) -> None:
        handler_started.set()
        assert release_handler.wait(60)

    monkeypatch.setattr(PooledSyncExecutor, "rows", gated_rows)
    worker = Worker(
        worker_pool, queue=queue_name, worker_name=worker_id, poll_ms=10, registry_interval_ms=100
    ).handle("late-first-registration", handle)
    drain = worker._drain_active_threads

    def recorded_drain() -> None:
        draining.set()
        drain()

    monkeypatch.setattr(worker, "_drain_active_threads", recorded_drain)
    errors: list[BaseException] = []

    def run_worker() -> None:
        try:
            worker.run()
        except BaseException as error:
            errors.append(error)

    def registered() -> bool:
        with psycopg.connect(database_url, autocommit=True) as connection:
            row = connection.execute(
                "SELECT 1 FROM workhorse.worker_registry WHERE worker_id = %s", (worker.worker_id,)
            ).fetchone()
        return row is not None

    with psycopg.connect(database_url) as enqueue_connection:
        Queue(enqueue_connection, queue_name).enqueue("late-first-registration", {})
        enqueue_connection.commit()
    thread = Thread(target=run_worker)
    thread.start()
    try:
        eventually(held.is_set, "the worker never sent its first registration")
        assert handler_started.wait(15)
        worker.stop()
        eventually(draining.is_set, "the run never started its drain")
        # The first registration commits during the drain, after the draining refresh skipped.
        gate.set()
        assert late_write_done.wait(10)
        assert registered()
        assert worker._registered is False
    finally:
        gate.set()
        release_handler.set()
        thread.join(timeout=15)
    assert not thread.is_alive()
    assert errors == []
    eventually(lambda: not registered(), "the late first registration left the row of the run")


def test_worker_registry_delivers_remote_pause_and_deregisters(database_url: str) -> None:
    handled = Event()
    stopped = Event()
    errors: list[BaseException] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
        psycopg.connect(database_url, autocommit=True) as operator_connection,
    ):
        worker = Worker(
            worker_pool,
            queue="python-registry",
            worker_name="python-registry-worker",
            poll_ms=10,
            registry_interval_ms=100,
            schedule_namespaces=("python-schedules",),
        ).handle("registered", lambda _payload, _context: handled.set())

        def run_worker() -> None:
            try:
                worker.run()
            except BaseException as error:
                errors.append(error)
            finally:
                stopped.set()

        thread = Thread(target=run_worker)
        thread.start()
        deadline = monotonic() + 5
        while monotonic() < deadline:
            row = operator_connection.execute(
                "SELECT instance_id::text, queue_names, schedule_namespaces, "
                "client_protocol_version, sdk_language, sdk_version "
                "FROM workhorse.worker_registry WHERE worker_id = %s",
                (worker.worker_id,),
            ).fetchone()
            if row is not None:
                break
            sleep(0.01)
        assert row is not None
        first_instance_id = row[0]
        assert row[1] == ["python-registry"]
        assert row[2] == ["python-schedules"]
        # An operator deciding whether a protocol can be retired reads these, so the Python worker
        # has to name itself rather than leave the row anonymous.
        assert row[3:] == (PROTOCOL_VERSION, "python", WORKHORSE_VERSION)

        operator_connection.execute(
            "SELECT * FROM workhorse.set_worker_paused_v1(%s, true, %s, %s, %s)",
            (worker.worker_id, "test", "remote pause", "pause-request"),
        )
        deadline = monotonic() + 5
        while monotonic() < deadline:
            refreshed = operator_connection.execute(
                "SELECT last_heartbeat_at > paused_at FROM workhorse.worker_registry "
                "WHERE worker_id = %s",
                (worker.worker_id,),
            ).fetchone()
            if refreshed == (True,):
                break
            sleep(0.01)
        assert refreshed == (True,)
        # The registry statement commits before the worker reads its pause. A pass reads the pause
        # only after its refresh, so after is_paused() the loop starts no claim. A claim that
        # started before can still lease the task and run it (lifecycle.md, "Dispatch loop").
        eventually(worker.is_paused, "the worker never read the remote pause")

        def no_claim_in_flight() -> bool:
            with worker._state_lock:
                slots = worker._dispatch_slots
                return (
                    slots is not None and slots.whole_claims == 0 and not any(slots.cohort_claims)
                )

        eventually(no_claim_in_flight, "a claim from before the pause never ended")

        Queue(enqueue_connection, "python-registry").enqueue("registered", {})
        enqueue_connection.commit()
        assert not handled.wait(timeout=0.25)

        operator_connection.execute(
            "SELECT * FROM workhorse.set_worker_paused_v1(%s, false, %s, %s, %s)",
            (worker.worker_id, "test", "remote resume", "resume-request"),
        )
        assert handled.wait(timeout=5)

        worker.stop()
        assert stopped.wait(timeout=5)
        thread.join(timeout=5)
        assert not thread.is_alive()
        assert errors == []
        assert operator_connection.execute(
            "SELECT count(*) FROM workhorse.worker_registry WHERE worker_id = %s",
            (worker.worker_id,),
        ).fetchone() == (0,)

        stopped.clear()
        thread = Thread(target=run_worker)
        thread.start()
        deadline = monotonic() + 5
        while monotonic() < deadline:
            restarted = operator_connection.execute(
                "SELECT instance_id::text FROM workhorse.worker_registry WHERE worker_id = %s",
                (worker.worker_id,),
            ).fetchone()
            if restarted is not None:
                break
            sleep(0.01)
        assert restarted is not None
        assert restarted[0] != first_instance_id
        worker.stop()
        assert stopped.wait(timeout=5)
        thread.join(timeout=5)
        assert not thread.is_alive()
        assert errors == []


def test_stop_reaches_a_run_waiting_behind_an_active_pass(database_url: str) -> None:
    handler_started = Event()
    release_handler = Event()
    queued_run_started = Event()
    queued_run_finished = Event()
    worker_error: list[BaseException] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        Queue(enqueue_connection).enqueue("queued.stop", {})
        enqueue_connection.commit()

        def handle(_payload: object, _context: object) -> None:
            handler_started.set()
            assert release_handler.wait(timeout=5)

        worker = Worker(
            worker_pool,
            worker_name="python-queued-stop-worker",
            poll_ms=5_000,
        ).handle("queued.stop", handle)

        first_pass = Thread(target=worker.run_once)
        first_pass.start()
        assert handler_started.wait(timeout=5)

        def run_worker() -> None:
            queued_run_started.set()
            try:
                worker.run()
            except BaseException as error:
                worker_error.append(error)
            finally:
                queued_run_finished.set()

        queued_run = Thread(target=run_worker)
        queued_run.start()
        assert queued_run_started.wait(timeout=5)
        sleep(0.05)

        worker.stop()
        release_handler.set()

        first_pass.join(timeout=5)
        assert not first_pass.is_alive()
        assert queued_run_finished.wait(timeout=1)
        queued_run.join(timeout=5)
        assert not queued_run.is_alive()
        assert worker_error == []


def test_run_wakes_from_a_dedicated_notification_connection(database_url: str) -> None:
    listener_ready = Event()
    empty_claim_finished = Event()
    release_empty_claim = Event()
    handled = Event()
    worker_errors: list[BaseException] = []

    class DelayedCursor:
        def __init__(self, cursor: object) -> None:
            self.cursor = cursor

        @property
        def description(self) -> object:
            return self.cursor.description  # type: ignore[union-attr]

        def __enter__(self) -> DelayedCursor:
            self.cursor.__enter__()  # type: ignore[union-attr]
            return self

        def __exit__(self, *args: object) -> object:
            return self.cursor.__exit__(*args)  # type: ignore[union-attr]

        def execute(self, query: str, parameters: object = ()) -> object:
            result = self.cursor.execute(query, parameters)  # type: ignore[union-attr]
            if "workhorse.claim_many_v2" in query and not empty_claim_finished.is_set():
                empty_claim_finished.set()
                assert release_empty_claim.wait(timeout=5)
            return result

        def fetchall(self) -> object:
            return self.cursor.fetchall()  # type: ignore[union-attr]

    class DelayedConnection:
        autocommit = True

        def __init__(self, connection: object) -> None:
            self.connection = connection

        def cursor(self, *, row_factory: Any = None) -> DelayedCursor:
            return DelayedCursor(self.connection.cursor(row_factory=row_factory))  # type: ignore[union-attr]

    class ListeningConnection:
        autocommit = True

        def __init__(self) -> None:
            self.connection = psycopg.connect(database_url, autocommit=True)

        def execute(self, query: str) -> object:
            result = self.connection.execute(query)
            listener_ready.set()
            return result

        def notifies(self, *, timeout: float, stop_after: int | None = None) -> object:
            return self.connection.notifies(timeout=timeout, stop_after=stop_after)

        def close(self) -> None:
            self.connection.close()

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        worker = Worker(
            worker_pool,
            queue="notification-target",
            poll_ms=5_000,
        ).handle("notification.wake", lambda _payload, _context: handled.set())

        def run_worker() -> None:
            try:
                worker.run()
            except BaseException as error:
                worker_errors.append(error)

        thread = Thread(target=run_worker)
        thread.start()
        Queue(enqueue_connection, default_queue="notification-target").enqueue(
            "notification.wake", {}
        )
        enqueue_connection.commit()

        assert handled.wait(timeout=5)
        worker.stop()
        thread.join(timeout=5)
        assert not thread.is_alive()
        assert worker_errors == []


def test_run_keeps_polling_when_notification_connections_fail(
    database_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    handled = Event()
    notification_error = Event()
    empty_claim = Event()
    worker_errors: list[BaseException] = []

    def unavailable_listener() -> object:
        raise RuntimeError("listener capacity unavailable")

    class SilentListener(SharedTaskNotificationListener):
        """A listener that never wakes a worker, so a reconnect wake cannot find the task."""

        def _wake_all(self) -> None:
            pass

    # Every worker on a pool shares one listener (ADR 0071). This pool gets one that cannot connect.
    monkeypatch.setattr(
        worker_module,
        "_SharedTaskNotificationListener",
        lambda _connection_factory: SilentListener(unavailable_listener),
    )

    with psycopg.connect(database_url) as enqueue_connection:
        worker = Worker(
            worker_pool,
            on_notification_error=lambda _error: notification_error.set(),
        ).handle("notification.fallback", lambda _payload, _context: handled.set())

        # The worker chooses its next poll after each empty claim. The test enqueues only after
        # one empty claim, so only the poll timer can start the claim that finds the task.
        choose_wait = worker._dispatch_wait_seconds

        def observe_wait(slots: Any) -> float:
            if slots.consecutive_empty_claims > 0:
                empty_claim.set()
            return choose_wait(slots)

        monkeypatch.setattr(worker, "_dispatch_wait_seconds", observe_wait)

        def run_worker() -> None:
            try:
                worker.run()
            except BaseException as error:
                worker_errors.append(error)

        thread = Thread(target=run_worker)
        thread.start()
        try:
            assert notification_error.wait(timeout=30)
            assert empty_claim.wait(timeout=30)
            Queue(enqueue_connection).enqueue("notification.fallback", {})
            enqueue_connection.commit()

            assert handled.wait(timeout=30)
        finally:
            worker.stop()
            thread.join(timeout=30)
        assert not thread.is_alive()
        assert worker_errors == []


def test_worker_renews_ownership_while_handler_runs(database_url: str) -> None:
    lease_expiries: list[tuple[datetime, datetime]] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
        psycopg.connect(database_url, autocommit=True) as observer_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue("lease.renewed", {})
        enqueue_connection.commit()

        def lease_expiry() -> datetime:
            row = observer_connection.execute(
                "SELECT expires_at FROM workhorse.task_runtime WHERE task_id = %s "
                "UNION ALL "
                "SELECT expires_at FROM workhorse.fast_task_runtime WHERE task_id = %s",
                (task_id, task_id),
            ).fetchone()
            assert row is not None
            return row[0]

        # The handler returns only after the database clock passes the lease expiry that it saw at
        # start. So only a renewal keeps the completion accepted. The handler waits for that time,
        # not for a fixed sleep. The lease is ten heartbeats long, so it lapses only if no round
        # succeeds for 5 s. A 500 ms interval gives each round a 375 ms bound.
        def outlive_first_lease(_payload: object, _context: object) -> dict[str, bool]:
            first_expiry = lease_expiry()
            eventually(
                lambda: (
                    observer_connection.execute(
                        "SELECT clock_timestamp() > %s", (first_expiry,)
                    ).fetchone()
                    == (True,)
                ),
                "the database clock never passed the first lease expiry",
                timeout_s=30,
            )
            lease_expiries.append((first_expiry, lease_expiry()))
            return {"renewed": True}

        worker = Worker(
            worker_pool,
            worker_name="python-heartbeat-worker",
            lease_ms=5_000,
            heartbeat_ms=500,
        ).handle("lease.renewed", outlive_first_lease)

        assert worker.run_once() is True
        outcome = worker_connection.execute(
            "SELECT state, result FROM workhorse.task_outcome WHERE task_id = %s", (task_id,)
        ).fetchone()
        assert outcome == ("succeeded", {"renewed": True})
        [(first_expiry, renewed_expiry)] = lease_expiries
        assert renewed_expiry > first_expiry


@pytest.mark.parametrize("round_outage", [False, True], ids=["rounds-accepted", "rounds-fail"])
def test_worker_delivers_and_acknowledges_cancellation(
    database_url: str, monkeypatch: pytest.MonkeyPatch, round_outage: bool
) -> None:
    handler_started = Event()
    cancel_sent = Event()
    round_failed_after_cancel = Event()
    outage_over = Event()
    delivered_at: list[float] = []
    observed_reason: list[BaseException] = []
    worker_error: list[BaseException] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
        psycopg.connect(database_url, autocommit=True) as operator_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue("cancel.active", {})
        enqueue_connection.commit()

        def wait_for_cancellation(_payload: object, context: HandlerContext) -> dict[str, bool]:
            handler_started.set()
            assert context.cancellation.wait(timeout=30)
            delivered_at.append(monotonic())
            observed_reason.append(context.cancellation.reason)
            return {"ignoredCancellation": True}

        worker = Worker(
            worker_pool,
            worker_name="python-cancellation-worker",
            # The worker sees the cancel request only in an accepted heartbeat round. A 500 ms
            # interval gives each round a 375 ms bound. The handler waits 30 s for the request, and
            # the lease is longer than that wait, so it cannot lapse first.
            lease_ms=60_000,
            heartbeat_ms=500,
        ).handle("cancel.active", wait_for_cancellation)

        # In the outage case, every heartbeat round fails, as rounds do when the host stalls. The
        # outage ends only after one round fails while the cancel request is pending, so a round
        # after the outage must deliver the request.
        send_rounds = worker._heartbeat_rows

        def stalled_rounds(batches: Any, deadline: float) -> Any:
            if round_outage and not outage_over.is_set():
                if cancel_sent.is_set():
                    round_failed_after_cancel.set()
                raise TimeoutError("the test failed this heartbeat round")
            return send_rounds(batches, deadline)

        monkeypatch.setattr(worker, "_heartbeat_rows", stalled_rounds)

        def run_worker() -> None:
            try:
                assert worker.run_once() is True
            except BaseException as error:
                worker_error.append(error)

        thread = Thread(target=run_worker)
        thread.start()
        try:
            assert handler_started.wait(timeout=30)
            outage_started_at = monotonic()

            cancellation = operator_connection.execute(
                "SELECT status FROM workhorse.cancel_v1(%s::uuid, %s::text, %s::text)",
                (task_id, "operator", "deployment stopped"),
            ).fetchone()
            assert cancellation == ("cancel_requested",)
            cancel_sent.set()

            if round_outage:
                assert round_failed_after_cancel.wait(timeout=30)
                # The outage lasts at least 2 s, and no round delivers the request during it.
                sleep(max(0.0, outage_started_at + 2 - monotonic()))
                assert delivered_at == []
            outage_ended_at = monotonic()
            outage_over.set()

            thread.join(timeout=30)
            assert not thread.is_alive()
        finally:
            outage_over.set()
            thread.join(timeout=30)
        assert worker_error == []
        assert len(observed_reason) == 1
        assert isinstance(observed_reason[0], CancellationRequestedError)
        if round_outage:
            assert delivered_at[0] >= outage_ended_at

        outcome = operator_connection.execute(
            "SELECT state, error->>'reason' FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone()
        assert outcome == ("canceled", "deployment stopped")
        attempt_count = operator_connection.execute(
            "SELECT count(*) FROM workhorse.attempt_history WHERE task_id = %s", (task_id,)
        ).fetchone()
        assert attempt_count == (1,)


def test_worker_classifies_an_absolute_deadline(
    database_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    observed_reason: list[BaseException] = []
    expiration_due = Event()

    def release_expiration(_expiration_due: float | None, _retry_at: float | None) -> float:
        assert expiration_due.wait(timeout=5)
        return 0

    monkeypatch.setattr(worker_module, "_expiration_delay", release_expiration)

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
        psycopg.connect(database_url, autocommit=True) as deadline_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue(
            "deadline.active",
            {},
            EnqueueOptions(deadline=datetime.now(UTC) + timedelta(seconds=30)),
        )
        enqueue_connection.commit()

        def wait_for_deadline(_payload: object, context: HandlerContext) -> None:
            deadline_connection.execute(
                "UPDATE workhorse.task_runtime "
                "SET deadline_at = clock_timestamp() - interval '1 millisecond' "
                "WHERE task_id = %s",
                (task_id,),
            )
            expiration_due.set()
            assert context.cancellation.wait(timeout=5)
            observed_reason.append(context.cancellation.reason)
            context.cancellation.raise_if_cancelled()

        worker = Worker(
            worker_pool,
            worker_name="python-deadline-worker",
            # The lease is longer than the handler's 5 s wait, so one slow round cannot end the
            # attempt first.
            lease_ms=10_000,
            heartbeat_ms=100,
        ).handle("deadline.active", wait_for_deadline)

        assert worker.run_once() is True
        assert len(observed_reason) == 1
        assert isinstance(observed_reason[0], DeadlineExceededError)
        outcome = worker_connection.execute(
            "SELECT state, error->>'name' FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone()
        assert outcome == ("failed", "DeadlineExceeded")


def test_a_wall_clock_that_steps_back_does_not_delay_the_first_expiry_request(
    database_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """SM-1869: the worker converts the expiry to a monotonic due time once.

    The wall clock steps back 10 minutes after its first read, while the expiration thread waits
    on the lease window. The first expiry request still comes at the original due time.
    """
    expiration_seconds = 2.5
    due_at: list[float] = []

    def expiry_at_watch_start(_task: object) -> datetime:
        # The expiration thread reads the expiry when its watch starts. The lease window is at
        # most 1.5 s then, so the first wait is a lease wait. PostgreSQL has no deadline, so no
        # heartbeat round settles the attempt first.
        due_at.append(monotonic() + expiration_seconds)
        return datetime.now(UTC) + timedelta(seconds=expiration_seconds)

    monkeypatch.setattr(worker_module, "_earliest_expiration", expiry_at_watch_start)
    wall_reads: list[datetime] = []

    def stepping_wall_clock() -> datetime:
        now = datetime.now(UTC)
        wall_reads.append(now)
        return now if len(wall_reads) == 1 else now - timedelta(minutes=10)

    monkeypatch.setattr(worker_module, "_wall_now", stepping_wall_clock)
    asked_at: list[float] = []
    asked = Event()

    with psycopg.connect(database_url) as enqueue_connection:
        Queue(enqueue_connection).enqueue("expiry.wall-clock-step", {})
        enqueue_connection.commit()

    def wait_for_request(_payload: object, _context: HandlerContext) -> None:
        asked.wait(timeout=expiration_seconds + 5)

    worker = Worker(
        worker_pool,
        worker_name="python-expiry-wall-clock-worker",
        # Each lease wait is shorter than the expiry, so the thread waits on the lease first.
        lease_ms=1_500,
        heartbeat_ms=300,
    ).handle("expiry.wall-clock-step", wait_for_request)

    def record_request(_task: object, _parent_context: object) -> object:
        if current_thread().name.startswith("workhorse-expiration-"):
            asked_at.append(monotonic())
            asked.set()
        return "not_due"

    worker._expire_owned_task = record_request  # type: ignore[method-assign]

    assert worker.run_once() is True
    assert asked_at, "the expiration thread made no expiry request"
    # A wait on the wall clock would put the first request 10 minutes late.
    assert due_at[0] - 0.05 <= asked_at[0] < due_at[0] + 2.0


def test_worker_reports_its_own_deadline_settlement_before_a_later_stale_heartbeat(
    database_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A heartbeat that finds the attempt already settled by its expiration thread reads stale.

    The expiration thread settles the deadline and then stalls until that heartbeat has answered,
    which a loaded host can do on its own. The handler must still see the deadline.
    """
    observed_reason: list[BaseException] = []
    expiration_due = Event()
    heartbeat_answered = Event()

    def release_expiration(_expiration_due: float | None, _retry_at: float | None) -> float:
        assert expiration_due.wait(timeout=5)
        return 0

    monkeypatch.setattr(worker_module, "_expiration_delay", release_expiration)

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
        psycopg.connect(database_url, autocommit=True) as deadline_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue(
            "deadline.stale-heartbeat",
            {},
            EnqueueOptions(deadline=datetime.now(UTC) + timedelta(seconds=30)),
        )
        enqueue_connection.commit()

        def wait_for_deadline(_payload: object, context: HandlerContext) -> None:
            deadline_connection.execute(
                "UPDATE workhorse.task_runtime "
                "SET deadline_at = clock_timestamp() - interval '1 millisecond' "
                "WHERE task_id = %s",
                (task_id,),
            )
            expiration_due.set()
            assert context.cancellation.wait(timeout=5)
            observed_reason.append(context.cancellation.reason)
            context.cancellation.raise_if_cancelled()

        worker = Worker(
            worker_pool,
            worker_name="python-stale-heartbeat-worker",
            lease_ms=5000,
            heartbeat_ms=200,
        ).handle("deadline.stale-heartbeat", wait_for_deadline)
        original_heartbeat_rows = worker._heartbeat_rows
        original_expire = worker._expire_owned_task
        heartbeat_statuses: list[object] = []

        expiration_settled = Event()

        def observed_heartbeat_rows(batches: Any, deadline: float) -> Any:
            # Each round waits for the settlement. An earlier round can meet the expiration
            # transaction and answer busy. Its other answers wait for the lock of the stall.
            window = deadline - monotonic()
            assert expiration_settled.wait(timeout=10)
            rows = original_heartbeat_rows(batches, monotonic() + window)
            heartbeat_statuses.extend(row["status"] for row in rows)
            heartbeat_answered.set()
            return rows

        def stalled_expire(task: Any, parent_context: object) -> object:
            status = original_expire(task, parent_context)
            if status == "deadline_exceeded":
                expiration_settled.set()
                assert heartbeat_answered.wait(timeout=5)
            return status

        monkeypatch.setattr(worker, "_heartbeat_rows", observed_heartbeat_rows)
        monkeypatch.setattr(worker, "_expire_owned_task", stalled_expire)

        assert worker.run_once() is True
        assert heartbeat_statuses[0] == "stale"
        assert len(observed_reason) == 1
        assert isinstance(observed_reason[0], DeadlineExceededError)
        outcome = worker_connection.execute(
            "SELECT state, error->>'name' FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone()
        assert outcome == ("failed", "DeadlineExceeded")


def test_worker_classifies_an_execution_timeout(database_url: str) -> None:
    observed_reason: list[BaseException] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue(
            "timeout.active",
            {},
            EnqueueOptions(execution_timeout_ms=180, max_attempts=1),
        )
        enqueue_connection.commit()

        def wait_for_timeout(_payload: object, context: HandlerContext) -> None:
            assert context.cancellation.wait(timeout=5)
            observed_reason.append(context.cancellation.reason)
            context.cancellation.raise_if_cancelled()

        worker = Worker(
            worker_pool,
            worker_name="python-timeout-worker",
            # The lease is longer than the handler's 5 s wait, so one slow round cannot end the
            # attempt first.
            lease_ms=10_000,
            heartbeat_ms=100,
        ).handle("timeout.active", wait_for_timeout)

        assert worker.run_once() is True
        assert len(observed_reason) == 1
        assert isinstance(observed_reason[0], ExecutionTimeoutError)
        outcome = worker_connection.execute(
            "SELECT state, error->>'name' FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone()
        assert outcome == ("failed", "ExecutionTimeout")


def test_worker_keeps_renewing_while_its_clock_leads_the_database_expiry(
    database_url: str,
) -> None:
    """The heartbeat renews the lease while PostgreSQL answers not_due (SM-1701).

    The handler moves the stored attempt timeout 2.5 s later, so the worker clock leads it by
    more than the 2 s lease. The worker asks for the expiry until PostgreSQL reaches it. Each ask
    locks the task row, and a locked row makes the heartbeat answer busy. The handler must see
    the execution timeout, not a lost lease. The retry wait doubles from 5 ms up to 1 s, so the
    worker asks about 11 times. A fixed 5 ms retry asks hundreds of times and fails the bound.
    The timeout of 1.5 s gives the handler time to move the stored value before the local timer
    fires.
    """
    observed_reasons: list[BaseException | None] = []
    database_expiries: list[datetime] = []
    cancelled_after_expiry: list[bool] = []
    run_results: list[bool] = []
    run_errors: list[BaseException] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
        psycopg.connect(database_url, autocommit=True) as handler_connection,
    ):
        # Count each expiry request in SQL. Each test has its own scratch database, so the
        # replaced function does not reach another test.
        worker_connection.execute("CREATE SEQUENCE workhorse_test_expiry_asks")
        worker_connection.execute(
            "ALTER FUNCTION workhorse.expire_owned_v1(uuid, text, bigint) "
            "RENAME TO expire_owned_v1__counted"
        )
        worker_connection.execute(
            """
            CREATE FUNCTION workhorse.expire_owned_v1(
              p_task_id uuid, p_worker_id text, p_fence_token bigint
            ) RETURNS text LANGUAGE plpgsql AS $$
            BEGIN
              PERFORM nextval('workhorse_test_expiry_asks');
              RETURN workhorse.expire_owned_v1__counted(p_task_id, p_worker_id, p_fence_token);
            END
            $$
            """
        )
        task_id = Queue(enqueue_connection).enqueue(
            "timeout.leading-clock",
            {},
            EnqueueOptions(execution_timeout_ms=1_500, max_attempts=1),
        )
        enqueue_connection.commit()

        def wait_for_timeout(_payload: object, context: HandlerContext) -> None:
            moved = handler_connection.execute(
                "UPDATE workhorse.task_runtime "
                "SET attempt_timeout_at = attempt_timeout_at + interval '2500 milliseconds' "
                "WHERE task_id = %s AND attempt_timeout_at > clock_timestamp() "
                "RETURNING attempt_timeout_at",
                (task_id,),
            ).fetchone()
            assert moved is not None
            database_expiries.append(moved[0])
            assert context.cancellation.wait(timeout=10)
            reached = handler_connection.execute(
                "SELECT clock_timestamp() >= %s", (moved[0],)
            ).fetchone()
            assert reached is not None
            cancelled_after_expiry.append(reached[0])
            observed_reasons.append(context.cancellation.reason)
            context.cancellation.raise_if_cancelled()

        worker = Worker(
            worker_pool,
            worker_name="python-leading-clock-worker",
            lease_ms=2_000,
            heartbeat_ms=200,
            # Only the worker's own expiry request settles the timeout.
            maintenance_interval_ms=3_600_000,
        ).handle("timeout.leading-clock", wait_for_timeout)

        def run_worker() -> None:
            try:
                run_results.append(worker.run_once())
            except BaseException as error:
                run_errors.append(error)

        thread = Thread(target=run_worker)
        thread.start()
        thread.join(timeout=30)
        if thread.is_alive():
            worker.stop()
            thread.join(timeout=5)
            pytest.fail("the worker did not settle the timeout in 30 s")
        assert run_errors == []
        assert run_results == [True]
        assert len(observed_reasons) == 1
        assert isinstance(observed_reasons[0], ExecutionTimeoutError)
        assert len(database_expiries) == 1
        assert cancelled_after_expiry == [True]
        outcome = worker_connection.execute(
            "SELECT state, error->>'name' FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone()
        assert outcome == ("failed", "ExecutionTimeout")
        asks = worker_connection.execute(
            "SELECT last_value FROM workhorse_test_expiry_asks"
        ).fetchone()
        assert asks is not None
        assert asks[0] <= 20, f"the worker asked for the expiry {asks[0]} times"


def test_worker_keeps_running_after_a_lease_loss(database_url: str) -> None:
    handler_started = Event()
    observed_reasons: list[BaseException | None] = []
    worker_error: list[BaseException] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
        psycopg.connect(database_url) as blocking_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue("lease.expires", {})
        enqueue_connection.commit()

        def wait_for_lease_loss(_payload: object, context: HandlerContext) -> None:
            if context.task.attempt > 1:
                return
            handler_started.set()
            assert context.cancellation.wait(timeout=5)
            observed_reasons.append(context.cancellation.reason)
            context.cancellation.raise_if_cancelled()

        worker = (
            Worker(
                worker_pool,
                worker_name="python-stale-worker",
                # The row lock below outlasts the lease, so the lease lapses while it holds.
                # 2 * 100 ms + a 75 ms round bound is less than the lease.
                lease_ms=400,
                heartbeat_ms=100,
                poll_ms=10,
            )
            .handle("lease.expires", wait_for_lease_loss)
            .handle("lease.follow-up", lambda _payload, _context: {"ran": True})
        )

        def run_worker() -> None:
            try:
                worker.run()
            except BaseException as error:
                worker_error.append(error)

        thread = Thread(target=run_worker)
        thread.start()
        try:
            assert handler_started.wait(timeout=5)

            blocking_connection.execute(
                "SELECT task_id FROM workhorse.task_runtime WHERE task_id = %s FOR UPDATE",
                (task_id,),
            ).fetchone()
            sleep(0.6)
            blocking_connection.commit()
            eventually(lambda: len(observed_reasons) == 1, "the handler never observed the loss")
            assert isinstance(observed_reasons[0], StaleLeaseError)
            assert observed_reasons[0].task_id == task_id

            follow_up_id = Queue(enqueue_connection).enqueue("lease.follow-up", {})
            enqueue_connection.commit()
            eventually(
                lambda: (
                    worker_connection.execute(
                        "SELECT state FROM workhorse.task_outcome WHERE task_id = %s",
                        (follow_up_id,),
                    ).fetchone()
                    == ("succeeded",)
                ),
                "the worker stopped claiming after the lease loss",
            )
            assert thread.is_alive()
        finally:
            worker.stop()
            thread.join(timeout=5)
        assert not thread.is_alive()
        assert worker_error == []


def test_worker_recovers_an_expired_claim_before_dispatch(database_url: str) -> None:
    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue("lease.recovered", {})
        enqueue_connection.commit()
        abandoned = worker_connection.execute(
            "SELECT task_id FROM workhorse.claim_v1(%s::text, %s::text, %s::integer)",
            ("default", "abandoned-python-worker", 100),
        ).fetchone()
        assert abandoned is not None
        assert str(abandoned[0]) == task_id

        worker = Worker(
            worker_pool,
            worker_name="python-recovery-worker",
        ).handle("lease.recovered", lambda _payload, _context: {"recovered": True})

        eventually(worker.run_once, "the abandoned 100 ms lease was never recovered")
        outcome = worker_connection.execute(
            "SELECT state, current_attempt, result FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone()
        assert outcome == ("succeeded", 2, {"recovered": True})


def test_handler_failure_retries_on_the_database_schedule(database_url: str) -> None:
    attempts = 0

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        task_id = Queue(enqueue_connection).enqueue(
            "email.retry",
            {},
            EnqueueOptions(
                max_attempts=2,
                # The second run_once() must find no due task. A host stall shorter than this
                # delay cannot make the retry due before that claim.
                retry_policy={"type": "fixed", "delayMs": 5_000},
            ),
        )
        enqueue_connection.commit()

        def handle(_payload: object, _context: object) -> dict[str, bool]:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise RuntimeError("provider unavailable")
            return {"delivered": True}

        worker = Worker(worker_pool, worker_name="python-retry-worker").handle(
            "email.retry", handle
        )

        def database_time() -> datetime:
            row = worker_connection.execute("SELECT clock_timestamp()").fetchone()
            assert row is not None
            return row[0]

        # The failure falls between these two database times, so the schedule must too. A late
        # read cannot change this check.
        before_failure = database_time()
        assert worker.run_once() is True
        after_failure = database_time()
        assert worker.run_once() is False

        scheduled = worker_connection.execute(
            "SELECT state, current_attempt, error->>'name', error->>'message', run_at "
            "FROM workhorse.task_runtime WHERE task_id = %s",
            (task_id,),
        ).fetchone()
        assert scheduled is not None
        assert scheduled[:4] == ("scheduled", 2, "RuntimeError", "provider unavailable")
        delay = timedelta(seconds=5)
        assert before_failure + delay <= scheduled[4] <= after_failure + delay
        failed_attempt = worker_connection.execute(
            "SELECT outcome, error->>'name', error->>'message' "
            "FROM workhorse.attempt_history WHERE task_id = %s AND attempt = 1",
            (task_id,),
        ).fetchone()
        assert failed_attempt == ("retry", "RuntimeError", "provider unavailable")

        eventually(
            lambda: (
                worker_connection.execute("SELECT workhorse.promote_v1(100)").fetchone() == (1,)
            ),
            "the retry backoff never elapsed into a promotable task",
            timeout_s=30,
        )
        assert worker.run_once() is True
        assert attempts == 2

        outcome = worker_connection.execute(
            "SELECT state, current_attempt, result FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone()
        assert outcome == ("succeeded", 2, {"delivered": True})


def test_durable_sleeps_do_not_retain_handler_frames(database_url: str) -> None:
    class HandlerLocal:
        pass

    handler_locals: list[weakref.ref[HandlerLocal]] = []
    sleeps = 1_000

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        queue = Queue(enqueue_connection)
        for _ in range(sleeps):
            queue.enqueue("sleep.retention", {})
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> None:
            local = HandlerLocal()
            handler_locals.append(weakref.ref(local))
            context.sleep("nap", 3_600_000)

        worker = Worker(worker_pool, worker_name="python-sleep-retention", concurrency=8).handle(
            "sleep.retention", handle
        )
        assert worker.run_once() is True
        suspended = worker_connection.execute(
            "SELECT count(*) FROM workhorse.task_runtime WHERE state = 'scheduled'"
        ).fetchone()

    assert suspended == (sleeps,)
    assert len(handler_locals) == sleeps
    gc.collect()
    # A suspension that outlives its task keeps the handler frame, and every local in it, alive.
    assert sum(reference() is not None for reference in handler_locals) == 0


# A rolling deployment runs old and new workers side by side, and a claim carries no task-type
# filter. The worker without the handler must hand the task back untouched: failing it would spend
# the attempt, and a task allowed one attempt would be dead-lettered without ever running.
def test_worker_releases_a_task_of_an_unregistered_type_with_its_attempt_intact(
    database_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as reader,
    ):
        task_id = Queue(enqueue_connection).enqueue(
            "release.only_new_workers", {"index": 1}, EnqueueOptions(max_attempts=1)
        )
        enqueue_connection.commit()

        old_release = Worker(worker_pool, worker_name="python-release-old").handle(
            "release.some_other_type", lambda _payload, _context: None
        )
        # A worker names its handler types in each claim (SM-2085). This claim takes every type,
        # as a claim without that filter does, so it reaches the task that it cannot run.
        monkeypatch.setattr(old_release, "_claim_task_types", lambda: None)
        # A pass that only handed its claim back made no progress, so it reports none. A caller
        # looping run_once, and the fill loop run() drives, then back off instead of spinning.
        assert old_release.run_once() is False

        runtime = reader.execute(
            "SELECT state, current_attempt, worker_id FROM workhorse.task_runtime"
            " WHERE task_id = %s",
            (task_id,),
        ).fetchone()
        assert runtime == ("ready", 1, None)
        history = reader.execute(
            "SELECT"
            " (SELECT count(*) FROM workhorse.attempt_history WHERE task_id = %s),"
            " (SELECT count(*) FROM workhorse.task_event"
            "   WHERE task_id = %s AND event_type = 'released')",
            (task_id, task_id),
        ).fetchone()
        assert history == (0, 1)

        handled: list[object] = []

        def run_it(payload: object, _context: HandlerContext) -> dict[str, bool]:
            handled.append(payload)
            return {"ran": True}

        new_release = Worker(worker_pool, worker_name="python-release-new").handle(
            "release.only_new_workers", run_it
        )
        assert new_release.run_once() is True

        assert handled == [{"index": 1}]
        outcome = reader.execute(
            "SELECT state, current_attempt, result FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone()
        assert outcome == ("succeeded", 1, {"ran": True})


# The release is a fenced owned transition: a worker whose generation PostgreSQL no longer
# recognizes cannot return a task another owner may already be running.
def test_release_owned_refuses_a_stale_fence(database_url: str) -> None:
    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as reader,
    ):
        task_id = Queue(enqueue_connection).enqueue("release.fence", {})
        enqueue_connection.commit()

        claimed = reader.execute(
            "SELECT fence_token FROM workhorse.claim_v1(%s::text, %s::text, 30000)",
            ("default", "python-release-fence-owner"),
        ).fetchone()
        assert claimed is not None
        fence = claimed[0]

        def release(worker_id: str, token: int) -> object:
            row = reader.execute(
                "SELECT workhorse.release_owned_v1(%s::uuid, %s::text, %s::bigint)",
                (task_id, worker_id, token),
            ).fetchone()
            assert row is not None
            return row[0]

        assert release("python-release-fence-owner", fence + 1) == "stale"
        assert release("python-release-fence-other", fence) == "stale"
        assert release("python-release-fence-owner", fence) == "released"
        assert release("python-release-fence-owner", fence) == "stale"
