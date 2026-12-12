"""A task's lease keeps renewing until its final transition is written (SM-1084)."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable, Sequence
from threading import Condition, Event, Lock, Thread
from time import monotonic, sleep
from typing import Any

import psycopg
import pytest
from psycopg_pool import ConnectionPool
from reservations import Compatible, ScriptedHeartbeats, ScriptedPool
from test_worker_dispatch import FullTierRejection, task_row

import workhorse.worker as worker_module
from workhorse import AsyncWorker, EnqueueOptions, Queue, Worker
from workhorse._drivers import SyncExecutor
from workhorse._statements import STATEMENTS, DriverStatement

TASK = "final.transition"
# The scripted executor accepts every round, so only a starved host could let the lease lapse. The
# worker's watchdog then ends the attempt before its final write. This lease is longer than any wait
# of the tests, so the tests do not depend on how fast the host schedules the heartbeat rounds.
LEASE_MS = 10_000
HEARTBEAT_MS = 100
# The rounds that must renew the lease while the final write is held. A worker that stopped
# renewing at handler return sends none.
RENEWALS_WHILE_HELD = 3
# The refusal test lets the watchdog lapse after the refusal, so its lease ends during the test. It
# is long enough that the attempt reaches its final write within it under load.
REFUSAL_LEASE_MS = 1_000
# The longest wait for an event of the attempt.
EVENT_SECONDS = 10


class HeldSettlement:
    """Accept every heartbeat and hold the attempt's final write until the test releases it."""

    def __init__(self, *, fast: bool, verdict: str = "accepted") -> None:
        self._lock = Lock()
        # The heartbeat status PostgreSQL reports once the final write is in flight.
        self.verdict = verdict
        self.acknowledged_cancels = 0
        self._backlog = [{**task_row(1, TASK), "result_max_bytes": 64, "max_attempts": 1}]
        self.fast = fast
        self.held = Event()
        self.release = Event()
        self.heartbeat_rounds = 0
        self.settlements: list[tuple[str, object]] = []
        self.expirations: list[str] = []
        self.fast_completions = 0

    def rows(self, statement: DriverStatement, parameters: Sequence[object] = ()) -> list[Any]:
        if statement is STATEMENTS.queue_tier:
            return [{"tier": "fast" if self.fast else "full"}]
        if statement is STATEMENTS.claim_many:
            return self._take()
        if statement is STATEMENTS.acknowledge_cancel:
            with self._lock:
                self.acknowledged_cancels += 1
            return [{"accepted": self.verdict == "cancel_requested"}]
        if statement is STATEMENTS.complete_many_and_claim:
            if not self.fast:
                raise FullTierRejection
            task_ids = parameters[1]
            assert isinstance(task_ids, list)
            if not task_ids:
                # A fast claim is this statement with no completions.
                return self._take() or [dict.fromkeys(task_row(0, TASK))]
            results = parameters[3]
            assert isinstance(results, list)
            self._hold("completed", results[0])
            self.fast_completions += 1
            row: dict[str, object] = dict.fromkeys(task_row(0, TASK))
            # A fast completion refuses a due boundary the same way a full-tier one does.
            row["accepted"] = task_ids if self.verdict == "accepted" else []
            return [row]
        if statement is STATEMENTS.complete:
            self._hold("completed", parameters[3])
            # A fenced write meets the same verdict the heartbeat reported.
            return [{"accepted": self.verdict == "accepted"}]
        if statement is STATEMENTS.fail:
            self._hold("failed", parameters[3])
            return [{"state": "failed"}]
        if statement is STATEMENTS.expire_owned:
            # Like expire_owned_v1, report the verdict and write a due boundary's transition.
            status = (
                self.verdict if self.held.is_set() and self.verdict != "accepted" else "not_due"
            )
            with self._lock:
                self.expirations.append(status)
            return [{"status": status, "retry_state": None}]
        return []

    def heartbeat_status(self, _task_id: str) -> str:
        """The status of the attempt's lease in one round on the dedicated heartbeat connection."""
        with self._lock:
            self.heartbeat_rounds += 1
        return self.verdict if self.held.is_set() else "accepted"

    def _take(self) -> list[dict[str, object]]:
        with self._lock:
            claimed, self._backlog = self._backlog, []
        return claimed

    def rounds(self) -> int:
        with self._lock:
            return self.heartbeat_rounds

    def _hold(self, transition: str, value: object) -> None:
        self.held.set()
        assert self.release.wait(EVENT_SECONDS), "the test never released the final write"
        with self._lock:
            self.settlements.append((transition, value))


