"""The standard output route of the worker records (ADR 0131).

A worker writes its records to standard output as JSON lines when no application logger provider
is set. Four parts do this: an encoder (one record to the bytes of one line), an environment reader
(``WORKHORSE_LOG_LEVEL`` and ``OTEL_SERVICE_NAME``), one writer for each process, and one sink for
each worker. ``Queue``, ``Admin``, and the dashboard keep ``emit_log``: their records never go to
standard output.
"""

from __future__ import annotations

import errno
import math
import os
import re
import threading
import time
from collections.abc import Callable, Iterable, Mapping
from contextlib import suppress
from json.encoder import encode_basestring
from typing import Final, Literal
from uuid import UUID

from . import _telemetry
from ._telemetry import Attributes, WorkhorseLogEvent

Severity = Literal["DEBUG", "INFO", "WARN", "ERROR"]

_SEVERITY_NUMBERS: Final[Mapping[str, int]] = {"DEBUG": 5, "INFO": 9, "WARN": 13, "ERROR": 17}

# The telemetry.sdk.language value of the Python SDK (protocol/log-format/environment.json).
LANGUAGE: Final = "python"

# The text of an invalid WORKHORSE_LOG_LEVEL. Each SDK uses the same text.
LOG_LEVEL_ERROR_MESSAGE: Final = "WORKHORSE_LOG_LEVEL must be debug, info, warn, or off"

_THRESHOLDS: Final[Mapping[str, int | None]] = {"debug": 5, "info": 9, "warn": 13, "off": None}


_ASCII_LOWER: Final = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


def read_log_threshold(value: str | None) -> int | None:
    """The lowest severity number that the writer writes, or None for ``off``.

    No value and an empty value give 9 (info). The comparison ignores the case of ASCII letters
    only, so a non-ASCII letter never matches. Each invalid value raises ``ValueError``.
    """
    if value is None or value == "":
        return 9
    # str.lower() also changes non-ASCII letters, so only A to Z change here.
    lower = value.translate(_ASCII_LOWER)
    if lower not in _THRESHOLDS:
        raise ValueError(LOG_LEVEL_ERROR_MESSAGE)
    return _THRESHOLDS[lower]


def read_service_name(value: str | None) -> str:
    """The ``service.name`` of the resource: ``OTEL_SERVICE_NAME`` as it is, or the default."""
    return f"unknown_service:{LANGUAGE}" if value is None or value == "" else value


# The largest integer that each SDK writes exactly: 2^53 - 1.
_MAX_INTEGER: Final = 9_007_199_254_740_991
_SURROGATE = re.compile("[\ud800-\udfff]")
_SURROGATE_PAIR = re.compile("[\ud800-\udbff][\udc00-\udfff]")


def _surrogate_escape(match: re.Match[str]) -> str:
    return f"\\u{ord(match.group()):04x}"


def _code_point(match: re.Match[str]) -> str:
    pair = match.group()
    return chr(0x10000 + ((ord(pair[0]) - 0xD800) << 10) + (ord(pair[1]) - 0xDC00))


def _join_surrogate_pairs(value: str) -> str:
    """The string with each high surrogate and the low surrogate after it as one code point.

    A Python string can hold the two UTF-16 code units of a character as two code points, for
    example from ``"\\ud83d\\ude00"`` or a ``surrogatepass`` decode. A JavaScript string with the
    same units is the character itself, so the line gets its UTF-8 bytes. A lone surrogate stays.
    """
    return _SURROGATE_PAIR.sub(_code_point, value) if _SURROGATE.search(value) else value


def _encode_string(value: str) -> str:
    """The JSON text of a string, as ECMAScript ``JSON.stringify`` writes it (ADR 0131 4.6).

    ``encode_basestring`` escapes ``"``, ``\\``, and each character below U+0020 with the short
    form or a lowercase ``\\u00xx``, and writes each other character as it is. A surrogate pair
    becomes one code point first. A lone surrogate, which UTF-8 cannot encode, then gets a
    lowercase ``\\udxxx`` escape.
    """
    encoded = encode_basestring(_join_surrogate_pairs(value))
    return _SURROGATE.sub(_surrogate_escape, encoded) if _SURROGATE.search(encoded) else encoded


def _encode_scalar(value: object) -> str | None:
    if isinstance(value, str):
        return _encode_string(value)
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value) if -_MAX_INTEGER <= value <= _MAX_INTEGER else None
    if isinstance(value, float):
        if not math.isfinite(value):
            return None
        # A fraction is cut toward zero. int(-0.5) is 0, so negative zero needs no case.
        truncated = int(value)
        return str(truncated) if -_MAX_INTEGER <= truncated <= _MAX_INTEGER else None
    if isinstance(value, UUID):
        return _encode_string(str(value))
    return None


