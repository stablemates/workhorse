"""Child processes of the standard output log tests (ADR 0131).

Each scenario runs in its own interpreter, so it can own descriptor 1, fork, set a global
OpenTelemetry logger provider, or load one from ``OTEL_PYTHON_LOGGER_PROVIDER``. A scenario writes
only JSON lines to standard output. It writes each other result to the file that
``WORKHORSE_TEST_RESULT`` names, as one JSON object.

    python tests/stdout_log_child.py <scenario> [arguments]
"""

from __future__ import annotations

import json
import os
import signal
import sys
import threading
import time
import warnings
from collections.abc import Callable
from pathlib import Path
from typing import Any

# The test sets OTEL_PYTHON_LOGGER_PROVIDER before this import when a scenario needs it.
import workhorse  # noqa: F401
from workhorse import _stdout_log, _telemetry
from workhorse.worker import Worker


class _Pool:
    """A pool that the worker never uses: no scenario here runs the worker."""

    max_size = 4


def _worker() -> Worker:
    return Worker(_Pool(), queue="child", worker_name="child-worker")  # type: ignore[arg-type]


def _noop(_payload: object, _context: object) -> None:
    return None


def _record(worker: Worker, label: str) -> None:
    """Write one worker record: workhorse.handler.registered at DEBUG, with ``label``."""
    worker.handle(label, _noop)  # type: ignore[arg-type]


def _sink() -> _stdout_log.WorkerLogSink:
    return _stdout_log.WorkerLogSink(5, "child")


def _emit(sink: _stdout_log.WorkerLogSink, step: str, **attributes: Any) -> None:
    sink.emit(
        "INFO",
        "workhorse.worker.started",
        "Worker started",
        {"workhorse.test.step": step, **attributes},
    )


def _result(value: object) -> None:
    Path(os.environ["WORKHORSE_TEST_RESULT"]).write_text(json.dumps(value), encoding="utf-8")


def _counter() -> int:
    path = Path(os.environ["WORKHORSE_TEST_PROVIDER_COUNTER"])
    return len(path.read_text(encoding="utf-8").splitlines()) if path.exists() else 0


def _exported() -> list[str]:
    import workhorse_test_provider  # noqa: PLC0415 - a module of the test, on PYTHONPATH

    return [
        str(record.log_record.attributes.get("workhorse.task.type"))
        for record in workhorse_test_provider.EXPORTER.get_finished_logs()
        if record.log_record.attributes is not None
    ]


# The writer.


def real_pipe(count: str) -> None:
    """[real pipe] Write ``count`` lines of about 520 bytes to a pipe that the test reads."""
    sink = _sink()
    for index in range(int(count)):
        _emit(sink, "line", **{"workhorse.test.index": index, "workhorse.test.fill": "f" * 300})


def closed_reader() -> None:
    """[real pipe] Write a line each millisecond for 400 ms. The test closes the read end."""
    sink = _sink()
    deadline = time.monotonic() + 0.4
    index = 0
    while time.monotonic() < deadline:
        _emit(sink, "line", **{"workhorse.test.index": index})
        index += 1
        time.sleep(0.001)
    _result({"closed": _stdout_log.process_stdout_log_writer().closed, "lines": index})


def fork_held_lock() -> None:
    """[fork held lock] A second thread holds the writer lock while the process forks."""
    sink = _sink()
    _emit(sink, "parent")
    writer = _stdout_log.process_stdout_log_writer()
    held = threading.Event()
    release = threading.Event()

    def hold() -> None:
        with writer._lock:
            held.set()
            release.wait(30)

    holder = threading.Thread(target=hold)
    holder.start()
    held.wait(30)
    with warnings.catch_warnings():
        # Python warns about a fork with more than one thread. The test makes that state.
        warnings.simplefilter("ignore", DeprecationWarning)
        pid = os.fork()
    if pid == 0:
        # A child that waits for the lock of the parent ends by this alarm.
        signal.alarm(10)
        _emit(sink, "child")
        os._exit(0)
    _, status = os.waitpid(pid, 0)
    release.set()
    holder.join()
    _emit(sink, "parent-after")
    sys.exit(0 if os.waitstatus_to_exitcode(status) == 0 else 3)