class AsyncHeldSettlement:
    """Present a HeldSettlement to AsyncWorker without blocking its event loop."""

    def __init__(self, inner: HeldSettlement) -> None:
        self._inner = inner

    async def rows(self, statement: DriverStatement, parameters: Sequence[object] = ()) -> Any:
        return await asyncio.to_thread(Compatible(self._inner).rows, statement, parameters)


def handler_for(outcome: str) -> Callable[[object, object], object]:
    def handle(_payload: object, _context: object) -> object:
        if outcome == "failure":
            raise RuntimeError("handler failed")
        if outcome == "oversized":
            return "x" * 64
        return {"ok": True}

    return handle


def scripted(worker: Worker, executor: HeldSettlement) -> Worker:
    # The rounds run on a scripted dedicated heartbeat connection, which reports the verdict.
    worker._heartbeat_executor_factory = ScriptedHeartbeats(executor.heartbeat_status).open
    worker._listens = False
    return worker


def sync_worker(executor: HeldSettlement, lease_ms: int = LEASE_MS) -> Worker:
    return scripted(
        Worker(
            ScriptedPool(),  # type: ignore[arg-type]
            queue="dispatch",
            worker_name="python-final-transition",
            concurrency=1,
            lease_ms=lease_ms,
            heartbeat_ms=HEARTBEAT_MS,
            registry_interval_ms=0,
            _executor=Compatible(executor),
        ),
        executor,
    )


def assert_renews_while_held(core: Worker, executor: HeldSettlement) -> None:
    assert executor.held.wait(EVENT_SECONDS), "the attempt never reached its final write"
    task_id = str(task_row(1, TASK)["task_id"])
    rounds_before = executor.rounds()
    deadline = monotonic() + EVENT_SECONDS
    # Renewal outlives the handler: rounds keep renewing the lease while the final write waits.
    while executor.rounds() - rounds_before < RENEWALS_WHILE_HELD:
        with core._heartbeat_lock:
            assert task_id in core._heartbeat_members, "supervision ended before the final write"
        assert monotonic() < deadline, "no heartbeat round renewed the lease of the held write"
        sleep(HEARTBEAT_MS / 4000)
    executor.release.set()


def expected_settlement(outcome: str) -> tuple[str, str]:
    if outcome == "completion":
        return ("completed", '{"ok":true}')
    name = "RuntimeError" if outcome == "failure" else "TaskValueSizeLimitError"
    return ("failed", name)


def settled(executor: HeldSettlement) -> list[tuple[str, str]]:
    return [
        (transition, str(value) if transition == "completed" else json.loads(str(value))["name"])
        for transition, value in executor.settlements
    ]


OUTCOMES = ["completion", "failure", "oversized"]


