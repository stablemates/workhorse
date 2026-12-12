from __future__ import annotations
# ruff: noqa


import os
import signal
import subprocess
import sys
from collections.abc import Sequence
from pathlib import Path
from threading import Event, Lock, Timer
from time import monotonic, sleep
from typing import Any, cast

import psycopg
import pytest
from eventual_conditions import eventually
from reservations import Compatible, ScriptedHeartbeats, ScriptedPool

from workhorse import ClaimedTask, EnqueueOptions, Queue, Worker, run_worker_process
from workhorse._statements import STATEMENTS, DriverStatement

PROCESS_RUNNER_FIXTURE = Path(__file__).parent / "fixtures" / "process_runner.py"
CRASH_FIXTURE = Path(__file__).parent / "fixtures" / "crash_worker.py"
EXITING_FIXTURE = Path(__file__).parent / "fixtures" / "exiting_worker.py"
DEDICATED_WORKER_EXAMPLE = Path(__file__).parents[1] / "examples" / "dedicated_worker.py"
worker_pool: Any

pytestmark = pytest.mark.slow

# A guard against a hang, not a performance bound. The example's pool has one statement
# connection. Its first maintenance pass, its claim, and its completion use it in turn. A busy
# PostgreSQL slows each of them. The guard covers the startup budget (10 s with the default
# heartbeat), the example's shutdown grace (20 s), and that serialized work.
DEDICATED_WORKER_EXAMPLE_GUARD_SECONDS = 60
COMPLETION_GATE_KEY = 1744
# Only a completion inserts a task outcome, so this gate holds no enqueue, claim, or maintenance.
HOLD_TASK_OUTCOME_INSERTS = f"""
CREATE FUNCTION public.hold_task_outcome_insert() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared({COMPLETION_GATE_KEY});
  RETURN NEW;
END
$$;
CREATE TRIGGER hold_task_outcome_insert BEFORE INSERT ON workhorse.task_outcome
  FOR EACH ROW EXECUTE FUNCTION public.hold_task_outcome_insert();
"""


def _start_dedicated_worker_example(
    interpreter: Path, database_url: str, cwd: Path, environment: dict[str, str]
) -> subprocess.Popen[str]:
    return subprocess.Popen(
        [str(interpreter), str(DEDICATED_WORKER_EXAMPLE), database_url],
        cwd=cwd,
        env={**environment, "PYTHONFAULTHANDLER": "1"},
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )


def _finish_dedicated_worker_example(process: subprocess.Popen[str]) -> tuple[int, str]:
    try:
        _stdout, stderr = process.communicate(timeout=DEDICATED_WORKER_EXAMPLE_GUARD_SECONDS)
    except subprocess.TimeoutExpired:
        pytest.fail(
            f"the example did not exit within {DEDICATED_WORKER_EXAMPLE_GUARD_SECONDS}s; "
            f"stderr: {_abort_with_stacks(process)}"
        )
    return process.returncode, stderr


