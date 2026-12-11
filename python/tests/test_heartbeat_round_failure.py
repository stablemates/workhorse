"""The category of a failed heartbeat round in `workhorse.worker.heartbeat.round_failure` (SM-1704).

A round fails when it raises before PostgreSQL returns a status for its leases. The classifier reads
the error and its chain and gives one bounded `workhorse.heartbeat.failure_reason` value.
"""

from __future__ import annotations

import json
import socket
import threading
from collections.abc import Callable, Sequence
from datetime import UTC, datetime
from time import monotonic, sleep
from typing import Any, cast

import asyncpg
import psycopg
import pytest
from log_capture import RecordingOutput, stdout_records
from psycopg_pool import PoolTimeout

import workhorse.worker
from workhorse import CancellationToken, ClaimedTask
from workhorse._heartbeat_round import HeartbeatRoundExpired, HeartbeatRoundExpiredCleanly
from workhorse._pool_hub import HeartbeatGroup, HeartbeatReservation
from workhorse._telemetry import heartbeat_round_failure_reason
from workhorse.worker import Worker

__all__ = ["stdout_records"]


class _ServerError(Exception):
    """A driver error that carries a SQLSTATE, as psycopg and asyncpg errors do."""

    def __init__(self, message: str, sqlstate: str) -> None:
        super().__init__(message)
        self.sqlstate = sqlstate


def _wrapped(error: BaseException, outer: BaseException) -> BaseException:
    """`outer`, raised from `error`."""
    try:
        try:
            raise error
        except BaseException as inner:
            raise outer from inner
    except BaseException as raised:
        return raised


def _raised_during(error: BaseException, outer: BaseException) -> BaseException:
    """`outer`, raised while `error` was handled, so `error` is its `__context__`."""
    try:
        try:
            raise error
        except BaseException:
            raise outer  # noqa: B904
    except BaseException as raised:
        return raised


def _cycle() -> BaseException:
    first = RuntimeError("first")
    second = RuntimeError("second")
    first.__cause__ = second
    second.__cause__ = first
    return first


@pytest.mark.parametrize(
    ("error", "reason"),
    [
        pytest.param(HeartbeatRoundExpired("deadline"), "timeout", id="round-deadline"),
        pytest.param(HeartbeatRoundExpiredCleanly("busy"), "timeout", id="clean-round-deadline"),
        pytest.param(
            _wrapped(HeartbeatRoundExpired("deadline"), RuntimeError("round")),
            "timeout",
            id="wrapped-round-deadline",
        ),
        pytest.param(_ServerError("canceling statement", "57014"), "timeout", id="57014"),
        pytest.param(_ServerError("idle in transaction", "25P03"), "timeout", id="25P03"),
        pytest.param(
            psycopg.errors.QueryCanceled("canceling statement due to statement timeout"),
            "timeout",
            id="psycopg-query-canceled-class",
        ),
        pytest.param(ConnectionResetError("reset"), "connection", id="connection-reset"),
        pytest.param(BrokenPipeError("pipe"), "connection", id="broken-pipe"),
        pytest.param(socket.gaierror("dns"), "connection", id="dns"),
        pytest.param(
            _wrapped(ConnectionRefusedError("refused"), RuntimeError("query failed")),
            "connection",
            id="wrapped-socket-error",
        ),
        pytest.param(
            _raised_during(ConnectionResetError("reset"), RuntimeError("cleanup failed")),
            "connection",
            id="context-socket-error",
        ),
        pytest.param(
            ExceptionGroup("round", [ValueError("value"), ConnectionResetError("reset")]),
            "connection",
            id="exception-group-member",
        ),
        pytest.param(
            psycopg.OperationalError("the connection is closed"),
            "connection",
            id="psycopg-closed-connection",
        ),
        pytest.param(PoolTimeout("couldn't get a connection"), "connection", id="pool-timeout"),
        pytest.param(
            asyncpg.InterfaceError("cannot call Connection.fetch(): connection is closed"),
            "connection",
            id="asyncpg-closed-connection",
        ),
        pytest.param(_ServerError("connection failure", "08006"), "connection", id="class-08"),
        pytest.param(_ServerError("admin shutdown", "57P01"), "connection", id="57P01"),
        pytest.param(_ServerError("crash shutdown", "57P02"), "connection", id="57P02"),
        pytest.param(_ServerError("cannot connect now", "57P03"), "connection", id="57P03"),
        pytest.param(_ServerError("deadlock detected", "40P01"), "database", id="other-sqlstate"),
        pytest.param(
            _wrapped(_ServerError("deadlock detected", "40P01"), RuntimeError("round")),
            "database",
            id="wrapped-sqlstate",
        ),
        pytest.param(
            asyncpg.InterfaceError("another operation is in progress"),
            "other",
            id="asyncpg-interface-misuse",
        ),
        pytest.param(RuntimeError("unexpected"), "other", id="no-sqlstate"),
        pytest.param(_cycle(), "other", id="cause-cycle"),
    ],
)
def test_a_failed_round_reports_a_bounded_reason(error: BaseException, reason: str) -> None:
    assert heartbeat_round_failure_reason(error) == reason