@pytest.mark.parametrize("outcome", OUTCOMES)
@pytest.mark.parametrize("fast", [False, True], ids=["full-tier", "fast-tier"])
def test_worker_renews_the_lease_until_the_final_write_returns(outcome: str, fast: bool) -> None:
    executor = HeldSettlement(fast=fast)
    worker = sync_worker(executor).handle(TASK, handler_for(outcome))
    run = Thread(target=worker.run_once)
    run.start()
    try:
        assert_renews_while_held(worker, executor)
    finally:
        executor.release.set()
        run.join(10)

    assert not run.is_alive()
    assert settled(executor) == [expected_settlement(outcome)]
    assert executor.fast_completions == (1 if fast and outcome == "completion" else 0)
    with worker._heartbeat_lock:
        assert worker._heartbeat_members == {}


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", OUTCOMES)
@pytest.mark.parametrize("fast", [False, True], ids=["full-tier", "fast-tier"])
async def test_async_worker_renews_the_lease_until_the_final_write_returns(
    outcome: str, fast: bool
) -> None:
    executor = HeldSettlement(fast=fast)
    worker = AsyncWorker(
        AsyncHeldSettlement(executor),  # type: ignore[arg-type]
        ScriptedPool(),
        "asyncpg",
        queue="dispatch",
        worker_name="python-final-transition-async",
        concurrency=1,
        lease_ms=LEASE_MS,
        heartbeat_ms=HEARTBEAT_MS,
        registry_interval_ms=0,
    )
    scripted(worker._inner, executor)
    handle = handler_for(outcome)

    async def handle_async(payload: object, context: object) -> object:
        return handle(payload, context)

    worker.handle(TASK, handle_async)
    run = asyncio.create_task(worker.run_once())
    try:
        await asyncio.to_thread(assert_renews_while_held, worker._inner, executor)
    finally:
        executor.release.set()
        await asyncio.wait_for(run, 10)

    assert settled(executor) == [expected_settlement(outcome)]
    assert executor.fast_completions == (1 if fast and outcome == "completion" else 0)
    with worker._inner._heartbeat_lock:
        assert worker._inner._heartbeat_members == {}


def task_is_renewing(core: Worker) -> bool:
    with core._heartbeat_lock:
        return str(task_row(1, TASK)["task_id"]) in core._heartbeat_members


@pytest.mark.parametrize("verdict", ["stale", "cancel_requested"])
def test_a_refused_renewal_after_the_handler_returns_only_stops_renewing(verdict: str) -> None:
    executor = HeldSettlement(fast=False, verdict=verdict)
    handled = Event()

    def handle(_payload: object, _context: object) -> object:
        handled.set()
        return {"ok": True}

    worker = sync_worker(executor, REFUSAL_LEASE_MS).handle(TASK, handle)
    run = Thread(target=worker.run_once)
    run.start()
    try:
        assert executor.held.wait(EVENT_SECONDS), "the attempt never reached its final write"
        deadline = monotonic() + EVENT_SECONDS
        while task_is_renewing(worker) and monotonic() < deadline:
            sleep(HEARTBEAT_MS / 4000)
        assert not task_is_renewing(worker), "a refused renewal did not stop renewing"
        # The refusal neither cancels the finished attempt nor writes a second transition, also
        # after the watchdog finds the lease lapsed.
        sleep(REFUSAL_LEASE_MS * 2 / 1000)
        assert executor.settlements == []
    finally:
        executor.release.set()
        run.join(10)

    assert not run.is_alive()
    assert handled.is_set()
    # The fenced completion is refused, and the worker reconciles that refusal once.
    assert [transition for transition, _value in executor.settlements] == ["completed"]
    assert executor.expirations == [verdict]
    assert executor.acknowledged_cancels == (1 if verdict == "cancel_requested" else 0)


def record_attempt_outcomes(core: Worker) -> list[object]:
    """Record the outcome of each attempt that `core` runs, once the attempt has ended."""
    outcomes: list[object] = []
    execute = core._execute_claimed_task_within_span

    def recording(task: Any, claim_sent_at: float, arbiter: Any, *rest: Any) -> None:
        try:
            execute(task, claim_sent_at, arbiter, *rest)
        finally:
            outcomes.append(arbiter.outcome)

    core._execute_claimed_task_within_span = recording  # type: ignore[method-assign]
    return outcomes


# The outcome an attempt reports once PostgreSQL accepts its held final write.
WRITTEN_OUTCOMES = {"completion": "completed", "failure": "failed", "oversized": "failed"}


