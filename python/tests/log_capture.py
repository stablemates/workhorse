"""Capture the worker records of the standard output route and of the provider route (ADR 0131).

A test module can set a global OpenTelemetry logger provider when pytest imports it, so the test
process can have a provider. Each fixture here selects the route itself: it replaces the provider
lookup of ``workhorse._telemetry``, and it replaces the writer of the process or ``emit_log``.
"""

from __future__ import annotations

import json
import threading
from collections.abc import Iterator
from typing import Any

import pytest

from workhorse import _stdout_log, _telemetry


class RecordingOutput:
    """A fake descriptor write that keeps each line, as ``os.write`` on a pipe."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.data = bytearray()

    def write(self, _descriptor: int, view: memoryview) -> int:
        with self._lock:
            self.data.extend(view)
        return len(view)

    def lines(self) -> list[bytes]:
        with self._lock:
            data = bytes(self.data)
        return [line + b"\n" for line in data.split(b"\n")[:-1]]

    def records(self) -> list[dict[str, Any]]:
        return [json.loads(line) for line in self.lines()]

    def events(self) -> list[str | None]:
        return [record.get("eventName") for record in self.records()]


class ProviderRecords:
    """The records that ``emit_log`` gets while the application provider route wins."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.records: list[tuple[str, str, str, dict[str, Any]]] = []

    def emit(self, severity: str, event_name: str, body: str, attributes: Any = None) -> None:
        with self._lock:
            self.records.append((severity, event_name, body, dict(attributes or {})))

    def events(self) -> list[str]:
        with self._lock:
            return [record[1] for record in self.records]


@pytest.fixture
def stdout_records(monkeypatch: pytest.MonkeyPatch) -> Iterator[RecordingOutput]:
    """No application provider: each worker record goes to a recording writer."""
    output = RecordingOutput()
    monkeypatch.setattr(_telemetry, "lookup_logger_provider", lambda: _telemetry.LOOKUP_NOT_STARTED)
    monkeypatch.setattr(_telemetry._LOOKUP, "logger", None)
    previous = _stdout_log.replace_process_stdout_log_writer(
        _stdout_log.StdoutLogWriter(write=output.write, report=lambda _message: None)
    )
    try:
        yield output
    finally:
        _stdout_log.replace_process_stdout_log_writer(previous)


@pytest.fixture
def provider_records(
    request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch
) -> ProviderRecords:
    """An application provider wins: each worker record goes to ``emit_log`` only. The recording
    writer of ``stdout_records`` shows that standard output gets nothing. This fixture sets its
    lookup after ``stdout_records`` sets its own, so the provider wins."""
    request.getfixturevalue("stdout_records")
    records = ProviderRecords()
    monkeypatch.setattr(_telemetry, "lookup_logger_provider", lambda: _telemetry.LOOKUP_DONE)
    monkeypatch.setattr(_telemetry, "emit_log", records.emit)
    return records