# ADR 0131 section 6.1: a failed round writes workhorse.worker.heartbeat_round_failed. The record
# does not depend on the metric, so each test turns the metric off.


class _Pool:
    max_size = 4


def _claimed_task(index: int) -> ClaimedTask:
    return ClaimedTask(
        id=f"00000000-0000-0000-0000-{index:012d}",
        queue="heartbeat-log",
        type="heartbeat.log",
        priority=0,
        payload=None,
        contract_version=None,
        result_max_bytes=1_048_576,
        redact_error_details=False,
        trace_context=None,
        attempt=1,
        max_attempts=1,
        retry_policy=None,
        deadline_at=None,
        execution_timeout_ms=None,
        attempt_timeout_at=None,
        fence_token=1,
        lease_expires_at=datetime.now(UTC),
    )


def _failed_rounds(monkeypatch: pytest.MonkeyPatch, error: BaseException, leases: int) -> list[int]:
    """Register ``leases`` leases on one worker, fail each round with ``error``, and return the
    number of batches of each round."""
    monkeypatch.setattr(workhorse.worker, "_record_heartbeat_round_failure", lambda _error: None)
    worker = Worker(
        _Pool(),  # type: ignore[arg-type]
        queue="heartbeat-log",
        worker_id="python-heartbeat-log",
        lease_ms=3_000,
        heartbeat_ms=100,
        _executor=object(),  # type: ignore[arg-type]
    )
    rounds: list[int] = []
    failed = threading.Event()

    def heartbeat_rows(batches: Sequence[Any], _deadline: float) -> list[Any]:
        rounds.append(len(batches))
        failed.set()
        raise error

    worker._heartbeat_rows = heartbeat_rows  # type: ignore[method-assign]
    unregister = [
        worker._register_heartbeat(
            _claimed_task(index),
            lambda _status: None,
            lambda _sent_at: True,
            lambda: monotonic() + 3,
            CancellationToken(),
            [],
        )
        for index in range(leases)
    ]
    thread = worker._heartbeat_thread
    assert thread is not None
    assert failed.wait(10)
    for remove in unregister:
        remove()
    thread.join(10)
    assert not thread.is_alive()
    return rounds


def _round_records(output: RecordingOutput) -> list[dict[str, Any]]:
    return [
        record
        for record in output.records()
        if record.get("eventName") == "workhorse.worker.heartbeat_round_failed"
    ]


@pytest.mark.parametrize(
    ("error", "reason", "error_type"),
    [
        pytest.param(
            psycopg.OperationalError("server closed the connection"),
            "connection",
            "OperationalError",
            id="connection",
        ),
        pytest.param(
            HeartbeatRoundExpiredCleanly("no heartbeat connection was free in time"),
            "timeout",
            "timeout",
            id="deadline-before-a-statement",
        ),
        pytest.param(
            HeartbeatRoundExpired("heartbeat round reached its deadline"),
            "timeout",
            "timeout",
            id="deadline",
        ),
    ],
)
def test_heartbeat_round_failed_record(
    monkeypatch: pytest.MonkeyPatch,
    stdout_records: RecordingOutput,
    error: BaseException,
    reason: str,
    error_type: str,
) -> None:
    """[heartbeat round failed record] One warn record for each failed round, with the metric
    off. A round that reached its deadline has error.type timeout."""
    rounds = _failed_rounds(monkeypatch, error, 1)

    records = _round_records(stdout_records)
    assert len(records) == len(rounds) >= 1
    for record in records:
        assert (record["severityText"], record["severityNumber"]) == ("WARN", 13)
        assert record["body"] == "Heartbeat round failed; the worker retries"
        assert record["attributes"] == {
            "error.type": error_type,
            "workhorse.heartbeat.failure_reason": reason,
            "workhorse.worker.id": "python-heartbeat-log",
        }