@pytest.mark.parametrize("outcome", OUTCOMES)
@pytest.mark.parametrize("fast", [False, True], ids=["full-tier", "fast-tier"])
def test_a_lease_that_lapses_after_the_handler_returns_only_stops_renewing(
    outcome: str, fast: bool
) -> None:
    executor = HeldSettlement(fast=fast)
    contexts: list[Any] = []
    handle = handler_for(outcome)

    def handle_and_keep_context(payload: object, context: object) -> object:
        contexts.append(context)
        return handle(payload, context)

    worker = sync_worker(executor).handle(TASK, handle_and_keep_context)
    outcomes = record_attempt_outcomes(worker)
    run = Thread(target=worker.run_once)
    run.start()
    try:
        assert executor.held.wait(EVENT_SECONDS), "the attempt never reached its final write"
        with worker._heartbeat_lock:
            heartbeats = worker._heartbeat_thread
        assert heartbeats is not None
        # With no lease left, the next accepted answer or the watchdog finds the local lease window
        # ended. Either one causes the lapse at once, so the test does not wait for a time.
        worker.lease_ms = 0
        deadline = monotonic() + EVENT_SECONDS
        while task_is_renewing(worker) and monotonic() < deadline:
            sleep(HEARTBEAT_MS / 4000)
        assert not task_is_renewing(worker), "the lapsed lease did not stop renewing"
        assert executor.settlements == []
    finally:
        executor.release.set()
        run.join(10)

    assert not run.is_alive()
    # The attempt joins its watchdog. The heartbeat thread ends once no lease is left, so after it
    # ends, each path that handled the lapse has returned.
    heartbeats.join(EVENT_SECONDS)
    assert not heartbeats.is_alive()
    # The lapse neither cancels the finished attempt nor ends it with lease loss.
    assert not contexts[0].cancellation.cancelled
    # PostgreSQL accepts the fenced final write, so the attempt reports it.
    assert settled(executor) == [expected_settlement(outcome)]
    assert outcomes == [WRITTEN_OUTCOMES[outcome]]


def release_after_renewal_is_refused(core: Worker, executor: HeldSettlement) -> None:
    assert executor.held.wait(EVENT_SECONDS), "the attempt never reached its final write"
    deadline = monotonic() + EVENT_SECONDS
    while task_is_renewing(core) and monotonic() < deadline:
        sleep(HEARTBEAT_MS / 4000)
    # A refused renewal after the handler returns only stops renewing; it settles nothing.
    assert not task_is_renewing(core), "a refused renewal did not stop renewing"
    assert executor.expirations == []
    executor.release.set()


# The expiration status a held completion meets, and the outcome the attempt must report.
BOUNDARIES = [("deadline_exceeded", "deadline_exceeded"), ("timeout_exceeded", "attempt_timeout")]


@pytest.mark.parametrize(("verdict", "want_outcome"), BOUNDARIES, ids=["deadline", "timeout"])
@pytest.mark.parametrize("fast", [False, True], ids=["full-tier", "fast-tier"])
def test_a_boundary_due_during_the_final_write_is_settled_by_the_attempt(
    verdict: str, want_outcome: str, fast: bool
) -> None:
    executor = HeldSettlement(fast=fast, verdict=verdict)
    worker = sync_worker(executor).handle(TASK, handler_for("completion"))
    outcomes: list[object] = []
    reconcile = worker._reconcile_rejected_completion

    def recording(task: Any, arbiter: Any) -> None:
        try:
            reconcile(task, arbiter)
        finally:
            outcomes.append(arbiter.outcome)

    worker._reconcile_rejected_completion = recording  # type: ignore[method-assign]
    run = Thread(target=worker.run_once)
    run.start()
    try:
        release_after_renewal_is_refused(worker, executor)
    finally:
        executor.release.set()
        run.join(10)

    assert not run.is_alive()
    # The completion is refused, and the attempt writes the boundary under its own fence.
    assert [transition for transition, _value in executor.settlements] == ["completed"]
    assert executor.expirations == [verdict]
    assert outcomes == [want_outcome]
    with worker._heartbeat_lock:
        assert worker._heartbeat_members == {}


