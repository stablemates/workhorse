"""Overlapping durable waits with one name compare their targets before they share a result."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import UTC, datetime, timedelta
from threading import Event, Thread
from time import sleep

import pytest

from workhorse import CancellationToken, WaitConflictError
from workhorse.worker import _STATEMENTS, ClaimedTask, _AttemptOutcomeArbiter, _HandlerDurability

EVENT_SECONDS = 5


def _task() -> ClaimedTask:
    return ClaimedTask(
        id="wait-task",
        queue="waits",
        type="wait.overlap",
        priority=0,
        payload=None,
        contract_version=None,
        result_max_bytes=0,
        redact_error_details=False,
        trace_context=None,
        attempt=1,
        max_attempts=3,
        retry_policy={},
        deadline_at=None,
        execution_timeout_ms=0,
        attempt_timeout_at=None,
        fence_token=1,
        lease_expires_at=None,
    )


class HeldWait:
    """Answer schedule_wait_v2 with an elapsed wait after the test releases it."""

    def __init__(self) -> None:
        self.sent: list[Sequence[object]] = []
        self.started = Event()
        self.release = Event()

    def rows(
        self, statement: object, parameters: Sequence[object] = ()
    ) -> list[Mapping[str, object]]:
        assert statement is _STATEMENTS.schedule_wait
        self.sent.append(parameters)
        self.started.set()
        assert self.release.wait(EVENT_SECONDS)
        now = datetime.now(UTC)
        return [
            {
                "status": "elapsed",
                "mode": "relative",
                "duration_ms": parameters[4],
                "requested_wake_at": parameters[5],
                "wake_at": now,
                "attempt": 1,
                "fence_token": 1,
                "worker_id": "wait-worker",
                "created_at": now,
            }
        ]


def _durability(executor: HeldWait) -> _HandlerDurability:
    return _HandlerDurability(
        executor,  # type: ignore[arg-type]
        _task(),
        "wait-worker",
        CancellationToken(),
        _AttemptOutcomeArbiter(),
    )


def _start(call: object) -> tuple[Thread, list[BaseException]]:
    errors: list[BaseException] = []

    def run() -> None:
        try:
            call()  # type: ignore[operator]
        except BaseException as error:
            errors.append(error)

    thread = Thread(target=run)
    thread.start()
    return thread, errors


def test_an_overlapping_sleep_until_conflicts_with_a_relative_sleep() -> None:
    executor = HeldWait()
    durability = _durability(executor)
    first, first_errors = _start(lambda: durability.sleep("pause", 1_000))
    assert executor.started.wait(EVENT_SECONDS)
    try:
        with pytest.raises(WaitConflictError):
            durability.sleep_until("pause", datetime.now(UTC) + timedelta(seconds=1))
        # The first relative duration fixes the wake time, and a later one is ignored (ADR 0006).
        # So an overlapping sleep with another duration shares the result of the call in flight.
        same, same_errors = _start(lambda: durability.sleep("pause", 2_000))
        # Give the overlapping call time to join the call in flight.
        sleep(0.05)
    finally:
        executor.release.set()
    first.join(EVENT_SECONDS)
    same.join(EVENT_SECONDS)
    assert first_errors == [] and same_errors == []
    assert len(executor.sent) == 1


def test_overlapping_wake_times_in_one_millisecond_are_one_target() -> None:
    executor = HeldWait()
    durability = _durability(executor)
    wake_at = (datetime.now(UTC) + timedelta(days=1)).replace(microsecond=123_400)
    first, first_errors = _start(lambda: durability.sleep_until("until", wake_at))
    assert executor.started.wait(EVENT_SECONDS)
    try:
        with pytest.raises(WaitConflictError):
            durability.sleep_until("until", wake_at + timedelta(milliseconds=1))
        # The same instant in another time zone, and a later microsecond in the same millisecond,
        # are the same target.
        other_zone = wake_at.astimezone(datetime.now().astimezone().tzinfo) + timedelta(
            microseconds=500
        )
        same, same_errors = _start(lambda: durability.sleep_until("until", other_zone))
        sleep(0.05)
    finally:
        executor.release.set()
    first.join(EVENT_SECONDS)
    same.join(EVENT_SECONDS)
    assert first_errors == [] and same_errors == []
    assert len(executor.sent) == 1