def test_split_batches(monkeypatch: pytest.MonkeyPatch, stdout_records: RecordingOutput) -> None:
    """[split batches] One worker with 101 leases sends two batches. A failed round gives one
    record, not one for each batch."""
    rounds = _failed_rounds(monkeypatch, psycopg.OperationalError("lost"), 101)

    assert rounds and all(batches == 2 for batches in rounds)
    assert len(_round_records(stdout_records)) == len(rounds)


class _SharedTransaction:
    """The heartbeat connection of one pool. Its transaction fails at the heartbeat statement.

    The first BEGIN waits until a second round waits in the group, so that round joins the
    transaction of the first one."""

    def __init__(self, group: HeartbeatGroup) -> None:
        self._group = group
        self.payloads: list[list[dict[str, Any]]] = []
        self.failed = threading.Event()

    def command(self, _statement: object) -> None:
        if self.payloads:
            return
        deadline = monotonic() + 5
        while monotonic() < deadline:
            with self._group._condition:
                if self._group._waiting:
                    return
            sleep(0.005)

    def rows(self, statement: object, parameters: Sequence[object] = ()) -> list[Any]:
        if statement is workhorse.worker._STATEMENTS.heartbeat_pool:
            self.payloads.append(json.loads(cast(str, parameters[0])))
            self.failed.set()
            raise psycopg.OperationalError("the shared heartbeat transaction failed")
        return []


def test_a_shared_failed_transaction_gives_one_record_to_each_worker(
    monkeypatch: pytest.MonkeyPatch, stdout_records: RecordingOutput
) -> None:
    """[heartbeat round failed record] for a shared round. Two workers on one pool share one
    heartbeat transaction, and it fails. Each worker writes one record through its own sink."""
    monkeypatch.setattr(workhorse.worker, "_record_heartbeat_round_failure", lambda _error: None)
    transaction: list[_SharedTransaction] = []
    reservation = HeartbeatReservation(lambda _timeout: (transaction[0], lambda: None))
    transaction.append(_SharedTransaction(reservation.group))
    subscription = reservation.subscribe(1_000, lambda: None)
    assert reservation.wait_ready(monotonic() + 5)
    workers = [
        Worker(
            _Pool(),  # type: ignore[arg-type]
            queue="heartbeat-log",
            worker_id=f"python-heartbeat-shared-{index}",
            lease_ms=5_000,
            heartbeat_ms=1_000,
            _executor=object(),  # type: ignore[arg-type]
        )
        for index in range(2)
    ]
    unregister: list[Callable[[], None]] = []
    try:
        for index, worker in enumerate(workers):
            worker._reservation = reservation
            unregister.append(
                worker._register_heartbeat(
                    _claimed_task(index),
                    lambda _status: None,
                    lambda _sent_at: True,
                    lambda: monotonic() + 5,
                    CancellationToken(),
                    [],
                )
            )
            # The round of the second worker starts later, so its deadline is not earlier than the
            # deadline of the first round, and it joins that transaction.
            sleep(0.1)
        assert transaction[0].failed.wait(10)
    finally:
        for remove in unregister:
            remove()
    for worker in workers:
        thread = worker._heartbeat_thread
        if thread is not None:
            thread.join(10)
            assert not thread.is_alive()
    subscription.close()

    [payload] = transaction[0].payloads
    assert sorted(batch["workerId"] for batch in payload) == [
        "python-heartbeat-shared-0",
        "python-heartbeat-shared-1",
    ]
    records = _round_records(stdout_records)
    assert sorted(record["attributes"]["workhorse.worker.id"] for record in records) == [
        "python-heartbeat-shared-0",
        "python-heartbeat-shared-1",
    ]
    for record in records:
        assert record["attributes"]["workhorse.heartbeat.failure_reason"] == "connection"
        assert record["attributes"]["error.type"] == "OperationalError"
