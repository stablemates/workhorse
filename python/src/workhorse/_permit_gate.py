"""Serialize permit decisions for one claim, not its operations or saves (ADR 0137)."""

import re
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager, suppress
from datetime import datetime
from threading import Condition, Event
from typing import Literal, cast

from ._checkpoint_permit import checkpoint_permit_rows
from ._compatibility import SyncRowExecutor
from ._protocol import MAX_NAME_BYTES
from ._stdout_log import WorkerLogSink
from ._telemetry import task_span_attributes
from .errors import (
    CheckpointInputConflictError,
    CheckpointLeaseLostError,
    CheckpointPermitConfigurationError,
    CheckpointPermitConflictError,
    StaleLeaseError,
)
from .types import CancellationToken, CheckpointPermit, ClaimedTask

_FIELDS = {
    "checkpoint_value",
    "attempt",
    "fence_token",
    "worker_id",
    "created_at",
    "input_fingerprint",
}
_CONFIGURATION = {"missing_budget", "no_rate", "over_burst"}
_DECISIONS = _CONFIGURATION | {"own_budget", "stale", "denied", "granted", "scheduled"}


def validate_permit(name: str, permit: CheckpointPermit) -> None:
    if not isinstance(permit, CheckpointPermit):
        raise TypeError("permit must be a CheckpointPermit")
    if not isinstance(name, str) or not isinstance(permit.budget, str):
        raise TypeError("Checkpoint and budget names must be strings")
    if not 1 <= len(name) <= 200 or "\x00" in name:
        raise ValueError("Checkpoint name must contain 1 through 200 characters without NUL")
    name.encode()
    if not 1 <= len(permit.budget.encode()) <= MAX_NAME_BYTES or "\x00" in permit.budget:
        raise ValueError("Budget name must contain 1 through 256 UTF-8 bytes without NUL")
    if isinstance(permit.cost, bool) or not isinstance(permit.cost, int):
        raise TypeError("Checkpoint permit cost must be an integer")
    if not 1 <= permit.cost <= 1_000_000:
        raise ValueError("Checkpoint permit cost must be between 1 and 1000000")


def _decision(row: Mapping[str, object], fingerprint: str | None, suspend: bool) -> str:
    status = row.get("status")
    if not isinstance(status, str) or not _FIELDS.issubset(row):
        raise RuntimeError("Incomplete checkpoint permit decision")
    if status in {"existing", "input_conflict"}:
        stored = row["input_fingerprint"]
        attempt = row["attempt"]
        fence = row["fence_token"]
        conflict = fingerprint is not None and stored is not None and stored != fingerprint
        if (
            not isinstance(attempt, int)
            or isinstance(attempt, bool)
            or attempt < 1
            or not isinstance(fence, str)
            or not re.fullmatch(r"[1-9][0-9]*", fence)
            or not isinstance(row["worker_id"], str)
            or not row["worker_id"]
            or not isinstance(row["created_at"], datetime)
            or (
                stored is not None
                and (not isinstance(stored, str) or not re.fullmatch(r"[0-9a-f]{64}", stored))
            )
            or conflict != (status == "input_conflict")
        ):
            raise RuntimeError("Invalid checkpoint permit replay")
    elif (
        status not in _DECISIONS
        or any(row[key] is not None for key in _FIELDS)
        or (status == "denied" and suspend)
        or (status == "scheduled" and not suspend)
    ):
        raise RuntimeError("Invalid checkpoint permit decision")
    return status


