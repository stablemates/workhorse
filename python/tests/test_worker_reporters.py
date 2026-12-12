"""SM-1696: a reporter callback that raises never stops the worker, and its log is bounded.

SM-1726: the log is the catalogued ``workhorse.worker.reporter_failed`` record.

ADR 0131: the record goes to one destination, the application logger provider or standard output,
and never to ``logging``.
"""

from __future__ import annotations

import logging
from typing import Any

import pytest
from log_capture import ProviderRecords, RecordingOutput, provider_records, stdout_records

from workhorse._reporters import REPORTER_FAILURE_REPORT_INTERVAL_SECONDS
from workhorse.async_worker import AsyncWorker
from workhorse.worker import Worker

__all__ = ["provider_records", "stdout_records"]


class _Pool:
    """A pool the worker never draws a connection from. The executor answers every statement."""

    max_size = 5


class _OfflineExecutor:
    """An executor that fails every statement, as a short database outage does."""

    def rows(self, _statement: Any, _parameters: Any = ()) -> list[Any]:
        raise ConnectionError("registry is offline")


def _raise(_error: BaseException) -> None:
    raise RuntimeError("alert client is offline")


def _reports(output: RecordingOutput, reporter: str) -> list[dict[str, Any]]:
    return [
        record
        for record in output.records()
        if record.get("eventName") == "workhorse.worker.reporter_failed"
        and record["attributes"]["workhorse.worker.reporter"] == reporter
    ]


def _python_log_records(caplog: pytest.LogCaptureFixture) -> list[logging.LogRecord]:
    return [record for record in caplog.records if record.name.startswith("workhorse")]


def test_a_raising_registration_reporter_does_not_stop_the_worker(
    caplog: pytest.LogCaptureFixture, stdout_records: RecordingOutput
) -> None:
    caplog.set_level(logging.DEBUG)
    calls: list[BaseException] = []

    def reporter(error: BaseException) -> None:
        calls.append(error)
        _raise(error)

    worker = Worker(
        _Pool(),  # type: ignore[arg-type]
        queue="reporters",
        on_registration_error=reporter,
        worker_name="reporter-worker",
        _executor=_OfflineExecutor(),  # type: ignore[arg-type]
    )

    for _ in range(3):
        worker._refresh_registration(force=True)

    assert [type(error) for error in calls] == [ConnectionError] * 3
    assert worker._registered is False
    reports = _reports(stdout_records, "registration_error")
    assert len(reports) == 1
    # A worker record at the error level of a language is a WARN record (ADR 0131 4.3).
    assert reports[0]["severityText"] == "WARN"
    # The body names the callback with its shared value, as in each SDK.
    assert reports[0]["body"] == "Workhorse worker registration_error reporter failed"
    assert reports[0]["attributes"] == {
        "workhorse.worker.id": worker.worker_id,
        "workhorse.worker.reporter": "registration_error",
        "error.type": "RuntimeError",
    }
    # The report never carries the error message, and never goes to logging.
    assert b"alert client is offline" not in bytes(stdout_records.data)
    assert _python_log_records(caplog) == []

    # After the interval, the next report states the failures that the worker did not log.
    state = worker._reporter_failures._state
    reported_at, suppressed = state["on_registration_error"]
    state["on_registration_error"] = (
        reported_at - REPORTER_FAILURE_REPORT_INTERVAL_SECONDS,
        suppressed,
    )
    worker._refresh_registration(force=True)
    reports = _reports(stdout_records, "registration_error")
    assert len(reports) == 2
    assert reports[1]["body"] == (
        "Workhorse worker registration_error reporter failed after 2 unreported failures"
    )


def test_a_raising_notification_reporter_is_logged_once_in_each_interval(
    stdout_records: RecordingOutput,
) -> None:
    worker = Worker(_Pool(), queue="reporters", on_notification_error=_raise)  # type: ignore[arg-type]
    reporter = worker._notification_reporter()
    assert reporter is not None

    reporter(ConnectionError("listener is offline"))
    reporter(ConnectionError("listener is offline"))

    reports = _reports(stdout_records, "notification_error")
    assert len(reports) == 1
    # Each callback has its own interval.
    assert _reports(stdout_records, "registration_error") == []