def _encode_value(value: object) -> str | None:
    """The JSON text of one attribute value, or None when the value cannot be written."""
    if not isinstance(value, (list, tuple)):
        return _encode_scalar(value)
    items: list[str] = []
    for item in value:
        if isinstance(item, (list, tuple)):
            return None
        encoded = _encode_scalar(item)
        if encoded is None:
            return None
        items.append(encoded)
    return f"[{','.join(items)}]"


def _timestamp(time_ns: int) -> str:
    """The UTC time as ``YYYY-MM-DDTHH:MM:SS.mmmZ``, cut to whole milliseconds."""
    milliseconds = time_ns // 1_000_000
    seconds, millisecond = divmod(milliseconds, 1_000)
    moment = time.gmtime(seconds)
    return (
        f"{moment.tm_year:04d}-{moment.tm_mon:02d}-{moment.tm_mday:02d}T"
        f"{moment.tm_hour:02d}:{moment.tm_min:02d}:{moment.tm_sec:02d}.{millisecond:03d}Z"
    )


def encode_log_line(
    time_ns: int,
    severity: Severity,
    event_name: str | None,
    body: str,
    attributes: Iterable[tuple[str, object]],
    resource: Mapping[str, str],
) -> bytes:
    """The bytes of one line: the JSON object of the record and one ``\\n`` (ADR 0131 section 4).

    ``attributes`` are in the order that the SDK gives them. The last occurrence of a key decides,
    also when its value cannot be written. ``event.name`` has its own key, so it is dropped. A key
    gets its surrogate pairs joined before the comparison, so two keys that are the same
    JavaScript string are one key.
    """
    values: dict[str, str] = {}
    for given, value in attributes:
        key = _join_surrogate_pairs(given)
        if key == "event.name":
            continue
        values.pop(key, None)
        encoded = _encode_value(value)
        if encoded is not None:
            values[key] = encoded
    # Python compares strings by code point, as ADR 0131 section 4.5 requires.
    fields = ",".join(f"{_encode_string(key)}:{values[key]}" for key in sorted(values))
    stamp = _timestamp(time_ns)
    name = "" if event_name is None else f'"eventName":{_encode_string(event_name)},'
    line = (
        f'{{"timestamp":"{stamp}","observedTimestamp":"{stamp}",'
        f'"severityText":"{severity}","severityNumber":{_SEVERITY_NUMBERS[severity]},{name}'
        f'"body":{_encode_string(body)},"attributes":{{{fields}}},'
        f'"resource":{{"service.name":{_encode_string(resource["service.name"])},'
        f'"telemetry.sdk.language":{_encode_string(resource["telemetry.sdk.language"])}}},'
        '"scope":{"name":"workhorse"}}\n'
    )
    return line.encode("utf-8")


_CLOSED_REPORT: Final = "Workhorse stopped writing log records because standard output is closed"
_CLOSED_ERRNOS: Final = frozenset({errno.EPIPE, errno.EBADF})


def _report_to_standard_error(message: str) -> None:
    """Write one line to descriptor 2. A failure of the report is ignored."""
    with suppress(BaseException):
        os.write(2, f"{message}\n".encode("utf-8", "backslashreplace"))


class StdoutLogWriter:
    """The standard output writer of one process (ADR 0131 section 5).

    It writes each line to descriptor 1 with ``os.write`` on the calling thread, under one
    ``threading.Lock``, until the full line is written. It has no deadline, no queue, and no
    thread. ``os.write`` retries ``EINTR`` itself (PEP 475).

    A hook of ``os.register_at_fork`` resets the writer in the child of a fork. The writer also
    keeps the process ID of its state, and compares it with the current one before it reads the
    closed flag or takes the lock. Thus a record that the child writes before that hook runs, from
    a signal handler or from an earlier hook of another library, also gets a new lock. A fork that
    skips the hooks of Python is not supported (ADR 0131 section 5.8).
    """

    def __init__(
        self,
        write: Callable[[int, memoryview], int] = os.write,
        descriptor: int = 1,
        report: Callable[[str], None] = _report_to_standard_error,
    ) -> None:
        self._write = write
        self._descriptor = descriptor
        self._report = report
        self.reset()

    def reset(self) -> None:
        """Make a new lock, an open route, and a new report for the current process.

        The process ID is set last. A signal handler that writes a record during the reset thus
        finds the old process ID, and resets the writer itself. It never uses the lock of the
        parent with the process ID of the child.
        """
        self._lock = threading.Lock()
        self._closed = False
        self._failure_reported = False
        # Set while the thread writes a line. A record that arrives on the same thread in that
        # time, from a signal handler, is dropped, so it cannot wait for the lock of its thread.
        self._writing = threading.local()
        self._pid = os.getpid()

    def _current(self) -> None:
        if self._pid != os.getpid():
            self.reset()

    @property
    def closed(self) -> bool:
        """True after standard output closed. Later records cost no encode and no write."""
        self._current()
        return self._closed

    def write(self, line: bytes) -> None:
        """Write one encoded line. It never raises an ``Exception``."""
        try:
            self._current()
            if self._closed:
                return
            writing = self._writing
            if getattr(writing, "active", False):
                self._failed("a record arrived while its thread wrote a record")
                return
            writing.active = True
            try:
                with self._lock:
                    if not self._closed:
                        self._send(line)
            finally:
                writing.active = False
        except Exception:
            # A failed record never changes the result of an operation.
            pass

    def _send(self, line: bytes) -> None:
        view = memoryview(line)
        offset = 0
        while offset < len(view):
            try:
                written = self._write(self._descriptor, view[offset:])
            except OSError as error:
                if isinstance(error, BrokenPipeError) or error.errno in _CLOSED_ERRNOS:
                    self._closed = True
                    with suppress(Exception):
                        self._report(_CLOSED_REPORT)
                    return
                # Another error, also BlockingIOError, drops the rest of the line.
                self._failed(errno.errorcode.get(error.errno or 0, type(error).__name__))
                return
            if written <= 0:
                self._failed("a write accepted no byte")
                return
            offset += written

    def _failed(self, reason: str) -> None:
        if self._failure_reported:
            return
        self._failure_reported = True
        with suppress(Exception):
            self._report(f"Workhorse could not write a log record to standard output ({reason})")