class PermitGate:
    def __init__(
        self,
        task: ClaimedTask,
        worker_id: str,
        executor: SyncRowExecutor | None,
        log_sink: WorkerLogSink,
        cancellation: CancellationToken,
        ended: Callable[[], bool],
        suspend: Callable[[], BaseException],
    ) -> None:
        self._task = task
        self._worker_id = worker_id
        self._executor = executor
        self._log_sink = log_sink
        self._cancellation = cancellation
        self._ended = ended
        self._suspend = suspend
        self.condition = Condition()
        self._busy = False
        self._outstanding = 0
        self._saving = 0
        self._closed = False
        self._stale = Event()
        self.scheduled = False
        self.failure: Exception | None = None
        cancellation._on_cancel(self.notify)

    def notify(self, _reason: BaseException) -> None:
        with self.condition:
            self.condition.notify_all()

    def close(self) -> None:
        """Finish pending decisions and saves, but do not join a detached user callback."""
        with self.condition:
            self._closed = True
            self.condition.notify_all()
            self.condition.wait_for(lambda: not self._busy and self._saving == 0)

    def begin_save(self) -> None:
        """A shutdown abort can still save a result until the handler returns."""
        with self.condition:
            if self._closed:
                raise StaleLeaseError(self._task.id)
            self._saving += 1

    def check(self, caller: CancellationToken) -> None:
        self._cancellation.raise_if_cancelled()
        caller.raise_if_cancelled()
        if self._closed or self._ended():
            raise StaleLeaseError(self._task.id)
        if self.failure is not None:
            raise self.failure

    def wait(self, ready: Callable[[], bool], caller: CancellationToken) -> None:
        self.check(caller)
        while not ready():
            self.condition.wait()
            self.check(caller)

    def stop(self, error: Exception) -> None:
        if isinstance(error, CheckpointLeaseLostError):
            self._stale.set()
        with self.condition:
            if self.failure is None:
                self.failure = error
            self.condition.notify_all()

    def check_fence(self, name: str) -> None:
        """A stale permit or save stops new callbacks even after an earlier transport error."""
        if self._stale.is_set():
            raise CheckpointLeaseLostError(self._task.id, name)

    def finished(self, saving: bool) -> None:
        with self.condition:
            if saving:
                self._saving -= 1
            self._outstanding -= 1
            self.condition.notify_all()

    @contextmanager
    def continuation(self) -> Iterator[None]:
        with self.condition:
            self.check(self._cancellation)
            if self._busy or self._outstanding:
                raise RuntimeError(
                    "Cannot continue during a checkpoint permit or another continuation"
                )
            self._busy = True
        try:
            yield
        finally:
            with self.condition:
                self._busy = False
                self.condition.notify_all()

    def admit(
        self,
        name: str,
        fingerprint: str | None,
        permit: CheckpointPermit,
        caller: CancellationToken,
    ) -> Mapping[str, object] | None:
        """Return a stored checkpoint or count a grant until the caller finishes its save."""
        if self._executor is None:
            raise RuntimeError("Checkpoint permits require a built-in pooled worker executor")
        with self.condition:
            self.wait(lambda: not self._busy, caller)
            self._busy = True
            suspend = self._outstanding == 0
        try:
            while True:
                self.check(caller)
                try:
                    rows = checkpoint_permit_rows(
                        self._executor,
                        self._task,
                        self._worker_id,
                        name,
                        fingerprint,
                        permit.budget,
                        permit.cost,
                        suspend,
                    )
                    if len(rows) != 1:
                        raise RuntimeError("Expected one checkpoint permit decision")
                    status = _decision(rows[0], fingerprint, suspend)
                except Exception as error:
                    self.stop(error)
                    raise
                if status != "denied":
                    break
                with self.condition:
                    self.wait(lambda: self._outstanding == 0, caller)
                    suspend = True

            if status == "scheduled":
                self.scheduled = True
                signal = self._suspend()
            if status == "stale":
                stale = CheckpointLeaseLostError(self._task.id, name)
                self.stop(stale)
            self._log(name, permit, status)
            if status == "scheduled":
                raise signal
            if status == "stale":
                raise stale
            self.check(caller)
            if status == "existing":
                return rows[0]
            if status == "input_conflict":
                raise CheckpointInputConflictError(
                    self._task.id,
                    name,
                    cast(str, rows[0]["input_fingerprint"]),
                    cast(str, fingerprint),
                )
            if status == "own_budget":
                raise CheckpointPermitConflictError(name, permit.budget, permit.cost)
            if status in _CONFIGURATION:
                raise CheckpointPermitConfigurationError(
                    name,
                    permit.budget,
                    permit.cost,
                    cast(Literal["missing_budget", "no_rate", "over_burst"], status),
                )
            if status != "granted":
                raise RuntimeError("Expected a checkpoint permit grant")
            with self.condition:
                self._outstanding += 1
            return None
        finally:
            with self.condition:
                self._busy = False
                self.condition.notify_all()

    def _log(self, name: str, permit: CheckpointPermit, status: str) -> None:
        with suppress(Exception):
            self._log_sink.emit(
                "DEBUG",
                "workhorse.task.checkpoint_permit",
                "Checkpoint permit decided",
                {
                    **task_span_attributes(self._task),
                    "workhorse.queue.name": self._task.queue,
                    "workhorse.worker.id": self._worker_id,
                    "workhorse.checkpoint.name": name,
                    "workhorse.budget.name": permit.budget,
                    "workhorse.operation.status": status,
                    "workhorse.checkpoint.permit.cost": permit.cost,
                },
            )