def test_a_worker_without_a_notification_reporter_gives_the_listener_none() -> None:
    assert Worker(_Pool(), queue="reporters")._notification_reporter() is None  # type: ignore[arg-type]


def test_an_async_worker_isolates_its_reporters(stdout_records: RecordingOutput) -> None:
    worker = AsyncWorker(
        object(),  # type: ignore[arg-type]
        _Pool(),
        "asyncpg",
        on_notification_error=_raise,
        on_registration_error=_raise,
    )
    reporter = worker._notification_reporter
    assert reporter is not None

    reporter(ConnectionError("listener is offline"))

    assert len(_reports(stdout_records, "notification_error")) == 1
    # The core runs the registry refreshes, so it holds the registration reporter.
    assert worker._inner._on_registration_error is _raise


def test_one_route_with_a_provider(
    caplog: pytest.LogCaptureFixture,
    provider_records: ProviderRecords,
    stdout_records: RecordingOutput,
) -> None:
    """[one route] With a provider, the provider gets one record. Standard output and logging get
    nothing."""
    caplog.set_level(logging.DEBUG)
    worker = Worker(_Pool(), queue="reporters", on_notification_error=_raise)  # type: ignore[arg-type]
    reporter = worker._notification_reporter()
    assert reporter is not None

    reporter(ConnectionError("listener is offline"))

    assert provider_records.records == [
        (
            "WARN",
            "workhorse.worker.reporter_failed",
            "Workhorse worker notification_error reporter failed",
            {
                "workhorse.worker.id": worker.worker_id,
                "workhorse.worker.reporter": "notification_error",
                "error.type": "RuntimeError",
            },
        )
    ]
    assert stdout_records.lines() == []
    assert _python_log_records(caplog) == []


def test_one_route_without_a_provider(
    caplog: pytest.LogCaptureFixture, stdout_records: RecordingOutput
) -> None:
    """[one route] Without a provider, standard output gets one line, and logging gets nothing."""
    caplog.set_level(logging.DEBUG)
    worker = Worker(_Pool(), queue="reporters", on_notification_error=_raise)  # type: ignore[arg-type]
    reporter = worker._notification_reporter()
    assert reporter is not None

    reporter(ConnectionError("listener is offline"))

    assert stdout_records.events() == ["workhorse.worker.reporter_failed"]
    assert _python_log_records(caplog) == []


def test_reporter_severity_passes_the_warn_threshold(
    monkeypatch: pytest.MonkeyPatch, stdout_records: RecordingOutput
) -> None:
    """[reporter severity] With WORKHORSE_LOG_LEVEL=warn, the record reaches standard output at
    WARN."""
    monkeypatch.setenv("WORKHORSE_LOG_LEVEL", "warn")
    worker = Worker(_Pool(), queue="reporters", on_notification_error=_raise)  # type: ignore[arg-type]
    reporter = worker._notification_reporter()
    assert reporter is not None

    reporter(ConnectionError("listener is offline"))

    records = stdout_records.records()
    assert [(record["eventName"], record["severityText"]) for record in records] == [
        ("workhorse.worker.reporter_failed", "WARN")
    ]


def test_a_failure_whose_class_name_raises_does_not_reach_the_worker(
    stdout_records: RecordingOutput,
) -> None:

    class _Meta(type):
        @property
        def __name__(cls) -> str:  # type: ignore[override]
            raise OSError("class name is offline")

    class _Odd(Exception, metaclass=_Meta):
        pass

    def reporter(_error: BaseException) -> None:
        raise _Odd

    worker = Worker(_Pool(), queue="reporters", on_notification_error=reporter)  # type: ignore[arg-type]
    notification_reporter = worker._notification_reporter()
    assert notification_reporter is not None

    notification_reporter(ConnectionError("listener is offline"))

    assert [record["attributes"]["error.type"] for record in stdout_records.records()] == [
        "Exception"
    ]