def fork_closed_parent() -> None:
    """[fork closed parent] The parent turned off its route. The child gets a new open pipe."""
    real = os.dup(1)
    read_end, write_end = os.pipe()
    os.dup2(write_end, 1)
    os.close(write_end)
    os.close(read_end)
    sink = _sink()
    _emit(sink, "parent")
    if not _stdout_log.process_stdout_log_writer().closed:
        sys.exit(4)
    child_read, child_write = os.pipe()
    pid = os.fork()
    if pid == 0:
        signal.alarm(10)
        os.close(child_read)
        os.dup2(child_write, 1)
        _emit(sink, "child")
        os._exit(0)
    os.close(child_write)
    _, status = os.waitpid(pid, 0)
    data = b""
    while chunk := os.read(child_read, 65_536):
        data += chunk
    os.write(real, data)
    sys.exit(0 if os.waitstatus_to_exitcode(status) == 0 else 3)


def _fork() -> int:
    """Fork with ``os.fork``, which runs the hooks of ``os.register_at_fork``."""
    with warnings.catch_warnings():
        # Python warns about a fork with more than one thread. The test makes that state.
        warnings.simplefilter("ignore", DeprecationWarning)
        return os.fork()


def _stop_in_reset(thread_name: str) -> tuple[threading.Event, threading.Event]:
    """Make ``StdoutLogWriter.reset`` stop on the thread ``thread_name`` until the second event.

    The first event tells that the thread is in the reset. A writer that the module makes at the
    first record, under a lock, then holds that lock while the thread waits."""
    inside = threading.Event()
    release = threading.Event()
    original = _stdout_log.StdoutLogWriter.reset

    def reset(self: _stdout_log.StdoutLogWriter) -> None:
        original(self)
        if threading.current_thread().name == thread_name:
            inside.set()
            release.wait(30)

    _stdout_log.StdoutLogWriter.reset = reset  # type: ignore[method-assign]
    return inside, release


def fork_during_first_use() -> None:
    """[fork during first use] A second thread writes the first record of the process while the
    process forks. The child writes its own record and does not wait for a lock of that thread."""
    sink = _sink()
    inside, release = _stop_in_reset("first-use")
    first = threading.Thread(target=lambda: _emit(sink, "thread"), name="first-use")
    first.start()
    # The thread either stops in a reset of the writer, or writes its record and ends.
    while first.is_alive() and not inside.wait(0.01):
        pass
    pid = _fork()
    if pid == 0:
        signal.alarm(10)
        _emit(sink, "child")
        os._exit(0)
    _, status = os.waitpid(pid, 0)
    release.set()
    first.join(30)
    sys.exit(0 if os.waitstatus_to_exitcode(status) == 0 else 3)


def signal_at_first_use() -> None:
    """[signal at first use] A SIGUSR1 handler writes a record while the first record of the
    process makes or resets the writer. The handler never waits for a lock of its own thread."""
    signal.alarm(10)
    sink = _sink()
    handled: list[bool] = []

    def handler(_signum: int, _frame: object) -> None:
        handled.append(True)
        _emit(sink, "handler")

    signal.signal(signal.SIGUSR1, handler)
    original = _stdout_log.StdoutLogWriter.reset

    def reset(self: _stdout_log.StdoutLogWriter) -> None:
        original(self)
        if not handled:
            signal.raise_signal(signal.SIGUSR1)

    _stdout_log.StdoutLogWriter.reset = reset  # type: ignore[method-assign]
    _emit(sink, "first")
    if not handled:
        # The first record made no writer and reset none, so the signal comes after it.
        signal.raise_signal(signal.SIGUSR1)


def signal_during_write() -> None:
    """[signal handler during write] A SIGALRM handler writes a record during a stalled write."""
    sink = _sink()

    def handler(_signum: int, _frame: object) -> None:
        _emit(sink, "handler")

    signal.signal(signal.SIGALRM, handler)
    signal.setitimer(signal.ITIMER_REAL, 0.3)
    # The test reads nothing for a while, so this write waits on the full pipe.
    _emit(sink, "large", **{"workhorse.test.fill": "x" * 400_000})
    _emit(sink, "after")


# The provider lookup.


def raising_provider_at_import() -> None:
    """[raising provider at import] The import succeeded. A worker record goes to standard
    output, and a Queue record goes nowhere."""
    worker = _worker()
    _record(worker, "first")
    _telemetry.emit_log("INFO", "workhorse.task.enqueued", "Task enqueued", {})
    _record(worker, "second")
    _result({"loads": _counter(), "state": _telemetry._LOOKUP.state})


