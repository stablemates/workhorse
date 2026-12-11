"""The standard output route of the worker records (ADR 0131).

The encoder reads ``protocol/log-format/records.json``, the environment reader reads
``protocol/log-format/environment.json``, and the writer cases follow the SM-2105 implementation
plan. A case that needs its own process runs ``stdout_log_child.py``.
"""

from __future__ import annotations

import errno
import json
import os
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

from workhorse import _stdout_log
from workhorse._stdout_log import (
    LOG_LEVEL_ERROR_MESSAGE,
    StdoutLogWriter,
    WorkerLogSink,
    encode_log_line,
    read_log_threshold,
    read_service_name,
)
from workhorse.worker import Worker

PROTOCOL = Path(__file__).parents[2] / "protocol" / "log-format"
CHILD = Path(__file__).with_name("stdout_log_child.py")
CHILD_TIMEOUT_SECONDS = 30


def _vectors() -> list[dict[str, Any]]:
    return json.loads((PROTOCOL / "records.json").read_text(encoding="utf-8"))["vectors"]


def _environment() -> dict[str, Any]:
    return json.loads((PROTOCOL / "environment.json").read_text(encoding="utf-8"))


def _string_from_utf16(units: list[int]) -> str:
    """Each UTF-16 code unit as one code point, as ``String.fromCharCode`` keeps each unit
    (protocol/log-format/README.md). The test does not join a surrogate pair: the encoder must
    do that, so a vector with a pair checks the encoder."""
    return "".join(chr(unit) for unit in units)


def _attribute_value(attribute: dict[str, Any]) -> object:
    value = attribute["value"]
    if attribute["type"] == "double":
        return float(value)
    return value


@pytest.mark.parametrize(
    "vector",
    [vector for vector in _vectors() if not vector.get("rawUtf8Only")],
    ids=lambda vector: vector["id"],
)
def test_the_encoder_gives_the_bytes_of_each_vector(vector: dict[str, Any]) -> None:
    record = vector["record"]
    body = _string_from_utf16(record["bodyUtf16"]) if "bodyUtf16" in record else record["body"]
    attributes = [
        (attribute["key"], _attribute_value(attribute)) for attribute in record["attributes"]
    ]
    line = encode_log_line(
        int(record["timeUnixNano"]),
        record["severity"].upper(),
        record.get("eventName"),
        body,
        attributes,
        vector["resource"],
    )
    assert line == vector["expected"].encode("utf-8")


def test_the_vectors_cover_a_lone_surrogate() -> None:
    assert any(vector.get("utf16Only") for vector in _vectors())


_RESOURCE = {"service.name": "test", "telemetry.sdk.language": "python"}
# The two UTF-16 code units of U+1F600, as two code points of a Python string.
_PAIR = "\ud83d\ude00"


def _attributes_of(line: bytes) -> bytes:
    start = line.index(b'"attributes":{') + len(b'"attributes":')
    return line[start : line.index(b',"resource"', start)]


def test_the_test_string_keeps_each_code_unit() -> None:
    """The test gives each code unit to the encoder as it is, so it cannot join a pair for the
    encoder and hide an encoder that writes a pair as two escapes."""
    assert _string_from_utf16([0xD83D, 0xDE00]) == _PAIR
    assert _string_from_utf16([0x61, 0xD800, 0x62]) == "a\ud800b"


def test_a_surrogate_pair_in_a_value_is_one_character() -> None:
    """Node.js writes the UTF-8 bytes of U+1F600 for a string with its two code units. The
    encoder does the same for a Python string that holds the two units as code points. A lone
    surrogate stays an escape."""
    line = encode_log_line(
        0,
        "INFO",
        None,
        f"{_PAIR}\ud800",
        [("workhorse.test.value", f"x{_PAIR}y"), ("workhorse.test.list", [_PAIR, "\udfff"])],
        _RESOURCE,
    )
    assert b'"body":"\xf0\x9f\x98\x80\\ud800"' in line
    assert _attributes_of(line) == (
        b'{"workhorse.test.list":["\xf0\x9f\x98\x80","\\udfff"],'
        b'"workhorse.test.value":"x\xf0\x9f\x98\x80y"}'
    )
    # A low surrogate before a high one is not a pair.
    reversed_line = encode_log_line(0, "INFO", None, "\ude00\ud83d", [], _RESOURCE)
    assert b'"body":"\\ude00\\ud83d"' in reversed_line