class _ProcessWriter:
    """The writer of this process.

    The module makes it at import, so the first record takes no lock to make it. A signal handler
    or a fork at the first record thus finds no lock of the writer that the interrupted code or
    another thread holds.
    """

    __slots__ = ("writer",)

    def __init__(self) -> None:
        self.writer = StdoutLogWriter()

    def after_fork(self) -> None:
        self.writer.reset()


_PROCESS = _ProcessWriter()

if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_PROCESS.after_fork)


def process_stdout_log_writer() -> StdoutLogWriter:
    """The writer of this process."""
    return _PROCESS.writer


def replace_process_stdout_log_writer(writer: StdoutLogWriter) -> StdoutLogWriter:
    """Replace the writer of this process, for tests only. Returns the earlier writer."""
    previous = _PROCESS.writer
    _PROCESS.writer = writer
    return previous


class WorkerLogSink:
    """The log sink of one worker (ADR 0131 section 3).

    Worker code gives each worker record to it. For each record, an application OpenTelemetry
    logger provider wins, and the record goes to it only. Else the sink compares the severity with
    the ``WORKHORSE_LOG_LEVEL`` threshold and gives the line to the writer of the process. A
    failure of either route never reaches the caller.
    """

    def __init__(
        self,
        threshold: int | None,
        service_name: str,
        writer: Callable[[], StdoutLogWriter] = process_stdout_log_writer,
    ) -> None:
        self.threshold = threshold
        self.resource: Mapping[str, str] = {
            "service.name": service_name,
            "telemetry.sdk.language": LANGUAGE,
        }
        self._writer = writer

    @classmethod
    def from_environment(cls, environment: Mapping[str, str] | None = None) -> WorkerLogSink:
        """Read ``WORKHORSE_LOG_LEVEL`` and ``OTEL_SERVICE_NAME``. An invalid level raises."""
        values = os.environ if environment is None else environment
        threshold = read_log_threshold(values.get("WORKHORSE_LOG_LEVEL"))
        return cls(threshold, read_service_name(values.get("OTEL_SERVICE_NAME")))

    def emit(
        self,
        severity: Severity,
        event_name: WorkhorseLogEvent,
        body: str,
        attributes: Attributes | None = None,
    ) -> None:
        # The catalogue has no worker record at ERROR, so an error record is a WARN record
        # (ADR 0131 section 4.3). The OpenTelemetry route already writes it at WARN.
        level: Literal["DEBUG", "INFO", "WARN"] = "WARN" if severity == "ERROR" else severity
        try:
            # The provider is read for each record, so a provider that the application sets after
            # the worker constructor gets the next record.
            if _telemetry.lookup_logger_provider() == _telemetry.LOOKUP_DONE:
                _telemetry.emit_log(level, event_name, body, attributes)
                return
            threshold = self.threshold
            if threshold is None or _SEVERITY_NUMBERS[level] < threshold:
                return
            writer = self._writer()
            if writer.closed:
                return
            line = encode_log_line(
                time.time_ns(),
                level,
                event_name,
                body,
                () if attributes is None else attributes.items(),
                self.resource,
            )
            writer.write(line)
        except Exception:
            # A failed record never changes the result of an operation.
            pass


__all__ = [
    "LANGUAGE",
    "LOG_LEVEL_ERROR_MESSAGE",
    "StdoutLogWriter",
    "WorkerLogSink",
    "encode_log_line",
    "process_stdout_log_writer",
    "read_log_threshold",
    "read_service_name",
    "replace_process_stdout_log_writer",
]