def _abort_with_stacks(process: subprocess.Popen[str]) -> str:
    """End the example and return its stderr, with every thread's stack if it still ran."""
    if process.poll() is None:
        # SIGABRT makes faulthandler write every thread's stack before the process ends.
        process.send_signal(signal.SIGABRT)
    try:
        _stdout, stderr = process.communicate(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        _stdout, stderr = process.communicate()
    return stderr


def _completion_waits_at_gate(connection: psycopg.Connection[Any]) -> bool:
    row = connection.execute(
        "SELECT count(*) FROM pg_locks "
        "WHERE locktype = 'advisory' AND objid = %s AND NOT granted "
        "AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
        (COMPLETION_GATE_KEY,),
    ).fetchone()
    return row is not None and row[0] > 0


def _start_fixture(mode: str, timeout_ms: int) -> subprocess.Popen[str]:
    process = subprocess.Popen(
        [sys.executable, str(PROCESS_RUNNER_FIXTURE), mode, str(timeout_ms)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert process.stdout is not None
    assert process.stdout.readline().strip() == "ready"
    return process


def _finish(process: subprocess.Popen[str]) -> tuple[str, str]:
    try:
        process.wait(timeout=5)
    except subprocess.TimeoutExpired:
        process.kill()
        stdout, stderr = process.communicate()
        pytest.fail(f"process did not exit within 5s; stdout: {stdout!r} stderr: {stderr!r}")
    assert process.stdout is not None
    assert process.stderr is not None
    return process.stdout.read(), process.stderr.read()


def _kill_and_reap(process: subprocess.Popen[str]) -> None:
    if process.poll() is None:
        process.kill()
    process.communicate(timeout=5)


@pytest.mark.skipif(os.name == "nt", reason="POSIX process signals are required")
@pytest.mark.parametrize("termination_signal", [signal.SIGINT, signal.SIGTERM])
def test_first_termination_signal_stops_claims_and_allows_a_graceful_drain(
    termination_signal: signal.Signals,
) -> None:
    process = _start_fixture("drain", 30_000)

    process.send_signal(termination_signal)

    stdout, stderr = _finish(process)
    assert process.returncode == 0, f"stdout: {stdout!r} stderr: {stderr!r}"
    assert stdout.strip() == "stopping"
    assert stderr == ""


@pytest.mark.skipif(os.name == "nt", reason="POSIX process signals are required")
@pytest.mark.parametrize(
    ("second_signal", "exit_code"),
    [(signal.SIGINT, 130), (signal.SIGTERM, 143)],
)
def test_second_termination_signal_uses_its_conventional_exit_code(
    second_signal: signal.Signals,
    exit_code: int,
) -> None:
    process = _start_fixture("block", 30_000)

    process.send_signal(signal.SIGTERM)
    assert process.stdout is not None
    assert process.stdout.readline().strip() == "stopping"
    process.send_signal(second_signal)

    stdout, stderr = _finish(process)
    assert process.returncode == exit_code, f"stdout: {stdout!r} stderr: {stderr!r}"


@pytest.mark.skipif(os.name == "nt", reason="POSIX process signals are required")
def test_missed_graceful_drain_deadline_exits_with_failure() -> None:
    process = _start_fixture("block", 50)

    process.send_signal(signal.SIGTERM)

    stdout, stderr = _finish(process)
    assert process.returncode == 1, f"stdout: {stdout!r} stderr: {stderr!r}"


# SM-2073: a handler that stops at the abort is a clean stop, as in every other SDK.
@pytest.mark.skipif(os.name == "nt", reason="POSIX process signals are required")
def test_shutdown_grace_end_exits_with_success_when_every_handler_stops_at_the_abort() -> None:
    process = _start_fixture("stop-at-abort", 50)

    process.send_signal(signal.SIGTERM)

    stdout, stderr = _finish(process)
    assert process.returncode == 0, f"stdout: {stdout!r} stderr: {stderr!r}"


# SM-2073: a fatal worker error is not a clean stop, even when every handler stops at the abort.
def test_fatal_worker_error_shutdown_exits_with_failure_when_every_handler_stops() -> None:
    process = _start_fixture("fatal-stop-at-abort", 50)

    stdout, stderr = _finish(process)
    assert process.returncode == 1, f"stdout: {stdout!r} stderr: {stderr!r}"


class _IgnoresAbortWorker:
    """A worker whose handler ignores the shutdown abort until the test releases it."""

    def __init__(self) -> None:
        self.released = Event()

    def _stop_version_snapshot(self) -> int:
        return 0

    def _abort_handlers_for_shutdown(self) -> None:
        pass

    def stop(self) -> None:
        pass

    def _run_continuously(self, _requested_stop_version: int, _on_fatal_error: Any = None) -> None:
        # The runner installed its handlers before the run, so this signal starts the deadline.
        os.kill(os.getpid(), signal.SIGTERM)
        assert self.released.wait(5)


# SM-2073: the end of the unwind window and a second signal each decide an exit code. Only the
# first one may call force_exit, or os._exit would end the process with the code of the loser.
@pytest.mark.skipif(os.name == "nt", reason="POSIX process signals are required")
def test_second_signal_during_the_expiry_exit_calls_force_exit_no_second_time() -> None:
    worker = _IgnoresAbortWorker()
    exits: list[int] = []

    def force_exit(code: int) -> None:
        exits.append(code)
        if code == 1:
            # The second signal arrives while the expiry exits. The relay must not exit again.
            os.kill(os.getpid(), signal.SIGTERM)
            sleep(0.3)
            worker.released.set()

    run_worker_process(
        worker,  # type: ignore[arg-type]
        shutdown_timeout_ms=50,
        force_exit=force_exit,  # type: ignore[arg-type]
    )

    assert exits == [1]


class _StopsAtAbortThenSignalsWorker(_IgnoresAbortWorker):
    """A worker whose run ends at the abort. A second signal follows while the expiry decides."""

    def __init__(self) -> None:
        super().__init__()
        self.exited = Event()

    def _abort_handlers_for_shutdown(self) -> None:
        # This runs on the expiry thread before it waits for the drain. The run ends, and the main
        # thread reaches its cleanup while the expiry has not yet chosen an exit code.
        self.released.set()
        sleep(0.1)
        os.kill(os.getpid(), signal.SIGTERM)
        # The expiry decides only after the relay handled the signal, or after a bound if the
        # runner no longer handles it.
        self.exited.wait(2)


# SM-2073: the run ends in the unwind window, and a second signal comes before the expiry exits.
# The runner must still handle that signal, so its code wins over the clean exit.
@pytest.mark.skipif(os.name == "nt", reason="POSIX process signals are required")
def test_second_signal_after_a_clean_drain_in_the_unwind_window_keeps_its_exit_code() -> None:
    worker = _StopsAtAbortThenSignalsWorker()
    exits: list[int] = []

    def force_exit(code: int) -> None:
        exits.append(code)
        worker.exited.set()

    # A signal that reaches the handler outside the runner must not end the test process.
    previous = signal.signal(signal.SIGTERM, lambda _signum, _frame: None)
    try:
        run_worker_process(
            worker,  # type: ignore[arg-type]
            shutdown_timeout_ms=50,
            force_exit=force_exit,  # type: ignore[arg-type]
        )
    finally:
        signal.signal(signal.SIGTERM, previous)

    assert exits == [143]


@pytest.mark.parametrize("shutdown_timeout_ms", [0, -1, 3_600_001, 1.5, True])
def test_shutdown_deadline_rejects_values_outside_the_process_contract(
    shutdown_timeout_ms: object,
) -> None:
    # SM-1668 PAR-09: the process deadline is 1 through 3,600,000 ms, and zero is refused.
    with pytest.raises(ValueError, match="shutdown_timeout_ms"):
        run_worker_process(
            cast(Worker, object()), shutdown_timeout_ms=cast(int, shutdown_timeout_ms)
        )


@pytest.mark.parametrize("shutdown_timeout_ms", [1, 3_600_000])
def test_shutdown_deadline_accepts_the_limits_of_the_process_contract(
    shutdown_timeout_ms: int,
) -> None:
    # The stand-in worker fails only after the deadline passed validation.
    with pytest.raises(AttributeError, match="_stop_version_snapshot"):
        run_worker_process(cast(Worker, object()), shutdown_timeout_ms=shutdown_timeout_ms)


@pytest.mark.skipif(os.name == "nt", reason="POSIX process signals are required")
def test_signal_between_handler_installation_and_worker_run_is_not_lost() -> None:
    process = _start_fixture("pre-run-signal", 30_000)

    stdout, stderr = _finish(process)
    assert process.returncode == 0, f"stdout: {stdout!r} stderr: {stderr!r}"
    assert stdout.strip() == "stopping"
    assert stderr == ""


@pytest.mark.skipif(os.name == "nt", reason="POSIX process signals are required")
@pytest.mark.parametrize("mode", ["state-lock", "state-lock-late-wait"])
def test_signal_while_main_thread_holds_worker_state_lock_still_drains(mode: str) -> None:
    # The late-wait mode delivers the signal before the main thread starts waiting.
    process = _start_fixture(mode, 30_000)

    process.send_signal(signal.SIGTERM)

    stdout, stderr = _finish(process)
    assert process.returncode == 0, f"stdout: {stdout!r} stderr: {stderr!r}"
    assert stdout.strip() == "stopping"
    assert stderr == ""


STALLED_TYPE = "process.stalled"


def _task_row(sequence: int) -> dict[str, object]:
    return {
        "task_id": f"00000000-0000-0000-0000-{sequence:012d}",
        "task_type": STALLED_TYPE,
        "priority": 0,
        "payload": {},
        "contract_version": None,
        "result_max_bytes": 1_048_576,
        "redact_error_details": False,
        "trace_context": None,
        "attempt": 1,
        "max_attempts": 3,
        "retry_policy": None,
        "deadline_at": None,
        "execution_timeout_ms": None,
        "attempt_timeout_at": None,
        "fence_token": 1,
        "lease_expires_at": None,
    }


class FullTierRejection(Exception):
    """The error a full-tier queue raises for a fast claim, as a driver reports it."""

    sqlstate = "P1007"
    detail = '{"queue": "process", "feature": "batched completion"}'


class FailingDatabase:
    """Answer the first claim from a backlog, then fail the next claim or the startup tick.

    The failure waits until a handler runs, so the worker observes it with work still active.
    """

    def __init__(self, rows: int, *, fail: str, handler_started: Event) -> None:
        self._lock = Lock()
        self._backlog = [_task_row(sequence) for sequence in range(rows)]
        self._fail = fail
        self._handler_started = handler_started
        self._claims = 0

    def rows(self, statement: DriverStatement, parameters: Sequence[object] = ()) -> list[Any]:
        if statement is STATEMENTS.complete_many_and_claim:
            raise FullTierRejection
        if statement is STATEMENTS.tick and self._fail == "tick":
            assert self._handler_started.wait(timeout=5)
            raise RuntimeError("tick failed")
        if statement is not STATEMENTS.claim_many:
            return []
        with self._lock:
            self._claims += 1
            first = self._claims == 1
            claimed, self._backlog = self._backlog, []
        if first:
            return claimed
        if self._fail == "claim":
            assert self._handler_started.wait(timeout=5)
            raise RuntimeError("claim failed")
        return []


class StalledHandlers:
    """Stand in for task execution. The first task ignores cancellation until released.

    With fail_execution set, the second execution raises. A failed settlement write leaves
    _execute_claimed_task the same way, so the worker records it as the same fatal run error.
    """

    def __init__(self, *, fail_execution: bool = False) -> None:
        self._lock = Lock()
        self._fail_execution = fail_execution
        self.started = Event()
        self.released = Event()
        self._executions = 0

    def execute(self, _task: ClaimedTask, _claim_sent_at: float) -> None:
        with self._lock:
            self._executions += 1
            first = self._executions == 1
        if first:
            self.started.set()
            self.released.wait(timeout=10)
            return
        assert self.started.wait(timeout=5)
        if self._fail_execution:
            raise RuntimeError("execution failed")


def _stalling_worker(database: FailingDatabase, handlers: StalledHandlers) -> Worker:
    worker = Worker(
        ScriptedPool(),  # type: ignore[arg-type]
        queue="process",
        worker_name="python-process-fatal",
        concurrency=2,
        poll_ms=10,
        registry_interval_ms=0,
        _executor=Compatible(database),
        _heartbeat_executor_factory=ScriptedHeartbeats().open,
    )
    worker._listens = False
    worker._execute_claimed_task = handlers.execute  # type: ignore[method-assign]
    return worker.handle(STALLED_TYPE, lambda _payload, _context: None)


def _run_until_released(
    worker: Worker, handlers: StalledHandlers, *, shutdown_timeout_ms: int
) -> tuple[list[int], BaseException | None]:
    """Run the process in this thread. A fake force_exit records its code and frees the handler.

    A watchdog frees the handler after 5 s, so a deadline that never fires fails the test.
    """
    exits: list[int] = []

    def force_exit(code: int) -> None:
        exits.append(code)
        handlers.released.set()

    watchdog = Timer(5, handlers.released.set)
    watchdog.daemon = True
    watchdog.start()
    error: BaseException | None = None
    try:
        run_worker_process(
            worker,
            shutdown_timeout_ms=shutdown_timeout_ms,
            force_exit=force_exit,  # type: ignore[arg-type]
        )
    except RuntimeError as raised:
        error = raised
    finally:
        watchdog.cancel()
    return exits, error


# SM-1175: a fatal worker error never armed the deadline, so a handler that ignored cancellation
# held the drain, and the process, open forever.
@pytest.mark.parametrize(
    ("fail", "rows", "fail_execution", "message"),
    [
        ("claim", 1, False, "claim failed"),
        ("tick", 1, False, "tick failed"),
        ("none", 2, True, "execution failed"),
    ],
)
def test_fatal_worker_error_starts_the_deadline_while_a_handler_ignores_cancellation(
    fail: str, rows: int, fail_execution: bool, message: str
) -> None:
    handlers = StalledHandlers(fail_execution=fail_execution)
    database = FailingDatabase(rows, fail=fail, handler_started=handlers.started)
    worker = _stalling_worker(database, handlers)

    started_at = monotonic()
    exits, error = _run_until_released(worker, handlers, shutdown_timeout_ms=50)

    assert exits == [1]
    assert monotonic() - started_at < 4
    assert str(error) == message


def test_fatal_worker_error_drained_before_the_deadline_cancels_it() -> None:
    handlers = StalledHandlers()
    handlers.started.set()
    handlers.released.set()
    database = FailingDatabase(1, fail="claim", handler_started=handlers.started)
    worker = _stalling_worker(database, handlers)

    exits, error = _run_until_released(worker, handlers, shutdown_timeout_ms=200)
    sleep(0.4)

    assert exits == []
    assert str(error) == "claim failed"


@pytest.mark.integration
@pytest.mark.skipif(os.name == "nt", reason="POSIX process signals are required")
def test_killed_worker_task_is_recovered_and_completed_once(
    database_url: str,
    tmp_path: Path,
) -> None:
    started = tmp_path / "handler-started"
    with psycopg.connect(database_url) as enqueue_connection:
        task_id = Queue(enqueue_connection).enqueue("process.crash-recovery", {})
        enqueue_connection.commit()

    crashed = subprocess.Popen(
        [sys.executable, str(CRASH_FIXTURE), database_url, str(started)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        deadline = monotonic() + 5
        while not started.exists() and monotonic() < deadline:
            sleep(0.01)
        assert started.exists()
        _kill_and_reap(crashed)
        assert crashed.returncode is not None

        completions = 0
        with psycopg.connect(database_url, autocommit=True) as recovery_connection:

            def complete(_payload: object, _context: object) -> dict[str, bool]:
                nonlocal completions
                completions += 1
                return {"recovered": True}

            worker = Worker(
                worker_pool,
                worker_name="python-recovery-worker",
            ).handle("process.crash-recovery", complete)
            eventually(worker.run_once, "the killed worker's lease was never recovered")
            outcome = recovery_connection.execute(
                "SELECT state, current_attempt, result FROM workhorse.task_outcome "
                "WHERE task_id = %s",
                (task_id,),
            ).fetchone()
            assert outcome == ("succeeded", 2, {"recovered": True})
            assert completions == 1
    finally:
        _kill_and_reap(crashed)


@pytest.mark.integration
def test_built_wheel_runs_a_worker_for_a_clean_consumer(
    database_url: str,
    tmp_path: Path,
    installed_distribution_interpreters: dict[str, Path],
) -> None:
    environment = os.environ.copy()
    environment.pop("PYTHONPATH", None)
    example = _start_dedicated_worker_example(
        installed_distribution_interpreters["wheel"], database_url, tmp_path, environment
    )
    returncode, stderr = _finish_dedicated_worker_example(example)
    assert returncode == 0, stderr


@pytest.mark.integration
@pytest.mark.skipif(os.name == "nt", reason="POSIX process signals are required")
def test_dedicated_worker_example_drains_a_completion_held_past_one_second(
    database_url: str,
    tmp_path: Path,
) -> None:
    # The example signals SIGTERM 50 ms after its handler returns. A gate holds the completion
    # write, as a busy statement connection does, for longer than the earlier 1 s grace.
    with psycopg.connect(database_url, autocommit=True) as gate:
        gate.execute(HOLD_TASK_OUTCOME_INSERTS)
        gate.execute("SELECT pg_advisory_lock(%s)", (COMPLETION_GATE_KEY,))
        example = _start_dedicated_worker_example(
            Path(sys.executable), database_url, tmp_path, os.environ.copy()
        )
        try:
            # The wait includes the start, the first maintenance pass, and the claim.
            eventually(
                lambda: _completion_waits_at_gate(gate) or example.poll() is not None,
                "the example's completion never reached the gate",
                timeout_s=DEDICATED_WORKER_EXAMPLE_GUARD_SECONDS,
            )
            assert example.poll() is None, "the example ended before its completion was written"
            # The completion reaches the gate after the handler returns, and SIGTERM comes 50 ms
            # after that return. So a 1 s grace ends inside this 2 s hold; a 20 s grace does not.
            held_until = monotonic() + 2
            while example.poll() is None and monotonic() < held_until:
                sleep(0.01)
        except BaseException as error:
            error.add_note(f"example stderr: {_abort_with_stacks(example)}")
            raise
        finally:
            gate.execute("SELECT pg_advisory_unlock(%s)", (COMPLETION_GATE_KEY,))
    returncode, stderr = _finish_dedicated_worker_example(example)
    assert returncode == 0, stderr


@pytest.mark.integration
def test_handler_system_exit_releases_ownership_and_exits_the_process(database_url: str) -> None:
    with psycopg.connect(database_url) as enqueue_connection:
        task_id = Queue(enqueue_connection).enqueue("process.system-exit", {})
        enqueue_connection.commit()

    exiting = subprocess.Popen(
        [sys.executable, str(EXITING_FIXTURE), database_url, "3"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    stdout, stderr = _finish(exiting)
    assert exiting.returncode == 3, f"stdout: {stdout!r} stderr: {stderr!r}"

    # The exited worker renews nothing, so its lease lapses and another worker takes the task.
    completions = 0
    with psycopg.connect(database_url, autocommit=True) as recovery_connection:

        def complete(_payload: object, _context: object) -> dict[str, bool]:
            nonlocal completions
            completions += 1
            return {"recovered": True}

        worker = Worker(
            worker_pool,
            worker_name="python-exit-recovery-worker",
        ).handle("process.system-exit", complete)
        eventually(worker.run_once, "the exited worker's lease was never released")
        outcome = recovery_connection.execute(
            "SELECT state, current_attempt, result FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone()
    assert outcome == ("succeeded", 2, {"recovered": True})
    assert completions == 1


# SM-1919: at the end of the shutdown grace, run_worker_process exited the process, and lease
# recovery charged the attempt of each task that still ran. The runner now cancels the handlers
# first. A handler that reacts gives its task back, and the task keeps its attempt.
@pytest.mark.integration
@pytest.mark.skipif(os.name == "nt", reason="POSIX process signals are required")
@pytest.mark.parametrize("returns", [False, True], ids=["raises", "returns"])
def test_shutdown_grace_end_gives_back_the_task_of_a_handler_that_reacts(
    database_url: str, returns: bool
) -> None:
    with psycopg.connect(database_url) as enqueue_connection:
        task_id = Queue(enqueue_connection).enqueue(
            "process.shutdown", {}, options=EnqueueOptions(max_attempts=1)
        )
        enqueue_connection.commit()
    reasons: list[BaseException] = []

    def handler(_payload: object, context: Any) -> dict[str, bool]:
        os.kill(os.getpid(), signal.SIGTERM)
        assert context.cancellation.wait(10)
        reasons.append(context.cancellation.reason)
        if returns:
            return {"stopped": True}
        raise context.cancellation.reason

    worker = Worker(worker_pool, worker_name=f"python-shutdown-{returns}", poll_ms=10).handle(
        "process.shutdown", handler
    )
    exits: list[int] = []
    run_worker_process(
        worker,
        shutdown_timeout_ms=100,
        force_exit=exits.append,  # type: ignore[arg-type]
    )

    assert exits == [0]
    assert [type(reason).__name__ for reason in reasons] == ["_WorkerShutdownError"]
    with psycopg.connect(database_url, autocommit=True) as connection:
        if returns:
            outcome = connection.execute(
                "SELECT state, current_attempt FROM workhorse.task_outcome WHERE task_id = %s",
                (task_id,),
            ).fetchone()
            assert outcome == ("succeeded", 1)
        else:
            runtime = connection.execute(
                "SELECT state, current_attempt FROM workhorse.task_runtime WHERE task_id = %s",
                (task_id,),
            ).fetchone()
            assert runtime == ("ready", 1)
            events = connection.execute(
                "SELECT event_type FROM workhorse.task_event WHERE task_id = %s"
                " ORDER BY occurred_at, event_id",
                (task_id,),
            ).fetchall()
            assert [event for (event,) in events] == ["enqueued", "claimed", "released"]


# SM-2073: a handler stops at the cancellation, but the completion or the release of its task fails.
# The run raises that error, as in Ruby, Rust, the JVM, and .NET, so the process exits with code 1.
# Lease recovery settles the task.
@pytest.mark.integration
@pytest.mark.skipif(os.name == "nt", reason="POSIX process signals are required")
@pytest.mark.parametrize("returns", [False, True], ids=["release", "completion"])
def test_shutdown_grace_end_exits_with_failure_when_the_settlement_fails(
    database_url: str, returns: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    import workhorse.worker as worker_module

    with psycopg.connect(database_url) as enqueue_connection:
        task_id = Queue(enqueue_connection).enqueue(
            "process.settlement-fails", {}, options=EnqueueOptions(max_attempts=1)
        )
        enqueue_connection.commit()

    def handler(_payload: object, context: Any) -> dict[str, bool]:
        os.kill(os.getpid(), signal.SIGTERM)
        assert context.cancellation.wait(10)
        if returns:
            return {"stopped": True}
        raise context.cancellation.reason

    worker = Worker(
        worker_pool, worker_name=f"python-settlement-fails-{returns}", poll_ms=10
    ).handle("process.settlement-fails", handler)
    write_failure = RuntimeError("settlement write failed")
    if returns:
        fenced_write_rows = worker_module._fenced_write_rows

        def failing_completion(executor: Any, statement: Any, *arguments: Any) -> Any:
            if statement is STATEMENTS.complete:
                raise write_failure
            return fenced_write_rows(executor, statement, *arguments)

        monkeypatch.setattr(worker_module, "_fenced_write_rows", failing_completion)
    else:

        def failing_release(*_arguments: object) -> Any:
            raise write_failure

        monkeypatch.setattr(worker, "_release_owned", failing_release)
    exits: list[int] = []

    with pytest.raises(RuntimeError, match="settlement write failed"):
        run_worker_process(
            worker,
            shutdown_timeout_ms=100,
            force_exit=exits.append,  # type: ignore[arg-type]
        )

    assert exits == [1]
    with psycopg.connect(database_url, autocommit=True) as connection:
        runtime = connection.execute(
            "SELECT state FROM workhorse.task_runtime WHERE task_id = %s", (task_id,)
        ).fetchone()
    assert runtime == ("active",)


# The runner cancels the tokens one at a time. A batch callback can wake at the first token and
# raise while the token of another member is still live. That member must be released too.
@pytest.mark.integration
@pytest.mark.skipif(os.name == "nt", reason="POSIX process signals are required")
def test_shutdown_grace_end_releases_a_batch_member_whose_token_is_still_live(
    database_url: str,
) -> None:
    with psycopg.connect(database_url) as enqueue_connection:
        queue = Queue(enqueue_connection)
        task_ids = [
            queue.enqueue("process.batch-shutdown", {}, options=EnqueueOptions(max_attempts=1))
            for _ in range(2)
        ]
        enqueue_connection.commit()

    def states() -> list[str]:
        with psycopg.connect(database_url, autocommit=True) as connection:
            rows = connection.execute(
                "SELECT state FROM workhorse.task_runtime WHERE task_id = ANY(%s)"
                " UNION ALL"
                " SELECT state FROM workhorse.task_outcome WHERE task_id = ANY(%s)",
                (task_ids, task_ids),
            ).fetchall()
        return [state for (state,) in rows]

    def hold_the_next_cancellation(_reason: BaseException) -> None:
        # This runs on the cancelling thread, so the next token stays live until both settle.
        deadline = monotonic() + 5
        while monotonic() < deadline and "active" in states():
            sleep(0.01)

    def batch(items: list[Any]) -> list[Any]:
        for item in items:
            item.context.cancellation._on_cancel(hold_the_next_cancellation)
        os.kill(os.getpid(), signal.SIGTERM)
        while not any(item.context.cancellation.cancelled for item in items):
            sleep(0.005)
        raise RuntimeError("stopped at the shutdown abort")

    worker = Worker(
        worker_pool, worker_name="python-batch-shutdown", poll_ms=10, concurrency=2
    ).handle_batch("process.batch-shutdown", batch, max_size=2, linger_ms=5_000)
    exits: list[int] = []
    run_worker_process(
        worker,
        shutdown_timeout_ms=100,
        force_exit=exits.append,  # type: ignore[arg-type]
    )

    assert exits == [0]
    assert states() == ["ready", "ready"]


# ADR 0131 section 5.7: the last record of a run path is complete on standard output when the path
# ends. The child keeps a copy of each line that the writer gives to standard output.

STDOUT_LOG_CHILD = Path(__file__).parent / "stdout_log_child.py"


def _one_shot_environment(database_url: str, copy: Path, level: str | None) -> dict[str, str]:
    environment = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith("OTEL_") and key != "WORKHORSE_LOG_LEVEL"
    }
    environment["WORKHORSE_TEST_DATABASE_URL"] = database_url
    environment["WORKHORSE_TEST_COPY"] = str(copy)
    if level is not None:
        environment["WORKHORSE_LOG_LEVEL"] = level
    return environment


def _check_one_shot(stdout: bytes, copy: Path) -> list[dict[str, Any]]:
    """Standard output ends with a line end, and its lines are the lines of the copy file."""
    import json

    copied = copy.read_bytes()
    assert stdout.endswith(b"\n")
    assert stdout.splitlines() == copied.splitlines()
    return [json.loads(line) for line in copied.splitlines()]


@pytest.mark.parametrize("level", [None, "debug"], ids=["default", "debug"])
def test_one_shot_exit_after_run_once(database_url: str, tmp_path: Path, level: str | None) -> None:
    """[one-shot exit] run_once on one successful task."""
    copy = tmp_path / "copy.ndjson"
    completed = subprocess.run(
        [sys.executable, str(STDOUT_LOG_CHILD), "one-shot", "run-once", f"one-shot-{level}"],
        capture_output=True,
        timeout=30,
        env=_one_shot_environment(database_url, copy, level),
        check=False,
    )
    assert completed.returncode == 0, completed.stderr.decode(errors="replace")
    records = _check_one_shot(completed.stdout, copy)
    events = [record["eventName"] for record in records]
    finished = [
        record for record in records if record["eventName"] == "workhorse.task.execution_finished"
    ]
    assert [record["attributes"]["workhorse.handler.outcome"] for record in finished] == [
        "succeeded"
    ]
    if level is None:
        assert all(record["severityText"] != "DEBUG" for record in records)
    else:
        start = events.index("workhorse.task.execution_finished")
        assert events[start + 1] == "workhorse.handler.finished"


@pytest.mark.parametrize("level", [None, "debug"], ids=["default", "debug"])
def test_one_shot_exit_after_the_process_runner(
    database_url: str, tmp_path: Path, level: str | None
) -> None:
    """[one-shot exit] run_worker_process ends through _run_continuously after SIGTERM. The copy
    holds workhorse.worker.stopped, and standard output ends with the same line."""
    copy = tmp_path / "copy.ndjson"
    process = subprocess.Popen(
        [sys.executable, str(STDOUT_LOG_CHILD), "one-shot", "process", f"one-shot-run-{level}"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=_one_shot_environment(database_url, copy, level),
    )
    try:
        eventually(
            lambda: copy.exists() and b"workhorse.task.execution_finished" in copy.read_bytes(),
            "the child process never finished its task",
            timeout_s=20,
        )
        process.send_signal(signal.SIGTERM)
        stdout, stderr = process.communicate(timeout=30)
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(5)
    assert process.returncode == 0, stderr.decode(errors="replace")
    records = _check_one_shot(stdout, copy)
    assert "workhorse.worker.stopped" in [record["eventName"] for record in records]