@pytest.mark.asyncio
@pytest.mark.parametrize(("verdict", "want_outcome"), BOUNDARIES, ids=["deadline", "timeout"])
@pytest.mark.parametrize("fast", [False, True], ids=["full-tier", "fast-tier"])
async def test_async_worker_settles_a_boundary_due_during_the_final_write(
    verdict: str, want_outcome: str, fast: bool
) -> None:
    executor = HeldSettlement(fast=fast, verdict=verdict)
    worker = AsyncWorker(
        AsyncHeldSettlement(executor),  # type: ignore[arg-type]
        ScriptedPool(),
        "asyncpg",
        queue="dispatch",
        worker_name="python-final-transition-async",
        concurrency=1,
        lease_ms=LEASE_MS,
        heartbeat_ms=HEARTBEAT_MS,
        registry_interval_ms=0,
    )
    core = scripted(worker._inner, executor)
    outcomes: list[object] = []
    reconcile = core._reconcile_rejected_completion

    def recording(task: Any, arbiter: Any) -> None:
        try:
            reconcile(task, arbiter)
        finally:
            outcomes.append(arbiter.outcome)

    core._reconcile_rejected_completion = recording  # type: ignore[method-assign]
    handle = handler_for("completion")

    async def handle_async(payload: object, context: object) -> object:
        return handle(payload, context)

    worker.handle(TASK, handle_async)
    run = asyncio.create_task(worker.run_once())
    try:
        await asyncio.to_thread(release_after_renewal_is_refused, core, executor)
    finally:
        executor.release.set()
        await asyncio.wait_for(run, 10)

    assert [transition for transition, _value in executor.settlements] == ["completed"]
    assert executor.expirations == [verdict]
    assert outcomes == [want_outcome]
    with core._heartbeat_lock:
        assert core._heartbeat_members == {}


class Exit(BaseException):
    """A BaseException the worker must let through after it leaves supervision."""


def test_a_base_exception_from_the_handler_still_ends_supervision() -> None:
    executor = HeldSettlement(fast=False)

    def handle(_payload: object, _context: object) -> object:
        raise Exit

    worker = sync_worker(executor).handle(TASK, handle)
    with pytest.raises(Exit):
        worker.run_once()

    assert executor.settlements == []
    with worker._heartbeat_lock:
        assert worker._heartbeat_members == {}


# Under load, a round can pass its bound and renew nothing. A host stall can stop every round for
# seconds, so a short lease lapses on correct code. This lease is longer than any wait of the test.
INTEGRATION_LEASE_MS = 30_000
INTEGRATION_HEARTBEAT_MS = 500
# The longest wait for a renewal of the held lease. It ends before the lease, so a lapse cannot hide
# a worker that stops renewing at handler return.
RENEWAL_SECONDS = 20
FINAL_WRITES = (STATEMENTS.complete, STATEMENTS.fail, STATEMENTS.acknowledge_cancel)


class DelayedFinalWrite:
    """Send every statement to PostgreSQL, but hold the first final write while the test acts."""

    def __init__(self, inner: SyncExecutor, during_delay: Callable[[], None]) -> None:
        self._inner = inner
        self._during_delay = during_delay
        self.delayed = 0

    def rows(self, statement: DriverStatement, parameters: Sequence[object] = ()) -> list[Any]:
        if statement in FINAL_WRITES and self.delayed == 0:
            self.delayed += 1
            self._during_delay()
        return self._inner.rows(statement, parameters)


class BlockedHeartbeats:
    """Stop new heartbeat rounds of a worker while the test holds them, and count running rounds.

    The heartbeat loop catches the errors of a round, so the test reads them from `errors`.
    """

    def __init__(self, rounds: Callable[..., Any]) -> None:
        self._rounds = rounds
        self._changed = Condition()
        self._blocked = False
        self._running = 0
        self.errors: list[str] = []

    def __call__(self, *arguments: Any) -> Any:
        with self._changed:
            if not self._changed.wait_for(lambda: not self._blocked, EVENT_SECONDS):
                self.errors.append("the test never unblocked the heartbeat rounds")
                raise AssertionError(self.errors[-1])
            self._running += 1
        try:
            return self._rounds(*arguments)
        finally:
            with self._changed:
                self._running -= 1
                self._changed.notify_all()

    def block(self) -> None:
        """Stop new rounds, and wait until no call of the worker waits for a round."""
        with self._changed:
            self._blocked = True
            assert self._changed.wait_for(lambda: self._running == 0, EVENT_SECONDS), (
                "a heartbeat round did not end"
            )

    def unblock(self) -> None:
        with self._changed:
            self._blocked = False
            self._changed.notify_all()