def test_a_surrogate_pair_in_a_key_is_one_character() -> None:
    """A key with the two code units of U+1F600 is the same JavaScript string as the key with
    the character. The two keys are one key, the last value wins, and the key sorts by the code
    point U+1F600, after U+FF61. A lone surrogate sorts by its own code point."""
    line = encode_log_line(
        0,
        "INFO",
        None,
        "body",
        [
            (f"k{_PAIR}", "first"),
            ("k\uff61", "middle"),
            ("k\U0001f600", "last"),
            ("k\ud800", "lone"),
        ],
        _RESOURCE,
    )
    assert _attributes_of(line) == (
        b'{"k\\ud800":"lone","k\xef\xbd\xa1":"middle","k\xf0\x9f\x98\x80":"last"}'
    )


@pytest.mark.parametrize("case", _environment()["levels"], ids=lambda case: case["id"])
def test_the_level_reader_follows_each_case(case: dict[str, Any]) -> None:
    if "error" in case:
        with pytest.raises(ValueError) as raised:
            read_log_threshold(case["value"])
        assert str(raised.value) == case["error"]
    else:
        assert read_log_threshold(case["value"]) == case["threshold"]


@pytest.mark.parametrize("case", _environment()["serviceNames"], ids=lambda case: case["id"])
def test_the_service_name_reader_follows_each_case(case: dict[str, Any]) -> None:
    language = _environment()["languages"]["python"]
    assert language == _stdout_log.LANGUAGE
    assert read_service_name(case["value"]) == case["expected"].replace("<language>", language)


class _Pool:
    max_size = 4