def raising_provider() -> None:
    """[raising provider] The variable names a provider that raises after the import."""
    worker = _worker()
    os.environ["OTEL_PYTHON_LOGGER_PROVIDER"] = "workhorse_raising"
    for label in ("first", "second", "third"):
        _record(worker, label)
    _result({"loads": _counter(), "state": _telemetry._LOOKUP.state})


def environment_provider() -> None:
    """[environment provider] The variable names a provider that loads."""
    worker = _worker()
    _record(worker, "first")
    _record(worker, "second")
    _result({"loads": _counter(), "exported": _exported()})


def concurrent_first_lookup() -> None:
    """[concurrent first lookup] Eight threads write their first record at the same time."""
    worker = _worker()
    barrier = threading.Barrier(8)

    def write(index: int) -> None:
        barrier.wait(10)
        _record(worker, f"thread-{index}")

    threads = [threading.Thread(target=write, args=(index,)) for index in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(30)
    _result({"loads": _counter(), "state": _telemetry._LOOKUP.state})


def _record_from_constructor(worker: Worker) -> None:
    import workhorse_test_provider  # noqa: PLC0415 - a module of the test, on PYTHONPATH

    callbacks: list[Callable[[], None]] = workhorse_test_provider.CALLBACKS
    callbacks.append(lambda: _record(worker, "constructor"))


def proxy_then_environment_provider() -> None:
    """[proxy then environment provider] The first lookup finds the proxy. A later record loads
    the provider of the variable, whose constructor writes a worker record."""
    worker = _worker()
    _record(worker, "before")
    _record_from_constructor(worker)
    os.environ["OTEL_PYTHON_LOGGER_PROVIDER"] = "workhorse_loading"
    _record(worker, "loads")
    _record(worker, "after")
    _result({"loads": _counter(), "exported": _exported()})


def provider_calls_back_during_load() -> None:
    """[provider calls back during load] The provider constructor writes a worker record."""
    worker = _worker()
    _record_from_constructor(worker)
    _record(worker, "loads")
    _record(worker, "after")
    _result({"loads": _counter(), "exported": _exported()})


def late_registration() -> None:
    """[late registration] set_logger_provider after the worker constructor."""
    from opentelemetry._logs import set_logger_provider  # noqa: PLC0415
    from opentelemetry.sdk._logs import LoggerProvider  # noqa: PLC0415
    from opentelemetry.sdk._logs.export import (  # noqa: PLC0415
        InMemoryLogRecordExporter,
        SimpleLogRecordProcessor,
    )

    worker = _worker()
    _record(worker, "before")
    exporter = InMemoryLogRecordExporter()
    provider = LoggerProvider()
    provider.add_log_record_processor(SimpleLogRecordProcessor(exporter))
    set_logger_provider(provider)
    _record(worker, "after")
    exported = [
        str((record.log_record.attributes or {}).get("workhorse.task.type"))
        for record in exporter.get_finished_logs()
    ]
    _result({"exported": exported})


class _SignalingLock:
    """Wraps the lookup lock. It raises SIGUSR1 after it takes the lock for the ``nth`` time."""

    def __init__(self, real: Any, nth: int) -> None:
        self._real = real
        self._nth = nth
        self.taken = 0

    def acquire(self, blocking: bool = True, timeout: float = -1) -> bool:
        taken = bool(self._real.acquire(blocking, timeout))
        if taken:
            self.taken += 1
            if self.taken == self._nth:
                signal.raise_signal(signal.SIGUSR1)
        return taken

    def release(self) -> None:
        self._real.release()

    def __enter__(self) -> bool:
        return self.acquire()

    def __exit__(self, *_exception: object) -> None:
        self.release()


def signal_during_lookup(nth: str) -> None:
    """[signal during lookup transition] A signal handler writes a worker record while the
    lookup holds its lock: in the change to loading (1) or in the change to done (2)."""
    worker = _worker()
    handled: list[bool] = []

    def handler(_signum: int, _frame: object) -> None:
        _record(worker, "handler")
        handled.append(True)

    signal.signal(signal.SIGUSR1, handler)
    _telemetry._LOOKUP.lock = _SignalingLock(_telemetry._LOOKUP.lock, int(nth))  # type: ignore[assignment]
    _record(worker, "loads")
    _result({"loads": _counter(), "handled": len(handled), "exported": _exported()})


def _memory_provider(**options: Any) -> tuple[Any, Any]:
    from opentelemetry.sdk._logs import LoggerProvider  # noqa: PLC0415
    from opentelemetry.sdk._logs.export import (  # noqa: PLC0415
        InMemoryLogRecordExporter,
        SimpleLogRecordProcessor,
    )

    exporter = InMemoryLogRecordExporter()
    provider = LoggerProvider(**options)
    provider.add_log_record_processor(SimpleLogRecordProcessor(exporter))
    return provider, exporter


def _types(exporter: Any) -> list[str]:
    return [
        str((record.log_record.attributes or {}).get("workhorse.task.type"))
        for record in exporter.get_finished_logs()
        if record.log_record.event_name == "workhorse.handler.registered"
    ]


def configurator_calls_back() -> None:
    """[configurator calls back] The logger configurator of the provider writes a worker record.
    The SDK holds its logger cache lock while the configurator runs."""
    from opentelemetry._logs import set_logger_provider  # noqa: PLC0415
    from opentelemetry.sdk._logs._internal import (  # noqa: PLC0415
        _default_logger_configurator,
    )

    signal.alarm(10)
    worker = _worker()
    configured: list[str] = []

    def configurator(scope: Any) -> Any:
        if not configured:
            configured.append(scope.name)
            worker.pause()
        return _default_logger_configurator(scope)

    provider, exporter = _memory_provider(_logger_configurator=configurator)
    set_logger_provider(provider)
    _record(worker, "first")
    _record(worker, "second")
    _result({"configured": configured, "exported": _types(exporter)})


def signal_in_logger_cache() -> None:
    """[signal in logger cache] A SIGUSR1 handler writes a worker record while the SDK holds its
    logger cache lock for the first logger of Workhorse."""
    from opentelemetry._logs import set_logger_provider  # noqa: PLC0415

    signal.alarm(10)
    worker = _worker()
    handled: list[bool] = []

    def handler(_signum: int, _frame: object) -> None:
        _record(worker, "handler")
        handled.append(True)

    signal.signal(signal.SIGUSR1, handler)
    provider, exporter = _memory_provider()
    provider._logger_cache_lock = _SignalingLock(provider._logger_cache_lock, 1)
    set_logger_provider(provider)
    _record(worker, "first")
    _result({"handled": len(handled), "exported": _types(exporter)})


def failed_lookup_then_fork() -> None:
    """[failed lookup then fork] The lookup of the parent fails. A child of fork registers a
    provider, and its records go to that provider."""
    from opentelemetry._logs import set_logger_provider  # noqa: PLC0415

    worker = _worker()
    _record(worker, "parent")
    parent_state = _telemetry._LOOKUP.state
    pid = _fork()
    if pid == 0:
        signal.alarm(10)
        provider, exporter = _memory_provider()
        set_logger_provider(provider)
        _record(worker, "child")
        os._exit(0 if _types(exporter) == ["child"] else 5)
    _, status = os.waitpid(pid, 0)
    _result(
        {
            "child": os.waitstatus_to_exitcode(status),
            "parent": parent_state,
            "loads": _counter(),
        }
    )


def hook_before_sdk_fork_hook() -> None:
    """[hook before SDK fork hook] The parent has its logger, and a thread of the parent holds the
    logger cache lock of the SDK at the fork. An at-fork child hook that runs after the hook of
    Workhorse and before the hook of the SDK writes a worker record. The record goes to the
    provider, and the child does not wait for that lock."""
    from opentelemetry._logs import set_logger_provider  # noqa: PLC0415

    signal.alarm(20)
    worker = _worker()
    hooked: list[bool] = []

    def child_hook() -> None:
        signal.alarm(10)
        _record(worker, "child-hook")
        hooked.append(True)

    # Workhorse registered its hook at import. The provider registers its hook when it is made.
    # Hooks run in the order of registration, so this hook runs between the two.
    os.register_at_fork(after_in_child=child_hook)
    provider, exporter = _memory_provider()
    set_logger_provider(provider)
    _record(worker, "parent")
    holding = threading.Event()
    release = threading.Event()

    def hold() -> None:
        with provider._logger_cache_lock:
            holding.set()
            release.wait(30)

    holder = threading.Thread(target=hold, name="holder")
    holder.start()
    holding.wait(10)
    pid = _fork()
    if pid == 0:
        os._exit(0 if hooked == [True] and _types(exporter) == ["parent", "child-hook"] else 5)
    release.set()
    holder.join(30)
    _, status = os.waitpid(pid, 0)
    _result({"child": os.waitstatus_to_exitcode(status), "exported": _types(exporter)})


def lookup_state_after_fork() -> None:
    """[lookup state after fork] A thread of the parent runs the lookup and holds the loading
    state at the fork. The child does its own lookup and does not wait."""
    import workhorse_test_provider  # noqa: PLC0415 - a module of the test, on PYTHONPATH

    worker = _worker()
    loading = threading.Event()
    release = threading.Event()

    def block() -> None:
        if threading.current_thread().name == "loader":
            loading.set()
            release.wait(30)

    workhorse_test_provider.CALLBACKS.append(block)
    loader = threading.Thread(target=lambda: _record(worker, "loader"), name="loader")
    loader.start()
    loading.wait(10)
    held = _telemetry._LOOKUP.lock.acquire(blocking=False)
    pid = _fork()
    if pid == 0:
        signal.alarm(10)
        _record(worker, "child")
        exported = _exported()
        os._exit(0 if exported == ["child"] and _telemetry._LOOKUP.state == 2 else 5)
    if held:
        _telemetry._LOOKUP.lock.release()
    _, status = os.waitpid(pid, 0)
    release.set()
    loader.join(30)
    _result({"child": os.waitstatus_to_exitcode(status), "held": held})


# A one-shot run path (ADR 0131 section 5.7).


def _recording_write(descriptor: int, view: memoryview) -> int:
    """Give the line to the real output, and keep a copy of the bytes that it accepted."""
    written = os.write(descriptor, view)
    with Path(os.environ["WORKHORSE_TEST_COPY"]).open("ab") as copy:
        copy.write(view[:written])
    return written


def one_shot(path: str, queue: str) -> None:
    """[one-shot exit] Run one public run path on one task, then end as that path ends."""
    from psycopg_pool import ConnectionPool  # noqa: PLC0415

    from workhorse import EnqueueOptions, Queue, run_worker_process  # noqa: PLC0415

    _stdout_log.replace_process_stdout_log_writer(
        _stdout_log.StdoutLogWriter(write=_recording_write)
    )
    with ConnectionPool(
        os.environ["WORKHORSE_TEST_DATABASE_URL"],
        min_size=0,
        max_size=4,
        kwargs={"autocommit": True},
    ) as pool:
        with pool.connection() as connection:
            Queue(connection, queue).enqueue("one-shot.succeed", {}, EnqueueOptions(queue=queue))
        worker = Worker(pool, queue=queue, worker_name="one-shot-worker", poll_ms=20)
        worker.handle("one-shot.succeed", lambda _payload, _context: {})
        if path == "run-once":
            if not worker.run_once():
                sys.exit(6)
        else:
            # The test sends SIGTERM after the task finished. The runner then drains and returns.
            run_worker_process(worker, shutdown_timeout_ms=10_000)


SCENARIOS: dict[str, Callable[..., None]] = {
    "one-shot": one_shot,
    "real-pipe": real_pipe,
    "closed-reader": closed_reader,
    "fork-held-lock": fork_held_lock,
    "fork-closed-parent": fork_closed_parent,
    "signal-during-write": signal_during_write,
    "fork-during-first-use": fork_during_first_use,
    "signal-at-first-use": signal_at_first_use,
    "configurator-calls-back": configurator_calls_back,
    "signal-in-logger-cache": signal_in_logger_cache,
    "failed-lookup-then-fork": failed_lookup_then_fork,
    "hook-before-sdk-fork-hook": hook_before_sdk_fork_hook,
    "raising-provider-at-import": raising_provider_at_import,
    "raising-provider": raising_provider,
    "environment-provider": environment_provider,
    "concurrent-first-lookup": concurrent_first_lookup,
    "proxy-then-environment-provider": proxy_then_environment_provider,
    "provider-calls-back-during-load": provider_calls_back_during_load,
    "late-registration": late_registration,
    "signal-during-lookup": signal_during_lookup,
    "lookup-state-after-fork": lookup_state_after_fork,
}


if __name__ == "__main__":
    SCENARIOS[sys.argv[1]](*sys.argv[2:])