@pytest.mark.parametrize(
    ("scenario", "want_state"),
    [("complete", "succeeded"), ("cancel", "canceled"), ("cancel-after-lapse", "canceled")],
    ids=[
        "completes-under-the-claimed-fence",
        "settles-a-cancellation-requested-meanwhile",
        "recovers-a-cancellation-after-the-lease-lapses",
    ],
)
def test_a_delayed_completion_keeps_the_claimed_lease(
    database_url: str, worker_pool: ConnectionPool, scenario: str, want_state: str
) -> None:
    queue_name = "python-final-transition-lease"
    with psycopg.connect(database_url, autocommit=True) as operator:
        task_id = Queue(operator, default_queue=queue_name).enqueue(
            TASK, {}, EnqueueOptions(max_attempts=1)
        )
    claimed_fence: list[int] = []

    def lease(operator: psycopg.Connection) -> tuple[int, object]:
        row = operator.execute(
            "SELECT fence_token, expires_at FROM workhorse.task_runtime WHERE task_id = %s",
            (task_id,),
        ).fetchone()
        assert row is not None, "the task left its lease before the final write"
        return int(row[0]), row[1]

    def during_delay() -> None:
        with psycopg.connect(database_url, autocommit=True) as operator:
            fence, held_expiry = lease(operator)
            claimed_fence.append(fence)
            if scenario == "cancel":
                # Cancellation refuses renewal. complete_v1 then refuses the held completion, and
                # the worker acknowledges the cancellation under the claimed fence.
                assert Queue(operator).cancel(task_id).status == "cancel_requested"
                return
            if scenario == "cancel-after-lapse":
                # The lease ends in database time without a wait. Recovery then settles the
                # requested cancellation, and the held completion is stale when it arrives.
                assert Queue(operator).cancel(task_id).status == "cancel_requested"
                heartbeats.block()
                try:
                    # A round past its deadline can still run on its own thread and lock the row.
                    # Recovery skips a locked row, so one transaction holds the lock from the
                    # update to the recovery.
                    with operator.transaction():
                        operator.execute(
                            "UPDATE workhorse.task_runtime "
                            "SET expires_at = clock_timestamp() - interval '1 ms' "
                            "WHERE task_id = %s",
                            (task_id,),
                        )
                        recovered = operator.execute(
                            "SELECT rows_affected "
                            "FROM workhorse.recover_expired_telemetry_v1(100, 0)"
                        ).fetchone()
                    assert recovered == (1,), "recovery did not take the lapsed lease"
                finally:
                    heartbeats.unblock()
                return
            # The handler has returned. A heartbeat must still move the expiry in PostgreSQL.
            deadline = monotonic() + RENEWAL_SECONDS
            while lease(operator) == (fence, held_expiry):
                assert monotonic() < deadline, (
                    "no heartbeat renewed the lease in PostgreSQL while the final write was held"
                )
                sleep(INTEGRATION_HEARTBEAT_MS / 5000)

    def handle(_payload: object, _context: object) -> object:
        return {"settled": True}

    with psycopg.connect(database_url, autocommit=True) as connection:
        executor = DelayedFinalWrite(SyncExecutor(connection), during_delay)
        worker = Worker(
            worker_pool,
            queue=queue_name,
            worker_name="python-final-transition-lease",
            lease_ms=INTEGRATION_LEASE_MS,
            heartbeat_ms=INTEGRATION_HEARTBEAT_MS,
            registry_interval_ms=0,
            _executor=executor,  # type: ignore[arg-type]
        ).handle(TASK, handle)
        heartbeats = BlockedHeartbeats(worker._heartbeat_rows)
        worker._heartbeat_rows = heartbeats  # type: ignore[method-assign]
        assert worker.run_once() is True

    assert heartbeats.errors == []
    assert executor.delayed == 1
    with psycopg.connect(database_url, autocommit=True) as observer:
        outcome = observer.execute(
            "SELECT state, fence_token, current_attempt FROM workhorse.task_outcome "
            "WHERE task_id = %s",
            (task_id,),
        ).fetchone()
    assert outcome == (want_state, claimed_fence[0], 1)