@pytest.mark.parametrize(
    "case",
    [case for case in _environment()["levels"] if "error" in case],
    ids=lambda case: case["id"],
)
def test_an_invalid_level_stops_the_worker_constructor(
    case: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    """[invalid level] The constructor refuses each invalid value, also with a logger provider:
    the test process can have one."""
    monkeypatch.setenv("WORKHORSE_LOG_LEVEL", case["value"])
    with pytest.raises(ValueError) as raised:
        Worker(_Pool(), queue="levels")  # type: ignore[arg-type]
    assert str(raised.value) == LOG_LEVEL_ERROR_MESSAGE == case["error"]


def test_the_worker_reads_the_level_and_the_service_name(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("WORKHORSE_LOG_LEVEL", "Warn")
    monkeypatch.setenv("OTEL_SERVICE_NAME", "billing-worker")
    worker = Worker(_Pool(), queue="levels")  # type: ignore[arg-type]
    assert worker._log_sink.threshold == 13
    assert worker._log_sink.resource == {
        "service.name": "billing-worker",
        "telemetry.sdk.language": "python",
    }


# The writer, with a fake output.


class _Output:
    """A fake ``os.write``. Each call can accept fewer bytes or fail, as a script says."""

    def __init__(self, limit: int | None = None) -> None:
        self.limit = limit
        self.calls = 0
        self.data = bytearray()
        self.failures: dict[int, BaseException] = {}
        self._lock = threading.Lock()

    def write(self, _descriptor: int, view: memoryview) -> int:
        with self._lock:
            self.calls += 1
            failure = self.failures.pop(self.calls, None)
            if failure is not None:
                raise failure
            accepted = len(view) if self.limit is None else min(self.limit, len(view))
            self.data.extend(view[:accepted])
            return accepted

    def lines(self) -> list[bytes]:
        return bytes(self.data).splitlines(keepends=True)


def _line(index: int) -> bytes:
    return encode_log_line(
        1_796_890_530_123_000_000,
        "INFO",
        "workhorse.worker.started",
        f"line {index}",
        [("workhorse.test.index", index)],
        {"service.name": "test", "telemetry.sdk.language": "python"},
    )


def test_short_write() -> None:
    """[short write] Each call accepts at most 3 bytes. Each line arrives complete, in order."""
    output = _Output(limit=3)
    writer = StdoutLogWriter(write=output.write, report=lambda _message: None)
    lines = [_line(index) for index in range(5)]
    for line in lines:
        writer.write(line)
        # The call returns only after the last byte of its line.
        assert bytes(output.data).endswith(line)
    assert output.lines() == lines


def test_closed_output() -> None:
    """[closed output] EPIPE at the second line turns off the route for good."""
    output = _Output()
    output.failures[2] = BrokenPipeError(errno.EPIPE, "Broken pipe")
    reports: list[str] = []
    writer = StdoutLogWriter(write=output.write, report=reports.append)
    writer.write(_line(0))
    writer.write(_line(1))
    assert writer.closed
    calls = output.calls
    writer.write(_line(2))
    assert output.calls == calls
    assert output.lines() == [_line(0)]
    assert reports == ["Workhorse stopped writing log records because standard output is closed"]


def test_closed_output_costs_no_encode(monkeypatch: pytest.MonkeyPatch) -> None:
    """[closed output] After the route is off, a record costs no encode."""
    output = _Output()
    output.failures[1] = OSError(errno.EBADF, "Bad file descriptor")
    writer = StdoutLogWriter(write=output.write, report=lambda _message: None)
    sink = WorkerLogSink(5, "test", writer=lambda: writer)
    _no_provider(monkeypatch)
    sink.emit("INFO", "workhorse.worker.started", "Worker started")
    assert writer.closed
    encoded: list[object] = []
    monkeypatch.setattr(_stdout_log, "encode_log_line", lambda *args: encoded.append(args))
    sink.emit("INFO", "workhorse.worker.started", "Worker started")
    assert encoded == []


def test_other_error() -> None:
    """[other error] EIO drops that line. The next line is written, and the report is once."""
    output = _Output()
    output.failures[1] = OSError(errno.EIO, "Input/output error")
    output.failures[3] = OSError(errno.ENOSPC, "No space left on device")
    reports: list[str] = []
    writer = StdoutLogWriter(write=output.write, report=reports.append)
    for index in range(4):
        writer.write(_line(index))
    assert not writer.closed
    assert output.lines() == [_line(1), _line(3)]
    assert reports == ["Workhorse could not write a log record to standard output (EIO)"]


def test_blocking_io_error_drops_the_line() -> None:
    """A non-blocking standard output is not supported: EAGAIN drops the line (ADR 0131 5.4)."""
    output = _Output()
    output.failures[1] = BlockingIOError(errno.EAGAIN, "Resource temporarily unavailable")
    writer = StdoutLogWriter(write=output.write, report=lambda _message: None)
    writer.write(_line(0))
    writer.write(_line(1))
    assert output.lines() == [_line(1)]


def test_no_mixed_lines() -> None:
    """[no mixed lines] Two threads with 10,000 lines each give 20,000 complete lines."""
    output = _Output(limit=7)
    writer = StdoutLogWriter(write=output.write, report=lambda _message: None)
    lines = {
        thread: [_line(thread * 100_000 + index) for index in range(10_000)] for thread in (1, 2)
    }

    def write(thread: int) -> None:
        for line in lines[thread]:
            writer.write(line)

    threads = [threading.Thread(target=write, args=(thread,)) for thread in lines]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(60)
    written = output.lines()
    assert len(written) == 20_000
    for expected in lines.values():
        members = set(expected)
        assert [line for line in written if line in members] == expected
    assert set(written) == {line for expected in lines.values() for line in expected}


def test_no_throw(monkeypatch: pytest.MonkeyPatch) -> None:
    """[no throw] An output that raises an unexpected error never reaches the caller."""

    def explode(_descriptor: int, _view: memoryview) -> int:
        raise RuntimeError("the output failed")

    writer = StdoutLogWriter(write=explode, report=lambda _message: None)
    writer.write(_line(0))
    sink = WorkerLogSink(5, "test", writer=lambda: writer)
    _no_provider(monkeypatch)
    sink.emit("INFO", "workhorse.worker.started", "Worker started")

    def failing_writer() -> StdoutLogWriter:
        raise RuntimeError("no writer")

    WorkerLogSink(5, "test", writer=failing_writer).emit(
        "INFO", "workhorse.worker.started", "Worker started"
    )


def test_a_nested_record_on_the_writing_thread_is_dropped() -> None:
    """A record that arrives on the thread that writes, as from a signal handler, is dropped and
    reported once. It never waits for the lock of its own thread."""
    reports: list[str] = []
    nested: list[bytes] = []
    data = bytearray()

    def write(_descriptor: int, view: memoryview) -> int:
        if not nested:
            nested.append(_line(99))
            writer.write(nested[0])
        data.extend(view)
        return len(view)

    writer = StdoutLogWriter(write=write, report=reports.append)

    def write_two() -> None:
        writer.write(_line(0))
        writer.write(_line(1))

    # A writer that takes its own lock again would wait forever, so the writes run on a thread
    # with a bound.
    thread = threading.Thread(target=write_two, daemon=True)
    thread.start()
    thread.join(5)
    assert not thread.is_alive(), "the nested record waited for the lock of its thread"
    assert bytes(data).splitlines(keepends=True) == [_line(0), _line(1)]
    assert len(reports) == 1


def _no_provider(monkeypatch: pytest.MonkeyPatch) -> None:
    from workhorse import _telemetry  # noqa: PLC0415

    monkeypatch.setattr(_telemetry, "lookup_logger_provider", lambda: _telemetry.LOOKUP_NOT_STARTED)


def test_the_sink_maps_an_error_record_to_warn_before_the_threshold(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    output = _Output()
    writer = StdoutLogWriter(write=output.write, report=lambda _message: None)
    _no_provider(monkeypatch)
    sink = WorkerLogSink(13, "test", writer=lambda: writer)
    sink.emit("ERROR", "workhorse.worker.reporter_failed", "Reporter failed")
    sink.emit("INFO", "workhorse.worker.started", "Worker started")
    records = [json.loads(line) for line in output.lines()]
    assert [(record["severityText"], record["severityNumber"]) for record in records] == [
        ("WARN", 13)
    ]


def test_off_writes_nothing(monkeypatch: pytest.MonkeyPatch) -> None:
    output = _Output()
    writer = StdoutLogWriter(write=output.write, report=lambda _message: None)
    _no_provider(monkeypatch)
    WorkerLogSink(None, "test", writer=lambda: writer).emit(
        "WARN", "workhorse.worker.polling_only", "Worker polls"
    )
    assert output.calls == 0


# The writer in a child process.


def _child_environment(extra: dict[str, str] | None = None) -> dict[str, str]:
    environment = {
        key: value
        for key, value in os.environ.items()
        if not key.startswith("OTEL_") and key != "WORKHORSE_LOG_LEVEL"
    }
    environment.update(extra or {})
    return environment


def _run_child(
    *arguments: str, environment: dict[str, str] | None = None
) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        [sys.executable, str(CHILD), *arguments],
        capture_output=True,
        timeout=CHILD_TIMEOUT_SECONDS,
        env=_child_environment(environment),
        check=False,
    )


def _steps(stdout: bytes) -> list[str]:
    return [
        json.loads(line)["attributes"].get("workhorse.test.step", "")
        for line in stdout.splitlines()
    ]


def test_fork_held_lock() -> None:
    """[fork held lock] The child writes its own record. It does not wait for the lock that a
    thread of the parent held at the fork."""
    completed = _run_child("fork-held-lock")
    assert completed.returncode == 0, completed.stderr
    assert _steps(completed.stdout) == ["parent", "child", "parent-after"]


def test_fork_closed_parent() -> None:
    """[fork closed parent] The parent turned off its route after EPIPE. The child of
    ``os.fork`` writes its record to its new pipe."""
    completed = _run_child("fork-closed-parent")
    assert completed.returncode == 0, completed.stderr
    assert _steps(completed.stdout) == ["child"]
    assert completed.stderr.count(b"standard output is closed") == 1


def _watchdog(child: subprocess.Popen[bytes]) -> threading.Timer:
    """Kills ``child`` at ``CHILD_TIMEOUT_SECONDS``. A killed child closes its pipes, so a blocked
    read of the test returns and the test fails. A writer that waits forever thus does not hang
    the job. The caller cancels the timer."""
    timer = threading.Timer(CHILD_TIMEOUT_SECONDS, child.kill)
    timer.daemon = True
    timer.start()
    return timer


def test_real_pipe_with_a_slow_reader() -> None:
    """[real pipe] With a slow reader, each line arrives complete and in order."""
    count = 2_000
    child = subprocess.Popen(
        [sys.executable, str(CHILD), "real-pipe", str(count)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=_child_environment(),
    )
    assert child.stdout is not None
    data = bytearray()
    deadline = time.monotonic() + CHILD_TIMEOUT_SECONDS
    watchdog = _watchdog(child)
    try:
        while chunk := child.stdout.read1(16_384):
            data.extend(chunk)
            time.sleep(0.002)
            assert time.monotonic() < deadline
        assert child.wait(CHILD_TIMEOUT_SECONDS) == 0
    finally:
        watchdog.cancel()
        child.kill()
        child.wait()
    lines = bytes(data).splitlines()
    assert [json.loads(line)["attributes"]["workhorse.test.index"] for line in lines] == list(
        range(count)
    )
    assert bytes(data).endswith(b"\n")


def test_real_pipe_with_a_closed_reader(tmp_path: Path) -> None:
    """[real pipe] When the parent closes the read end, the child exits with status 0 and one
    report."""
    result = tmp_path / "result.json"
    child = subprocess.Popen(
        [sys.executable, str(CHILD), "closed-reader"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=_child_environment({"WORKHORSE_TEST_RESULT": str(result)}),
    )
    assert child.stdout is not None and child.stderr is not None
    watchdog = _watchdog(child)
    try:
        first = child.stdout.readline()
        child.stdout.close()
        stderr = child.stderr.read()
        assert child.wait(CHILD_TIMEOUT_SECONDS) == 0, stderr
    finally:
        watchdog.cancel()
        child.kill()
        child.wait()
    assert json.loads(first)["attributes"]["workhorse.test.index"] == 0
    assert (
        stderr.count(b"Workhorse stopped writing log records because standard output is closed")
        == 1
    )
    assert json.loads(result.read_text(encoding="utf-8"))["closed"] is True


def test_signal_handler_during_write() -> None:
    """[signal handler during write] A SIGALRM handler writes a record while its thread waits in
    a write to a stalled reader. The record is dropped, and each line that arrives is whole."""
    child = subprocess.Popen(
        [sys.executable, str(CHILD), "signal-during-write"],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=_child_environment(),
    )
    try:
        time.sleep(1.5)
        stdout, stderr = child.communicate(timeout=CHILD_TIMEOUT_SECONDS)
    finally:
        child.kill()
        child.wait()
    assert child.returncode == 0, stderr
    assert stdout.endswith(b"\n")
    assert _steps(stdout) == ["large", "after"]
    assert stderr.count(b"a record arrived while its thread wrote a record") == 1


def test_fork_during_first_use() -> None:
    """[fork during first use] A thread of the parent writes the first record of the process at
    the fork. The child does not wait for a lock that the thread held."""
    completed = _run_child("fork-during-first-use")
    assert completed.returncode == 0, completed.stderr
    assert sorted(_steps(completed.stdout)) == ["child", "thread"]


def test_signal_at_first_use() -> None:
    """[signal at first use] A signal handler that writes a record at the first record of the
    process does not deadlock, and both records arrive whole."""
    completed = _run_child("signal-at-first-use")
    assert completed.returncode == 0, completed.stderr
    assert completed.stdout.endswith(b"\n")
    assert sorted(_steps(completed.stdout)) == ["first", "handler"]


# The provider lookup (ADR 0131 section 3.1).

_PROVIDER_MODULE = """
import os

from opentelemetry.sdk._logs import LoggerProvider
from opentelemetry.sdk._logs.export import InMemoryLogRecordExporter, SimpleLogRecordProcessor

EXPORTER = InMemoryLogRecordExporter()
# Each callback runs in the constructor of Loading, after the processor is set.
CALLBACKS = []


def _count():
    with open(os.environ["WORKHORSE_TEST_PROVIDER_COUNTER"], "a", encoding="utf-8") as counter:
        counter.write("load\\n")


class Raising:
    def __init__(self):
        _count()
        raise RuntimeError("the provider failed")


class Loading(LoggerProvider):
    def __init__(self):
        _count()
        super().__init__()
        self.add_log_record_processor(SimpleLogRecordProcessor(EXPORTER))
        for callback in list(CALLBACKS):
            callback()
"""

_ENTRY_POINTS = """[opentelemetry_logger_provider]
workhorse_raising = workhorse_test_provider:Raising
workhorse_loading = workhorse_test_provider:Loading
"""


@pytest.fixture
def provider_environment(tmp_path: Path) -> Iterator[dict[str, str]]:
    """A directory with a provider module and its entry points, on PYTHONPATH."""
    packages = tmp_path / "packages"
    distribution = packages / "workhorse_test_provider-0.dist-info"
    distribution.mkdir(parents=True)
    (packages / "workhorse_test_provider.py").write_text(_PROVIDER_MODULE, encoding="utf-8")
    (distribution / "METADATA").write_text(
        "Metadata-Version: 2.1\nName: workhorse-test-provider\nVersion: 0\n", encoding="utf-8"
    )
    (distribution / "entry_points.txt").write_text(_ENTRY_POINTS, encoding="utf-8")
    path = os.pathsep.join([str(packages), *filter(None, [os.environ.get("PYTHONPATH")])])
    yield {
        "PYTHONPATH": path,
        "WORKHORSE_LOG_LEVEL": "debug",
        "WORKHORSE_TEST_PROVIDER_COUNTER": str(tmp_path / "counter"),
        "WORKHORSE_TEST_RESULT": str(tmp_path / "result.json"),
    }


def _labels(stdout: bytes) -> list[str]:
    return [json.loads(line)["attributes"]["workhorse.task.type"] for line in stdout.splitlines()]


def _lookup_child(
    scenario: str, environment: dict[str, str], *arguments: str
) -> tuple[subprocess.CompletedProcess[bytes], dict[str, Any]]:
    completed = _run_child(scenario, *arguments, environment=environment)
    assert completed.returncode == 0, completed.stderr.decode(errors="replace")
    result = json.loads(Path(environment["WORKHORSE_TEST_RESULT"]).read_text(encoding="utf-8"))
    return completed, result


def test_provider_calls_back_during_load(provider_environment: dict[str, str]) -> None:
    """[provider calls back during load] A provider constructor that writes a worker record
    ends without a deadlock. Its record goes to standard output, and the later records go to the
    provider."""
    completed, result = _lookup_child(
        "provider-calls-back-during-load",
        {**provider_environment, "OTEL_PYTHON_LOGGER_PROVIDER": "workhorse_loading"},
    )
    assert _labels(completed.stdout) == ["constructor"]
    assert result == {"loads": 1, "exported": ["loads", "after"]}


@pytest.mark.parametrize("nth", ["1", "2"], ids=["change-to-loading", "change-to-done"])
def test_signal_during_lookup_transition(provider_environment: dict[str, str], nth: str) -> None:
    """[signal during lookup transition] A signal handler that writes a worker record while the
    lookup holds its lock never waits for that lock. Its record goes to standard output."""
    completed, result = _lookup_child(
        "signal-during-lookup",
        {**provider_environment, "OTEL_PYTHON_LOGGER_PROVIDER": "workhorse_loading"},
        nth,
    )
    assert _labels(completed.stdout) == ["handler"]
    assert completed.stdout.endswith(b"\n")
    assert result == {"loads": 1, "handled": 1, "exported": ["loads"]}


def test_lookup_state_after_fork(provider_environment: dict[str, str]) -> None:
    """[lookup state after fork] A thread of the parent loads the provider and holds the lookup
    at the fork. The child gets a new lock and state, and makes its own lookup."""
    _completed, result = _lookup_child(
        "lookup-state-after-fork",
        {**provider_environment, "OTEL_PYTHON_LOGGER_PROVIDER": "workhorse_loading"},
    )
    assert result == {"child": 0, "held": True}


def test_logger_configurator_calls_back(provider_environment: dict[str, str]) -> None:
    """[configurator calls back] A logger configurator that writes a worker record runs while the
    SDK holds its logger cache lock. The record goes to standard output, and the process does not
    deadlock. The later records go to the provider."""
    completed, result = _lookup_child("configurator-calls-back", provider_environment)
    assert [json.loads(line)["eventName"] for line in completed.stdout.splitlines()] == [
        "workhorse.worker.paused"
    ]
    assert result == {"configured": ["workhorse"], "exported": ["first", "second"]}


def test_signal_in_logger_cache(provider_environment: dict[str, str]) -> None:
    """[signal in logger cache] A signal handler writes a worker record while the SDK holds its
    logger cache lock for the first logger of Workhorse. The record goes to standard output."""
    completed, result = _lookup_child("signal-in-logger-cache", provider_environment)
    assert _labels(completed.stdout) == ["handler"]
    assert result == {"handled": 1, "exported": ["first"]}


def test_failed_lookup_then_fork(provider_environment: dict[str, str]) -> None:
    """[failed lookup then fork] A failed lookup is final only in the process that made it. A
    child of ``os.fork`` registers a provider, and its record goes to that provider."""
    completed, result = _lookup_child(
        "failed-lookup-then-fork",
        {**provider_environment, "OTEL_PYTHON_LOGGER_PROVIDER": "workhorse_raising"},
    )
    assert _labels(completed.stdout) == ["parent"]
    assert result == {"child": 0, "parent": 3, "loads": 1}


def test_hook_before_sdk_fork_hook(provider_environment: dict[str, str]) -> None:
    """[hook before SDK fork hook] The parent has its logger, and a thread of the parent holds
    the logger cache lock of the SDK at the fork. An at-fork child hook that runs before the hook
    of the SDK writes a worker record. The child keeps the logger of the parent, so the record
    goes to the provider and the child does not wait for that lock."""
    completed, result = _lookup_child("hook-before-sdk-fork-hook", provider_environment)
    assert completed.stdout == b""
    assert result == {"child": 0, "exported": ["parent"]}


def test_raising_provider_at_import(provider_environment: dict[str, str]) -> None:
    """[raising provider at import] A provider that raises does not stop ``import workhorse``. A
    worker record then goes to standard output, and a Queue record goes nowhere."""
    completed, result = _lookup_child(
        "raising-provider-at-import",
        {**provider_environment, "OTEL_PYTHON_LOGGER_PROVIDER": "workhorse_raising"},
    )
    assert _labels(completed.stdout) == ["first", "second"]
    assert result == {"loads": 1, "state": 3}


def test_raising_provider(provider_environment: dict[str, str]) -> None:
    """[raising provider] The record goes to standard output, the worker continues, and the
    lookup runs one time."""
    completed, result = _lookup_child("raising-provider", provider_environment)
    assert _labels(completed.stdout) == ["first", "second", "third"]
    assert result == {"loads": 1, "state": 3}


def test_environment_provider(provider_environment: dict[str, str]) -> None:
    """[environment provider] A provider from OTEL_PYTHON_LOGGER_PROVIDER gets each record."""
    completed, result = _lookup_child(
        "environment-provider",
        {**provider_environment, "OTEL_PYTHON_LOGGER_PROVIDER": "workhorse_loading"},
    )
    assert completed.stdout == b""
    assert result == {"loads": 1, "exported": ["first", "second"]}


def test_concurrent_first_lookup(provider_environment: dict[str, str]) -> None:
    """[concurrent first lookup] Eight first records at the same time load the provider one
    time, and the writer gets eight lines."""
    completed, result = _lookup_child(
        "concurrent-first-lookup",
        {**provider_environment, "OTEL_PYTHON_LOGGER_PROVIDER": "workhorse_raising"},
    )
    assert sorted(_labels(completed.stdout)) == sorted(f"thread-{index}" for index in range(8))
    assert result == {"loads": 1, "state": 3}


def test_proxy_then_environment_provider(provider_environment: dict[str, str]) -> None:
    """[proxy then environment provider] The proxy is not a provider, so the next record looks
    up again and loads the provider of the variable one time."""
    completed, result = _lookup_child("proxy-then-environment-provider", provider_environment)
    assert _labels(completed.stdout) == ["before", "constructor"]
    assert result == {"loads": 1, "exported": ["loads", "after"]}


def test_late_registration(provider_environment: dict[str, str]) -> None:
    """[late registration] A provider set after the worker constructor gets the next record, and
    the writer gets nothing from that point."""
    completed, result = _lookup_child("late-registration", provider_environment)
    assert _labels(completed.stdout) == ["before"]
    assert result == {"exported": ["after"]}