class RejectedWhileRunning(HeldSettlement):
    """Reject every heartbeat with `verdict` while the handler still runs."""

    def heartbeat_status(self, _task_id: str) -> str:
        with self._lock:
            self.heartbeat_rounds += 1
        return self.verdict


@pytest.mark.parametrize("verdict", ["stale", "cancel_requested"])
def test_a_permanent_rejection_while_the_handler_runs_stops_renewing(verdict: str) -> None:
    # A stale lease or a cancel request is permanent. The rounds must stop sending the lease at
    # once, also while the handler continues to run after its cancellation.
    executor = RejectedWhileRunning(fast=False, verdict=verdict)
    executor.release.set()
    unregistered_while_running: list[bool] = []

    def handle(_payload: object, _context: object) -> object:
        # The lease is ten times longer than this wait, so the lease watchdog cannot stop the
        # renewal first.
        deadline = monotonic() + REFUSAL_LEASE_MS * 3 / 1000
        while task_is_renewing(worker) and monotonic() < deadline:
            sleep(HEARTBEAT_MS / 4000)
        unregistered_while_running.append(not task_is_renewing(worker))
        rounds = executor.rounds()
        sleep(HEARTBEAT_MS * 3 / 1000)
        unregistered_while_running.append(executor.rounds() == rounds)
        return {"ok": True}

    worker = sync_worker(executor, REFUSAL_LEASE_MS * 10).handle(TASK, handle)
    run = Thread(target=worker.run_once)
    run.start()
    run.join(EVENT_SECONDS * 2)

    assert not run.is_alive()
    assert unregistered_while_running == [True, True]


class HeldExpiry(RejectedWhileRunning):
    """Report timeout_exceeded, and hold the expiry request until the test releases it."""

    def __init__(self) -> None:
        super().__init__(fast=False, verdict="timeout_exceeded")
        self.expiring = Event()
        self.release_expiry = Event()

    def rows(self, statement: DriverStatement, parameters: Sequence[object] = ()) -> list[Any]:
        if statement is STATEMENTS.expire_owned:
            self.expiring.set()
            assert self.release_expiry.wait(EVENT_SECONDS), "the test never released the expiry"
            return [{"status": "timeout_exceeded", "retry_state": None}]
        return super().rows(statement, parameters)


def test_a_late_accepted_renewal_does_not_wait_for_a_held_expiry(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # An expiry request holds the settlement lock of the attempt. An accepted answer that arrives
    # after the local lease window ended must not wait for that lock on the heartbeat thread.
    executor = HeldExpiry()
    executor.release.set()
    offset = [0.0]
    monkeypatch.setattr(worker_module, "monotonic", lambda: monotonic() + offset[0])
    renewals: list[Callable[[float], bool]] = []
    handler_done = Event()

    def handle(_payload: object, _context: Any) -> object:
        handler_done.wait(EVENT_SECONDS)
        return {"ok": True}

    worker = sync_worker(executor, LEASE_MS).handle(TASK, handle)
    register = worker._register_heartbeat

    def capture(task: Any, settle: Any, renew: Any, *rest: Any) -> Callable[[], None]:
        renewals.append(renew)
        return register(task, settle, renew, *rest)

    monkeypatch.setattr(worker, "_register_heartbeat", capture)
    run = Thread(target=worker.run_once)
    run.start()
    try:
        assert executor.expiring.wait(EVENT_SECONDS), "no round sent the expiry request"
        # The local lease window ends. The watchdog sleeps for the whole lease in real time, so
        # the late renewal is the first to find the end.
        offset[0] = LEASE_MS / 1000 + 1
        (renew,) = renewals
        answered: list[bool] = []
        late = Thread(target=lambda: answered.append(renew(monotonic() - 1)))
        late.start()
        late.join(2)
        assert not late.is_alive(), "the late renewal waited for the held expiry"
        assert answered == [False]
    finally:
        executor.release_expiry.set()
        handler_done.set()
        run.join(EVENT_SECONDS)
    assert not run.is_alive()
