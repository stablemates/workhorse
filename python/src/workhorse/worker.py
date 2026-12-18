from __future__ import annotations

import json
import math
import os
import random
import re
import socket
import traceback
from bisect import insort
from collections.abc import Callable, Iterator, Mapping, Sequence
from concurrent.futures import (
    CancelledError,
    Future,
    InvalidStateError,
    TimeoutError as FutureTimeoutError,
    wait,
)
from contextlib import nullcontext, suppress
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from itertools import islice
from queue import Empty, SimpleQueue
from threading import Event, Lock, Thread, Timer, current_thread
from time import monotonic, sleep
from typing import TYPE_CHECKING, Any, Literal, Never, TypeVar, cast
from uuid import uuid4

from psycopg_pool import PoolTimeout as _PoolTimeout

from ._checkpoint_input import checkpoint_input_fingerprint as _checkpoint_input_fingerprint
from ._compatibility import (
    SyncRowExecutor as _SyncRowExecutor,
    assert_sync_compatible as _assert_sync_compatible,
)
from ._contracts import (
    CONTRACT_DEFINITION as _CONTRACT_DEFINITION,
    apply_contract as _apply_contract,
    compile_contract_schema as _compile_contract_schema,
    jsonb_text_bytes as _jsonb_text_bytes,
    stored_schema_document as _stored_schema_document,
)
from ._drivers import (
    PooledSyncExecutor as _PooledSyncExecutor,
    PsycopgConnection as _PsycopgConnection,
    PsycopgPool as _PsycopgPool,
    Row as _Row,
    StatementCheck as _StatementCheck,
    SyncExecutor as _SyncExecutor,
    pool_connection as _psycopg_pool_connection,
)
from ._external_waits import (
    encode_wait_value as _encode_wait_value,
    validate_wait_name as _validate_wait_name,
    validate_wait_timeout as _validate_wait_timeout,
)
from ._fenced_write import fenced_write_rows as _fenced_write_rows
from ._heartbeat_round import (
    BUSY_RETRY_MINIMUM_MS as _BUSY_RETRY_MINIMUM_MS,
    MINIMUM_ROUND_REMAINING_MS as _MINIMUM_ROUND_REMAINING_MS,
    ROUND_BEGIN as _ROUND_BEGIN,
    ROUND_COMMIT as _ROUND_COMMIT,
    ROUND_ROLLBACK as _ROUND_ROLLBACK,
    ROUND_TIMEOUTS as _ROUND_TIMEOUTS,
    HeartbeatRoundExpired as _HeartbeatRoundExpired,
    HeartbeatRoundExpiredCleanly as _HeartbeatRoundExpiredCleanly,
    busy_retry_delay_ms as _busy_retry_delay_ms,
    heartbeat_round_bound_ms as _heartbeat_round_bound_ms,
)
from ._notifications import (
    NotificationSubscription as _NotificationSubscription,
    SharedTaskNotificationListener as _SharedTaskNotificationListener,
)
from ._permit_gate import PermitGate as _PermitGate, validate_permit as _validate_permit
from ._pool_hub import (
    CLEANUP_SECONDS as _CLEANUP_SECONDS,
    LISTENER_ACQUIRE_SECONDS as _LISTENER_ACQUIRE_SECONDS,
    SYNC_HUBS as _SYNC_HUBS,
    HeartbeatReservation as _HeartbeatReservation,
    ListenerSubscription as _ListenerSubscription,
    PoolConnectionLease as _PoolConnectionLease,
    PoolHub as _PoolHub,
    ReservationSubscription as _ReservationSubscription,
    connection_budget_ms as _connection_budget_ms,
    pool_label as _pool_label,
    require_pool as _require_pool,
)
from ._protocol import (
    MAX_NAME_BYTES as _MAX_NAME_BYTES,
    _check_name_size,
    check_handler_version as _check_handler_version,
    check_queue_name as _check_queue_name,
    serialize_child_request as _serialize_child_request,
)
from ._reporters import ReporterFailures as _ReporterFailures
from ._statement_watch import StatementWatch as _StatementWatch
from ._statements import (
    PROTOCOL_VERSION as _PROTOCOL_VERSION,
    SQL_STATEMENTS as _SQL_STATEMENTS,
    STATEMENTS as _STATEMENTS,
    DriverStatement as _DriverStatement,
)
from ._stdout_log import WorkerLogSink as _WorkerLogSink
from ._telemetry import (
    TaskExecutionOutcome as _TaskExecutionOutcome,
    current_context as _current_context,
    heartbeat_round_failure_reason as _heartbeat_round_failure_reason,
    record_batch as _record_batch_metrics,
    record_claim as _record_claim,
    record_completion as _record_completion,
    record_failure as _record_failure,
    record_handler_execution as _record_handler_execution,
    record_heartbeat_failure as _record_heartbeat_failure,
    record_heartbeat_late_renewals as _record_heartbeat_late_renewals,
    record_heartbeat_round_failure as _record_heartbeat_round_failure,
    record_maintenance as _record_maintenance,
    record_maintenance_drift as _record_maintenance_drift,
    record_recovery as _record_recovery,
    record_retry as _record_retry,
    record_schedule_fired as _record_schedule_fired,
    record_span_error as _record_span_error,
    start_span as _start_span,
    task_span_attributes as _task_span_attributes,
)
from ._version import WORKHORSE_VERSION as _WORKHORSE_VERSION
from .client import Queue, _published_state, _serialize_batch
from .errors import (
    CancellationRequestedError,
    CheckpointConflictError,
    CheckpointInputConflictError,
    CheckpointLeaseLostError,
    CheckpointPermitConfigurationError,
    CheckpointPermitConflictError,
    CheckpointValueSizeLimitError,
    ChildConflictError,
    ChildLeaseLostError,
    ChildLimitExceededError,
    ChildResultLimitExceededError,
    ContinuationLimitExceededError,
    DeadlineExceededError,
    ExecutionTimeoutError,
    FastTierUnsupportedError,
    HumanWaitAlreadyWaitingError,
    HumanWaitConflictError,
    HumanWaitLeaseLostError,
    HumanWaitLimitExceededError,
    ProgressLeaseLostError,
    ProgressRateLimitError,
    SignalReceiveConflictError,
    SignalWaitConflictError,
    SignalWaitLeaseLostError,
    SignalWaitLimitExceededError,
    StaleLeaseError,
    TaskActionError,
    TaskContractUnavailableError,
    TaskContractValidationError,
    TaskValueSizeLimitError,
    WaitConflictError,
    WaitLeaseLostError,
    WaitLimitExceededError,
    WorkhorseError,
    _translate_database_error,
)
from .types import (
    BatchHandlerItem,
    BatchHandlerOutcome,
    CancellationToken,
    CheckpointPermit,
    ChildOutcome,
    ChildTaskRequest,
    ClaimedTask,
    CompensationRegistration,
    CompensationRequest,
    EnqueueOptions,
    EnqueueRequest,
    EnqueueResult,
    HandlerContext,
    Json,
    PublishedTaskState,
    TaskCheckpoint,
    TaskGroupLink,
    TaskProgress,
    TaskUpdateDecision,
    TaskUpdateDelivery,
    TaskWait,
    _CheckpointFlight,
    _CheckpointRetry,
    _NoInput,
    _PreparedCheckpoint,
    _validate_task_group_add,
    _WorkerCheckpoint,
)

if TYPE_CHECKING:
    import psycopg

    _SyncConnection = psycopg.Connection[Any]
else:
    _SyncConnection = _PsycopgConnection

# Opens the heartbeat executor and returns it with the callable that closes it.
_HeartbeatExecutorFactory = Callable[[], tuple[_SyncRowExecutor, Callable[[], None]]]
# Attaches the worker to the hub of its pool for one run, and returns the hub with the callable that
# detaches it.
_HubSource = Callable[[], tuple["_PoolHub | None", Callable[[], None]]]

# A round with less time than this left fails before it sends its heartbeat. At this size every
# budget of _round_timeouts is at least 1 ms, and the budgets still fit in the time left.
_MINIMUM_ROUND_REMAINING_SECONDS = _MINIMUM_ROUND_REMAINING_MS / 1000
# heartbeat_many_v2 raises an error for more leases than this in one call. heartbeat_pool_v1 calls
# it once for each batch, so a batch holds at most this many leases.
_HEARTBEAT_STATEMENT_LEASE_LIMIT = 100


def _round_timeouts(remaining_ms: float) -> tuple[str, str]:
    """The server budgets for the rest of a round, in whole milliseconds.

    PostgreSQL measures `statement_timeout` for each statement and
    `idle_in_transaction_session_timeout` for each idle gap, and restarts both every time. While
    the round can hold a row lock, it has one idle gap before the heartbeat, the heartbeat, and one
    idle gap before COMMIT. So the heartbeat gets one quarter, each gap one quarter, and the last
    quarter is kept for COMMIT and the settings statement. No setting bounds COMMIT itself. A gap
    of one quarter holds a full round trip on a slow network.
    """
    quarter = str(max(1, int(remaining_ms // 4)))
    return quarter, quarter


class _ServerBoundedExecutor:
    """Send each statement in its own transaction, with server timeouts that fit before `deadline`.

    Closing a connection does not stop its statement: PostgreSQL notices a closed client only when
    it next writes to it. So the server must end a round that the client stopped waiting for. The
    timeouts (`_round_timeouts`) end the heartbeat, and a transaction whose client stopped before
    COMMIT, by the deadline. A COMMIT that PostgreSQL has already started can still finish later.
    Both settings end with the transaction, so the connection keeps no session state. No command
    goes out after the deadline; a rollback that cannot go out leaves the round to discard the
    connection. A round that expires before its heartbeat statement and rolls back by the deadline
    raises `_HeartbeatRoundExpiredCleanly`, so the round keeps the connection.

    `parameters_at_send` gives the parameters of the statement just before it goes out, after the
    settings statement. The parameters of `rows` then do not count.
    """

    def __init__(
        self,
        executor: _SyncRowExecutor,
        deadline: float,
        parameters_at_send: Callable[[], Sequence[object]] | None = None,
    ) -> None:
        self._executor = executor
        self._commands = cast(Any, executor)
        self._deadline = deadline
        self._parameters_at_send = parameters_at_send
        # True while a transaction of this executor can still be open on the server. A deadlock
        # resend sends the round again on the same executor.
        self._open = False

    def rows(
        self, statement: _DriverStatement, parameters: Sequence[object] = ()
    ) -> list[Mapping[str, object]]:
        self._require_time(clean=True)
        # PostgreSQL restarts the statement timer after a preparation in a cycle of its own. So
        # such a preparation comes before the budgets are set, and its time counts only against
        # the client deadline. Drivers without this method parse in the cycle that runs the
        # statement (prepare=False in psycopg).
        prepare = getattr(self._executor, "prepare", None)
        if callable(prepare):
            for prepared in (_ROUND_TIMEOUTS, statement):
                prepare(prepared)
                self._require_time(clean=True)
        # A round that cannot reach the settings statement in time sends nothing.
        if self._deadline - monotonic() < _MINIMUM_ROUND_REMAINING_SECONDS:
            raise self._expired("heartbeat round reached its deadline", clean=True)
        self._open = True
        self._commands.command(_ROUND_BEGIN)
        heartbeat_sent = False
        try:
            set_at = monotonic()
            remaining_ms = (self._deadline - set_at) * 1000
            if remaining_ms < _MINIMUM_ROUND_REMAINING_SECONDS * 1000:
                raise _HeartbeatRoundExpired("heartbeat round reached its deadline")
            self._executor.rows(_ROUND_TIMEOUTS, _round_timeouts(remaining_ms))
            # The budgets fit only if the settings statement used at most the quarter kept for
            # COMMIT.
            if (monotonic() - set_at) * 1000 > remaining_ms / 4:
                raise _HeartbeatRoundExpired("heartbeat round settings took too long")
            if self._parameters_at_send is not None:
                parameters = self._parameters_at_send()
                # The payload counts against the deadline, so the statement goes out only in time.
                self._require_time()
            heartbeat_sent = True
            rows = self._executor.rows(statement, parameters)
            self._require_time()
            self._commands.command(_ROUND_COMMIT)
            # A COMMIT that ends after the deadline does not count as a renewal.
            self._require_time()
            return rows
        except BaseException as error:
            # A deadlock resend needs a clean session. A broken connection fails here too, and
            # the round discards it.
            rolled_back = False
            with suppress(Exception):
                self._require_time()
                self._commands.command(_ROUND_ROLLBACK)
                rolled_back = monotonic() < self._deadline
            self._open = not rolled_back
            # A check of this round failed before the heartbeat statement went out, and the
            # ROLLBACK ended by the deadline. So no statement of the round runs on the server.
            if rolled_back and not heartbeat_sent and isinstance(error, _HeartbeatRoundExpired):
                raise _HeartbeatRoundExpiredCleanly(str(error)) from error
            raise

    def _require_time(self, *, clean: bool = False) -> None:
        if monotonic() >= self._deadline:
            raise self._expired("heartbeat round reached its deadline", clean=clean)

    def _expired(self, message: str, *, clean: bool) -> _HeartbeatRoundExpired:
        """The error of an expired round. It is clean only when no transaction can be open."""
        if clean and not self._open:
            return _HeartbeatRoundExpiredCleanly(message)
        return _HeartbeatRoundExpired(message)


class _HeartbeatRound:
    """One heartbeat round on the shared heartbeat connection. The first of finish and abandon
    wins.

    `batches` holds the batches of one worker for `heartbeat_pool_v1`: each is
    ``{"workerId": ..., "leases": [...]}`` with at most `_HEARTBEAT_STATEMENT_LEASE_LIMIT` leases.
    """

    def __init__(self, deadline: float, batches: Sequence[Mapping[str, object]] = ()) -> None:
        self.deadline = deadline
        self.batches = list(batches)
        self.result: Future[list[Mapping[str, object]]] = Future()
        self._lock = Lock()
        self._state: Literal["running", "finished", "abandoned"] = "running"

    def finish(self) -> bool:
        """Claim the result for the heartbeat thread. False when that thread stopped waiting."""
        with self._lock:
            if self._state == "abandoned":
                return False
            self._state = "finished"
            return True

    def abandon(self) -> bool:
        """Stop waiting for the round. False when the round already finished."""
        with self._lock:
            if self._state == "finished":
                return False
            self._state = "abandoned"
            return True


def _settle_heartbeat_round(
    heartbeat_round: _HeartbeatRound,
    rows: list[Mapping[str, object]] | None = None,
    error: BaseException | None = None,
) -> None:
    """Deliver the result of a round once. A round that its heartbeat thread abandoned gets no
    renewal."""
    if error is not None:
        heartbeat_round.finish()
        with suppress(InvalidStateError):
            heartbeat_round.result.set_exception(error)
    elif heartbeat_round.finish():
        with suppress(InvalidStateError):
            heartbeat_round.result.set_result(rows if rows is not None else [])


def _lead_heartbeat_transaction(
    leader: _HeartbeatRound, reservation: _HeartbeatReservation, minimum: float
) -> None:
    """Send one transaction for `leader` and for every round that joins it, and settle each round.

    The leader takes the shared connection, and the budgets of the transaction come from its
    deadline. Just before the heartbeat statement goes out, every waiting round whose deadline is
    not earlier joins. One `heartbeat_pool_v1` statement then carries the batches of all these
    rounds, the leader's first. Each round gets the rows of its own batches, or the error of the
    transaction: the transaction renews all leases of the rounds, or none.
    """
    connection = reservation.take(leader.deadline, minimum)
    if connection is None:
        raise _HeartbeatRoundExpiredCleanly("no heartbeat connection was free in time")
    executor, _close = connection
    rounds: list[_HeartbeatRound] = [leader]
    # The round of each batch in the statement, in statement order.
    owners: list[_HeartbeatRound] = []
    payload: list[str] = []

    def parameters_at_send() -> Sequence[object]:
        # A deadlock resend sends the same rounds again, so the rounds join only once.
        if not payload:
            rounds.extend(cast(list[_HeartbeatRound], reservation.group.join(leader)))
            batches: list[Mapping[str, object]] = []
            for heartbeat_round in rounds:
                batches.extend(heartbeat_round.batches)
                owners.extend([heartbeat_round] * len(heartbeat_round.batches))
            payload.append(json.dumps(batches, separators=(",", ":")))
        return (payload[0],)

    try:
        rows = _fenced_write_rows(
            _ServerBoundedExecutor(executor, leader.deadline, parameters_at_send),
            _STATEMENTS.heartbeat_pool,
            (),
        )
    except _HeartbeatRoundExpiredCleanly as error:
        # No statement of the transaction runs on the server, so the next round can use the
        # connection. Every round of the transaction still failed and renews nothing.
        reservation.put_back(connection)
        for heartbeat_round in rounds:
            _settle_heartbeat_round(heartbeat_round, error=error)
        return
    except BaseException as error:
        for heartbeat_round in rounds[1:]:
            _settle_heartbeat_round(heartbeat_round, error=error)
        # The reservation replaces the connection at once rather than reuse it in an unknown
        # state. Closing the driver connection first ends any open transaction on the server, so
        # the pool cannot commit it when the connection goes back.
        reservation.lose(connection)
        raise
    # Each joined deadline is not earlier than the leader's, and COMMIT ended before the
    # leader's deadline, so the renewals count for every round.
    answers: dict[_HeartbeatRound, list[Mapping[str, object]]] = {
        heartbeat_round: [] for heartbeat_round in rounds
    }
    for row in rows:
        answers[owners[int(cast(int, row["batch"])) - 1]].append(row)
    # The results go first, so a close that blocks cannot hold a heartbeat thread.
    for heartbeat_round in rounds:
        _settle_heartbeat_round(heartbeat_round, rows=answers[heartbeat_round])
    reservation.put_back(connection)


Handler = Callable[[Any, HandlerContext], Json]
BatchHandler = Callable[[Sequence[BatchHandlerItem]], Sequence[BatchHandlerOutcome]]


@dataclass
class _PendingBatchMember:
    arrival_order: int
    arrived_at: float
    item: BatchHandlerItem
    result: Future[Json]


def _batch_member_order(member: _PendingBatchMember) -> tuple[int, int]:
    """Rank one waiting member by descending task priority, then worker claim order."""
    return (-member.item.context.task.priority, member.arrival_order)


@dataclass(eq=False, slots=True)
class _HeartbeatMember:
    task: ClaimedTask
    # Settles an expiration the round reported, then delivers the outcome to the attempt.
    settle_status: Callable[[object], None]
    # Moves the attempt's lease watchdog to the moment the accepting round's request was sent.
    # False when the local lease window had already ended. The attempt then ends with lease loss.
    renew: Callable[[float], bool]
    # The end of the attempt's local lease window on the monotonic clock. A busy retry never runs
    # past it.
    lease_ends_at: Callable[[], float]
    cancellation: CancellationToken
    errors: list[BaseException]
    # True while a settlement thread handles a rejection of this lease. A later round does not
    # start a second one. The worker reads and writes it under its heartbeat lock.
    settling: bool = False


# What this client library is, reported to the registry on every registration refresh. An operator
# reads it to decide whether any worker still speaks a protocol they are about to retire.
_SDK_LANGUAGE = "python"

_REDACTED_ERROR_NAME = "RedactedTaskError"
_REDACTED_ERROR_MESSAGE = "Task handler failed; details redacted"

# The ceiling the empty-claim backoff doubles toward. An idle worker waits at most this long before
# it claims again, so a task enqueued into a quiet queue is never delayed past it.
_MAX_EMPTY_POLL_MS = 5_000
_DEFAULT_POLL_MS = 250
_NOTIFICATION_CLAIM_DELAY_SECONDS = 0.05
# Claims in a row that only release their tasks before the run loop starts a release wait. A release
# gives the task a new place behind the other ready tasks of its priority, so each claim of the run
# reaches the next task (ADR 0126).
_RELEASE_RUN_LIMIT = 10
# While PostgreSQL answers not_due, the expiry watch asks again after this wait. The wait doubles
# after each answer, up to the maximum. Each request locks the task row, so a short fixed retry
# makes the heartbeat of the attempt answer busy (SM-1701).
_EXPIRATION_RETRY_SECONDS = 0.005
_EXPIRATION_RETRY_MAX_SECONDS = 1.0


def _dispatch_refill_batch(concurrency: int) -> int:
    """Free slots that let a second claim start while one is in flight (ADR 0076).

    A quarter of the concurrency, rounded up.
    """
    return -(-concurrency // 4)


def _reported_pool_size(pool: object) -> object:
    """The maximum size that the pool reports now, from ``max_size`` or ``get_max_size()``."""
    capacity = getattr(pool, "max_size", None)
    if capacity is None:
        get_max_size = getattr(pool, "get_max_size", None)
        if callable(get_max_size):
            capacity = get_max_size()
    return capacity


_SHARED_HEARTBEATS_REMOVED = (
    "shared_heartbeats was removed in 0.11.0. Every worker now reserves a dedicated heartbeat "
    "connection. Remove the option, and give the worker a pool with a known maximum size of at "
    "least 3."
)


def _reject_unknown_options(owner: str, options: Mapping[str, object]) -> None:
    """Refuse the keywords a worker constructor collected in its ``Never``-typed variadic.

    The variadic keeps a static checker refusing every unknown keyword. At run time the removed
    ``shared_heartbeats`` and ``worker_id`` options each get an error that names the removal.
    Any other keyword gets the error that Python raises for an unexpected keyword argument.
    """
    for name in options:
        if name not in ("shared_heartbeats", "worker_id"):
            raise TypeError(f"{owner}() got an unexpected keyword argument '{name}'")
    if "worker_id" in options:
        raise TypeError(
            "The SDK generates the worker ID. Remove worker_id. "
            "Use worker_name for a display label."
        )
    if options:
        raise TypeError(_SHARED_HEARTBEATS_REMOVED)


def _dispatch_cohorts(concurrency: int, spare_connections: int | None = None) -> int:
    """Slot cohorts a worker without a cohorts option uses (ADR 0076, rule 11).

    With a known pool size, it keeps one pooled connection per cohort after the listener and the
    heartbeat connection take theirs.
    """
    cohorts = 1 if concurrency < 8 else min(8, max(2, -(-concurrency // 8)))
    return cohorts if spare_connections is None else max(1, min(cohorts, spare_connections))


# Completions and claimed tasks one batched statement carries at most. complete_many_and_claim_v2
# rejects longer arrays and a larger claim limit.
_COMPLETION_BATCH_LIMIT = 100


@dataclass(eq=False, slots=True)
class _DispatchSlots:
    """Slot accounting one run shares between its dispatch loop and its handler threads.

    Every field is read and written under the worker's state lock. A handler thread reserves slots
    for its completion's fused claim, so the loop's own claims cannot count them free.
    """

    concurrency: int
    refill_batch: int
    cohort_capacity: list[int]
    listener: _ListenerSubscription | None
    cohort_active: list[int]
    cohort_handed_over: list[int]
    cohort_reserved: list[int]
    cohort_claims: list[int]
    # Plain claims in flight that reserve slots across every cohort.
    whole_claims: int = 0
    reserved: int = 0
    # Handler threads whose completion claimed a task into their slot, with their cohort. A handed
    # over slot counts free: the tasks the fused claim returned already hold it.
    handed_over: dict[Thread, int] = field(default_factory=dict)
    # The cohort of every handler thread this run started.
    thread_cohorts: dict[Thread, int] = field(default_factory=dict)
    # Set by a claim that found nothing to run: no claim starts until its deadline, or until a
    # dispatch wake newer than that claim's start. A wake version of None marks a release wait,
    # which follows a claim that released every task it claimed. Each release notifies the queue,
    # so a wake does not end that wait: only its deadline, a stop, or a pause does.
    empty_wait: tuple[float, int | None] | None = None
    consecutive_empty_claims: int = 0
    # Whether the loop is the continuous loop. Only that loop claims again in a release run.
    continuous: bool = False
    # The release run: the claims in a row that released every task they claimed, and the ids of
    # those tasks. A claim that ran a handler, an empty claim, or a release wait ends it (ADR 0126).
    release_run_claims: int = 0
    release_run_task_ids: set[str] = field(default_factory=set)
    # Whether the last chosen wait had a live subscription. The backoff restarts after a loss.
    listened_at_last_wait: bool = False
    claimed_any: bool = False
    # A single pass ends at its first claim that made no progress.
    pass_ended: bool = False
    claim_error: BaseException | None = None
    # Set when a completion skipped its fused claim so that a plain claim can ask the other
    # queues. The next plain claim clears it, so only one completion at a time gives up its claim.
    fairness_skip_pending: bool = False
    # Closed once the loop stops starting claims, so no completion claims for it either.
    open: bool = True

    def free_slots(self, active: int) -> int:
        return self.concurrency - active + len(self.handed_over) - self.reserved

    def cohort_free(self, cohort: int) -> int:
        return (
            self.cohort_capacity[cohort]
            - self.cohort_active[cohort]
            + self.cohort_handed_over[cohort]
            - self.cohort_reserved[cohort]
        )

    def roomiest_cohort(self) -> int:
        free = [self.cohort_free(cohort) for cohort in range(len(self.cohort_capacity))]
        return free.index(max(free))


@dataclass(eq=False, slots=True)
class _CompletionClaim:
    """Slots one fused completion claim reserved, or none when its limit is zero."""

    cohort: int
    limit: int
    wake_version: int


@dataclass(eq=False, slots=True)
class _PendingCompletion:
    """One fast-tier completion waiting for the batched statement of its queue and cohort."""

    task: ClaimedTask
    encoded_result: str
    limit: int
    done: Event
    # Set on the waiting completion that sends the next statement for its batch key.
    lead: bool = False
    accepted: bool = False
    claimed: list[tuple[ClaimedTask, float]] | None = None
    # The queue left the fast tier, so this completion goes through complete_v1 instead.
    full_tier: bool = False
    error: BaseException | None = None


class _ClaimGateClosed(Exception):
    """The claim gate closed after a claim borrowed its connection, so the claim sent nothing."""


class _CheckedExecutor:
    """Run `check` before each statement of an executor that borrows no connection itself."""

    def __init__(self, executor: _SyncRowExecutor, check: _StatementCheck) -> None:
        self._executor = executor
        self._check = check

    def __getattr__(self, name: str) -> Any:
        return getattr(self._executor, name)

    def rows(
        self, statement: _DriverStatement, parameters: Sequence[object] = ()
    ) -> list[Mapping[str, object]]:
        return self._executor.rows(statement, self._check(parameters))


@dataclass(frozen=True, slots=True)
class _ClaimOutcome:
    """What one dispatch claim leased, and the error that ended it early, if any."""

    claim_id: int
    limit: int
    # The dispatch wake version when the claim started. A later wake ends its empty-poll wait.
    wake_version: int
    # None when the worker stopped or paused during the notification delay, so no claim was sent.
    claimed: tuple[tuple[ClaimedTask, float], ...] | None
    error: BaseException | None = None


_AttemptOutcome = Literal[
    "completed",
    "failed",
    "retry",
    "lease_expired",
    "released",
    "deadline_exceeded",
    "attempt_timeout",
    "cancelled",
    "suspended_for_wait",
    "suspended_for_child",
]
_STATUS_OUTCOMES: dict[str, _AttemptOutcome] = {
    "cancel_requested": "cancelled",
    "deadline_exceeded": "deadline_exceeded",
    "timeout_exceeded": "attempt_timeout",
    "stale": "lease_expired",
}


class _AttemptOutcomeArbiter:
    def __init__(self) -> None:
        self._lock = Lock()
        self._outcome: _AttemptOutcome | None = None

    @property
    def outcome(self) -> _AttemptOutcome | None:
        with self._lock:
            return self._outcome

    def continued(self) -> bool:
        with self._lock:
            cancel = self._outcome is None
            self._outcome = "completed"
            return cancel

    def submit(self, outcome: _AttemptOutcome) -> bool:
        with self._lock:
            if self._outcome is not None:
                return False
            self._outcome = outcome
            return True


class _DurableWaitSuspension(BaseException):
    pass


class _WorkerShutdownError(Exception):
    """Cancellation reason when the process runner reaches the end of its shutdown grace.

    The worker still owns the task, so the heartbeat keeps the lease alive while the handler
    unwinds. A value that the handler returns then completes the task, and an error releases it
    without an attempt (SM-1919).
    """

    def __init__(self, task_id: str) -> None:
        super().__init__(f"The worker is shutting down and stopped the handler of task {task_id}")
        self.task_id = task_id


_MAX_WAIT_DURATION_MS = 31_536_000_000

_MAX_CHILD_TASKS = 100
# PostgreSQL resolves this ``timestamptz`` input to the start time of the current transaction.
_DATABASE_NOW = "now"
_LookupResult = TypeVar("_LookupResult")

# The contract version each existing child was created under, by child name. None marks a child
# created without a contract.
# The contract version and the queue of each stored child, by name.
_ChildVersions = dict[str, tuple[str | None, str | None]]
# Contract definitions loaded for one child request, by task type, whether the version was pinned,
# and the pinned version. None marks a type without a contract.
_ChildContracts = dict[tuple[str, bool, str | None], _Row | None]


def _catalogue_statement(name: str) -> _DriverStatement:
    psycopg, asyncpg = _SQL_STATEMENTS[name]
    return _DriverStatement(psycopg=psycopg, asyncpg=asyncpg)


_TASK_CHILD = _catalogue_statement("task_child")
_TASK_CHILD_IN = _catalogue_statement("task_child_in")
_GET_TASK = _catalogue_statement("get_task")

# How long a worker claims a full-tier queue through claim_many before it reads the tier again. A
# queue can move to the fast tier only while it holds no live tasks (ADR 0077).
_TIER_PROBE_INTERVAL_SECONDS = 30.0


class _HandlerDurability:
    def __init__(
        self,
        executor: _SyncRowExecutor,
        task: ClaimedTask,
        worker_id: str,
        cancellation: CancellationToken,
        arbiter: _AttemptOutcomeArbiter,
        fast_tier: bool = False,
        payload_validators: dict[tuple[str, str], Any] | None = None,
        task_groups: Queue | None = None,
        log_sink: _WorkerLogSink | None = None,
        permit_executor: _SyncRowExecutor | None = None,
    ) -> None:
        self._executor = executor
        # The records of the durable calls are worker records (ADR 0131 section 1).
        self._log_sink = log_sink if log_sink is not None else _WorkerLogSink.from_environment()
        self._task_groups = task_groups
        self._task_group: TaskGroupLink | None = None
        self._task_group_load_error: BaseException | None = None
        self._task_group_load_attempted = False
        self._payload_validators = {} if payload_validators is None else payload_validators
        self._task = task
        self._fast_tier = fast_tier
        self._worker_id = worker_id
        self._cancellation = cancellation
        self._arbiter = arbiter
        self._lock = Lock()
        self._checkpoints: dict[str, TaskCheckpoint] = {}
        self._checkpoints_load_error: BaseException | None = None
        self._checkpoints_load_attempted = False
        self._waits: dict[str, TaskWait] | None = None
        self._waits_load_error: BaseException | None = None
        self._waits_load_attempted = False
        self._progress: TaskProgress | None = None
        self._progress_load_error: BaseException | None = None
        self._progress_load_attempted = False
        # Each running checkpoint call keeps its input fingerprint, so an overlapping call with
        # the same name compares its input before it shares the result.
        self._checkpoint_calls: dict[str, _CheckpointFlight] = {}
        self._compensation_inputs: dict[str, str] = {}
        self.permits = _PermitGate(
            task,
            worker_id,
            permit_executor,
            self._log_sink,
            cancellation,
            lambda: arbiter.outcome is not None,
            lambda: self._suspension(cancel=arbiter.submit("suspended_for_wait")),
        )
        # Each running wait call keeps its normalized target, so an overlapping call with the same
        # name compares its target before it shares the result.
        self._wait_calls: dict[str, tuple[tuple[str, object], Future[None]]] = {}
        self._signal_calls: dict[tuple[bool, str], tuple[str, Future[Json]]] = {}
        self._human_calls: dict[str, tuple[str, Future[Json]]] = {}
        self._child_calls: dict[tuple[str, str | None], tuple[str, Future[Json]]] = {}

    def _suspension(self, *, cancel: bool) -> _DurableWaitSuspension:
        # Every wait raises its own instance. Re-raising one shared instance would append each
        # raise's frames to its traceback, keeping every suspended handler's locals alive.
        suspension = _DurableWaitSuspension()
        if cancel:
            self._cancellation._cancel(suspension)
        return suspension

    def context(self) -> HandlerContext:
        if self._fast_tier:
            return self._fast_tier_context()
        return HandlerContext(
            self._task,
            self._cancellation,
            self.get_checkpoint,
            self.get_wait,
            self.get_progress,
            self.set_progress,
            _WorkerCheckpoint(self.checkpoint, self._prepare_checkpoint, self.permits.check_fence),
            self.sleep,
            self.sleep_until,
            self.wait_for_signal,
            self.wait_for_human,
            self.run_child,
            self.run_children,
            self.run_children_all,
            self.get_task_group,
            self.add_to_task_group,
            self.cooldown,
            self.run_child_in,
            self.run_children_in,
            self.run_children_all_in,
            self.receive_signal,
            self.continue_as_new,
            self.register_compensation,
            self.publish_task_state,
            self.get_task_state,
            self.receive_update,
            self.acknowledge_update,
        )

    def _fast_tier_context(self) -> HandlerContext:
        """Build a context that rejects durable execution state before any round trip.

        A fast-tier task has no checkpoints, progress, waits, or children (ADR 0077). Rejecting
        locally fails the attempt with a clear error instead of a PostgreSQL refusal.
        """
        queue = self._task.queue

        def reject(feature: str) -> Callable[..., Any]:
            def rejected(*_arguments: object) -> Any:
                raise FastTierUnsupportedError(queue, feature)

            return rejected

        return HandlerContext(
            self._task,
            self._cancellation,
            self.get_checkpoint,
            self.get_wait,
            self.get_progress,
            reject("progress"),
            _WorkerCheckpoint(self.checkpoint, self._prepare_checkpoint),
            reject("durable waits"),
            reject("durable waits"),
            reject("signal waits"),
            reject("human waits"),
            reject("child tasks"),
            reject("child tasks"),
            reject("child tasks"),
            # A callback task can run on a fast-tier queue and read its group. A fast-tier task is
            # never a member, so an add fails as it does for any task without a group.
            self.get_task_group,
            self.add_to_task_group,
            reject("cooldown"),
            reject("child tasks"),
            reject("child tasks"),
            reject("child tasks"),
            reject("signal waits"),
            reject("continuation"),
            reject("task compensation"),
            reject("task state"),
            reject("task state"),
            reject("task updates"),
            reject("task updates"),
        )

    def _write_task_action(
        self, statement: _DriverStatement, action: str, accepted: tuple[str, ...], *values: object
    ) -> _Row:
        self._cancellation.raise_if_cancelled()
        parameters = (self._task.id, self._worker_id, self._task.fence_token, *values)
        row = _require_lifecycle_row(_fenced_write_rows(self._executor, statement, parameters))
        status = row["status"]
        if status == "stale":
            raise StaleLeaseError(self._task.id)
        if status not in accepted:
            raise TaskActionError(self._task.id, action, str(status))
        return row

    def register_compensation(
        self, name: str, input: Json, cleanup: CompensationRequest
    ) -> CompensationRegistration:
        request = {"queue": cleanup.queue, "type": cleanup.type, "payload": cleanup.payload}
        if cleanup.handler_version is not None:
            request["handlerVersion"] = _check_handler_version(cleanup.handler_version)
        fingerprint = _checkpoint_input_fingerprint(input)
        row = self._write_task_action(
            _STATEMENTS.register_task_compensation,
            "register compensation",
            ("registered", "existing"),
            name,
            fingerprint,
            json.dumps(request, separators=(",", ":"), allow_nan=False),
        )
        position = row["position"]
        if type(position) is not int:
            raise RuntimeError("Missing compensation position")
        with self.permits.condition:
            self._compensation_inputs[name] = fingerprint
        return CompensationRegistration(
            cast(Literal["registered", "existing"], row["status"]), position
        )

    def publish_task_state(self, initial: Json) -> None:
        self._write_task_action(
            _STATEMENTS.publish_task_state,
            "publish task state",
            ("published",),
            json.dumps(initial, separators=(",", ":"), allow_nan=False),
        )

    def get_task_state(self) -> PublishedTaskState | None:
        self._cancellation.raise_if_cancelled()
        return _published_state(self._executor.rows(_STATEMENTS.get_task_state, (self._task.id,)))

    def receive_update(self, receive_id: str) -> TaskUpdateDelivery:
        row = self._write_task_action(
            _STATEMENTS.receive_task_update,
            "receive update",
            ("waiting", "delivered", "applied", "rejected"),
            _validate_wait_name(receive_id, "Task update receive ID"),
        )
        if row["status"] == "waiting":
            raise self._suspension(cancel=self._arbiter.submit("suspended_for_wait"))
        if row["request_id"] is None or not isinstance(row["requested_by"], str):
            raise RuntimeError("Missing task update identity")
        return TaskUpdateDelivery(
            cast(Literal["delivered", "applied", "rejected"], row["status"]),
            str(row["request_id"]),
            row["requested_by"],
            cast(Json, row["input"]),
        )

    def acknowledge_update(
        self,
        receive_id: str,
        request_id: str,
        revision: int,
        decision: TaskUpdateDecision,
        state: Json | _NoInput,
        result: Json,
    ) -> TaskUpdateDecision:
        if decision not in ("applied", "rejected") or (decision == "applied") != (
            state is not _NoInput.NO_INPUT
        ):
            raise ValueError("Supply state for applied updates only")
        self._write_task_action(
            _STATEMENTS.acknowledge_task_update,
            "acknowledge update",
            (decision,),
            receive_id,
            request_id,
            revision,
            decision,
            None
            if state is _NoInput.NO_INPUT
            else json.dumps(state, separators=(",", ":"), allow_nan=False),
            json.dumps(result, separators=(",", ":"), allow_nan=False),
        )
        return decision

    def _load_checkpoints(self) -> dict[str, TaskCheckpoint]:
        with self._lock:
            if not self._checkpoints_load_attempted:
                self._checkpoints_load_attempted = True
                try:
                    rows = self._executor.rows(_STATEMENTS.list_checkpoints, (self._task.id,))
                    self._checkpoints.update(
                        {
                            str(row["checkpoint_name"]): _checkpoint_record(self._task.id, row)
                            for row in rows
                        }
                    )
                except BaseException as error:
                    self._checkpoints_load_error = error
            if self._checkpoints_load_error is not None:
                raise self._checkpoints_load_error
            return self._checkpoints

    def _load_waits(self) -> dict[str, TaskWait]:
        with self._lock:
            if not self._waits_load_attempted:
                self._waits_load_attempted = True
                try:
                    rows = self._executor.rows(_STATEMENTS.list_waits, (self._task.id,))
                    self._waits = {
                        str(row["wait_name"]): _wait_record(self._task.id, row) for row in rows
                    }
                except BaseException as error:
                    self._waits_load_error = error
            if self._waits_load_error is not None:
                raise self._waits_load_error
            assert self._waits is not None
            return self._waits

    def get_checkpoint(self, name: str) -> TaskCheckpoint | None:
        return self._load_checkpoints().get(name)

    def get_task_group(self) -> TaskGroupLink | None:
        """Read the group of this task one time for the activation, then reuse the answer."""
        if self._task_groups is None:
            raise TypeError("This worker does not support task groups")
        with self._lock:
            if not self._task_group_load_attempted:
                self._task_group_load_attempted = True
                try:
                    self._task_group = self._task_groups.find_task_group(self._task.id)
                except BaseException as error:
                    self._task_group_load_error = error
            if self._task_group_load_error is not None:
                raise self._task_group_load_error
            return self._task_group

    def add_to_task_group(self, requests: Sequence[EnqueueRequest]) -> list[EnqueueResult]:
        """Add tasks to the group of this member task under the attempt's fenced lease.

        PostgreSQL refuses the add with P1008 when the lease is stale or the group is canceled.
        """
        if self._task_groups is None:
            raise TypeError("This worker does not support task groups")
        self._cancellation.raise_if_cancelled()
        # Every request is checked before the membership read.
        _validate_task_group_add(requests)
        _serialize_batch(requests, self._task.queue)
        link = self.get_task_group()
        if link is None or link.role != "member":
            raise TypeError(f"Task {self._task.id} is not a member of a task group")
        # A request with no queue goes to the queue of the member task that adds it.
        queued = [
            replace(request, options=replace(request.options, queue=self._task.queue))
            if isinstance(request, EnqueueRequest) and not request.options.queue
            else request
            for request in requests
        ]
        return self._task_groups._add_to_task_group(
            link.group.id,
            queued,
            (self._task.id, self._worker_id, self._task.fence_token),
            self._log_sink,
        )

    def get_wait(self, name: str) -> TaskWait | None:
        return self._load_waits().get(name)

    def get_progress(self) -> TaskProgress | None:
        with self._lock:
            if not self._progress_load_attempted:
                self._progress_load_attempted = True
                try:
                    rows = self._executor.rows(_STATEMENTS.list_progress, (self._task.id,))
                    if len(rows) > 1:
                        raise RuntimeError("PostgreSQL returned an invalid progress result")
                    self._progress = None if not rows else _progress_record(self._task.id, rows[0])
                except BaseException as error:
                    self._progress_load_error = error
            if self._progress_load_error is not None:
                raise self._progress_load_error
            return self._progress

    def continue_as_new(self, payload: Json) -> Never:
        encoded = json.dumps(payload, separators=(",", ":"), allow_nan=False)
        with self.permits.continuation():
            self._continue_as_new(encoded)

    def _continue_as_new(self, encoded: str) -> Never:
        row = _require_lifecycle_row(
            _fenced_write_rows(
                self._executor,
                _STATEMENTS.continue_as_new,
                (self._task.id, self._worker_id, self._task.fence_token, encoded),
            )
        )
        status = row["status"]
        if status == "stale":
            raise StaleLeaseError(self._task.id)
        if status == "limit_exceeded":
            raise ContinuationLimitExceededError(self._task.id)
        if status not in {"continued", "replayed"}:
            raise ValueError(f"Cannot continue task: {status}")
        raise self._suspension(cancel=self._arbiter.continued())

    def cooldown(self, budget_name: str, delay_ms: int) -> datetime | None:
        if not isinstance(budget_name, str):
            raise TypeError("Budget name must be a string")
        if "\x00" in budget_name or not 1 <= len(budget_name.encode()) <= _MAX_NAME_BYTES:
            raise ValueError("Budget name must contain 1 through 256 UTF-8 bytes without NUL")
        if isinstance(delay_ms, bool) or not isinstance(delay_ms, int):
            raise TypeError("Cooldown delay_ms must be an integer number of milliseconds")
        if not 1 <= delay_ms <= 86_400_000:
            raise ValueError("Cooldown delay_ms must be between 1 and 86400000")
        self._cancellation.raise_if_cancelled()
        row = _require_lifecycle_row(
            _fenced_write_rows(
                self._executor,
                _STATEMENTS.cooldown,
                (self._task.id, self._worker_id, self._task.fence_token, budget_name, delay_ms),
            )
        )
        status = row["status"]
        if status == "stale":
            raise StaleLeaseError(self._task.id)
        until = row["cooldown_until"]
        if status == "not_configured" and until is None:
            return None
        if status == "applied" and isinstance(until, datetime):
            return until
        raise RuntimeError("PostgreSQL returned an invalid cooldown result")

    def set_progress(self, value: Json) -> TaskProgress:
        encoded = json.dumps(value, separators=(",", ":"), allow_nan=False)
        self._cancellation.raise_if_cancelled()
        row = _require_lifecycle_row(
            _fenced_write_rows(
                self._executor,
                _STATEMENTS.update_progress,
                (self._task.id, self._worker_id, self._task.fence_token, encoded),
            )
        )
        status = row["status"]
        if status == "stale":
            raise ProgressLeaseLostError(self._task.id)
        if status == "rate_limited":
            raise ProgressRateLimitError(self._task.id, int(cast(int | str, row["retry_after_ms"])))
        if status not in {"updated", "unchanged"}:
            raise RuntimeError(f"Unexpected progress status: {status}")
        progress = _progress_record(self._task.id, row)
        with self._lock:
            self._progress_load_attempted = True
            self._progress_load_error = None
            self._progress = progress
        self._log_sink.emit(
            "DEBUG",
            "workhorse.task.progress_updated",
            "Task progress persisted",
            {
                **_task_span_attributes(self._task),
                "workhorse.queue.name": self._task.queue,
                "workhorse.progress.status": str(status),
                "workhorse.worker.id": self._worker_id,
            },
        )
        return progress

    def _check_input(self, name: str, stored: str | None, requested: str | None) -> None:
        # Inputs are compared only when both sides carry a fingerprint, so a handler that adds or
        # removes an input keeps the stored result.
        if stored is not None and requested is not None and stored != requested:
            raise CheckpointInputConflictError(self._task.id, name, stored, requested)

    def checkpoint(
        self,
        name: str,
        operation: Callable[[], Json],
        input: Json | _NoInput = _NoInput.NO_INPUT,
        permit: CheckpointPermit | None = None,
        retry: _CheckpointRetry | None = None,
    ) -> Json:
        return self._prepare_checkpoint(
            name, operation, input, permit, CancellationToken(), retry=retry
        ).run()

    def _prepare_checkpoint(
        self,
        name: str,
        operation: Callable[[], Json],
        input: Json | _NoInput,
        permit: CheckpointPermit | None,
        caller: CancellationToken,
        previous: _CheckpointFlight | None = None,
        retry: _CheckpointRetry | None = None,
    ) -> _PreparedCheckpoint:
        if permit is not None:
            _validate_permit(name, permit)
        if (permit is not None or retry is not None) and not callable(operation):
            raise TypeError("Checkpoint operation must be callable")
        if self._fast_tier:
            raise FastTierUnsupportedError(self._task.queue, "checkpoints")
        fingerprint = None if input is _NoInput.NO_INPUT else _checkpoint_input_fingerprint(input)
        gate = self.permits
        caller._on_cancel(gate.notify)
        with gate.condition:
            registered = self._compensation_inputs.get(name)
            if retry is None and registered is not None and registered != fingerprint:
                raise TaskActionError(self._task.id, "checkpoint", "input_conflict")
            if permit is not None:
                gate.check(caller)
            running = previous or self._checkpoint_calls.get(name)
            if running is not None:
                self._check_input(name, running.fingerprint, fingerprint)
                if running.retry != retry:
                    raise TaskActionError(self._task.id, "retry checkpoint", "policy_conflict")
                shared = running.result
                metered = running.metered or permit is not None

                def join() -> Json:
                    with gate.condition:
                        if metered:
                            gate.wait(shared.done, caller)
                        else:
                            gate.condition.wait_for(lambda: shared.done() or caller.cancelled)
                            caller.raise_if_cancelled()
                    return shared.result()

                return _PreparedCheckpoint(join, running)
            flight = _CheckpointFlight(fingerprint, permit is not None, retry)
            self._checkpoint_calls[name] = flight

        def finish(error: BaseException | None, value: Json = None) -> None:
            with gate.condition:
                if error is not None:
                    flight.result.set_exception(error)
                else:
                    flight.result.set_result(value)
                del self._checkpoint_calls[name]
                gate.condition.notify_all()

        def run() -> Json:
            try:
                if retry is not None:
                    if fingerprint is None or permit is not None:
                        raise ValueError(
                            "Checkpoint retries require input and do not support permits"
                        )
                    result = self._run_retry_checkpoint(name, operation, fingerprint, retry, caller)
                else:
                    result = self._run_checkpoint(name, operation, fingerprint, permit, caller)
            except BaseException as error:
                finish(error)
                raise
            finish(None, result)
            return result

        return _PreparedCheckpoint(run, flight)

    def _run_retry_checkpoint(
        self,
        name: str,
        operation: Callable[[], Json],
        fingerprint: str,
        retry: _CheckpointRetry,
        caller: CancellationToken,
    ) -> Json:
        parameters = (name, fingerprint, retry.max_starts, retry.delay_ms)
        self.permits.check(caller)
        row = self._write_task_action(
            _STATEMENTS.checkpoint_retry,
            "start checkpoint",
            ("existing", "execute"),
            *parameters,
            "start",
        )
        if row["status"] == "existing":
            return cast(Json, row["checkpoint_value"])
        self.permits.check(caller)
        self.permits.check_fence(name)
        try:
            value = operation()
        except (CancelledError, WorkhorseError):
            raise
        except Exception as error:
            if _durable_replay_conflict(error) is not None:
                raise
            self.permits.check(caller)
            failure = self._write_task_action(
                _STATEMENTS.checkpoint_retry,
                "retry checkpoint",
                ("scheduled", "exhausted"),
                *parameters,
                "fail",
            )
            if failure["status"] == "exhausted":
                raise
            raise self._suspension(cancel=self._arbiter.submit("suspended_for_wait")) from None
        caller.raise_if_cancelled()
        return self._save_checkpoint(name, value, fingerprint)

    def _run_checkpoint(
        self,
        name: str,
        operation: Callable[[], Json],
        fingerprint: str | None,
        permit: CheckpointPermit | None,
        caller: CancellationToken,
    ) -> Json:
        if permit is None:
            existing = self._load_checkpoints().get(name)
            if existing is not None:
                self._check_input(name, existing.input_fingerprint, fingerprint)
                return existing.value
        else:
            hit = self.permits.admit(name, fingerprint, permit, caller)
            if hit is not None:
                return self._remember_checkpoint(name, hit)
        saving = False
        try:
            if permit is not None:
                self.permits.check(caller)
            else:
                self._cancellation.raise_if_cancelled()
            self.permits.check_fence(name)
            value = operation()
            if permit is not None:
                self.permits.begin_save()
                saving = True
            try:
                return self._save_checkpoint(name, value, fingerprint)
            except CheckpointLeaseLostError as stale:
                if permit is not None:
                    self.permits.stop(stale)
                raise
        finally:
            if permit is not None:
                self.permits.finished(saving)

    def _remember_checkpoint(self, name: str, row: _Row) -> Json:
        saved = _checkpoint_record(self._task.id, row, name=name)
        with self._lock:
            self._checkpoints[name] = saved
        return saved.value

    def _save_checkpoint(self, name: str, value: Json, fingerprint: str | None) -> Json:
        encoded = json.dumps(value, separators=(",", ":"), allow_nan=False)
        row = _require_lifecycle_row(
            _fenced_write_rows(
                self._executor,
                _STATEMENTS.save_checkpoint,
                (
                    self._task.id,
                    self._worker_id,
                    self._task.fence_token,
                    name,
                    encoded,
                    fingerprint,
                ),
            )
        )
        status = row["status"]
        if status == "stale":
            raise CheckpointLeaseLostError(self._task.id, name)
        if status == "value_too_large":
            raise CheckpointValueSizeLimitError(
                self._task.id, name, cast(int, row["value_bytes"]), cast(int, row["max_bytes"])
            )
        if status == "input_conflict":
            self._check_input(name, cast(str | None, row["input_fingerprint"]), fingerprint)
        if status == "conflict":
            raise CheckpointConflictError(self._task.id, name)
        if status not in {"saved", "existing"}:
            raise RuntimeError(f"Unexpected checkpoint status: {status}")
        self._log_sink.emit(
            "DEBUG",
            "workhorse.task.checkpoint_saved",
            "Task checkpoint persisted",
            {
                **_task_span_attributes(self._task),
                "workhorse.queue.name": self._task.queue,
                "workhorse.checkpoint.name": name,
                "workhorse.checkpoint.status": str(status),
                "workhorse.worker.id": self._worker_id,
            },
        )
        return self._remember_checkpoint(name, row)

    def sleep(self, name: str, duration_ms: int) -> None:
        if isinstance(duration_ms, bool) or not isinstance(duration_ms, int):
            raise TypeError("Wait duration_ms must be an integer number of milliseconds")
        if not 1 <= duration_ms <= _MAX_WAIT_DURATION_MS:
            raise ValueError(f"Wait duration_ms must be between 1 and {_MAX_WAIT_DURATION_MS}")
        self._schedule_wait(name, duration_ms=duration_ms, wake_at=None)

    def sleep_until(self, name: str, wake_at: datetime) -> None:
        if (
            not isinstance(wake_at, datetime)
            or wake_at.tzinfo is None
            or wake_at.utcoffset() is None
        ):
            raise TypeError("Wait wake_at must be a timezone-aware datetime")
        if (wake_at - datetime.now(UTC)).total_seconds() * 1000 > _MAX_WAIT_DURATION_MS:
            raise ValueError("Wait wake_at must be no more than 365 days in the future")
        self._schedule_wait(name, duration_ms=None, wake_at=wake_at)

    def _schedule_wait(
        self,
        name: str,
        *,
        duration_ms: int | None,
        wake_at: datetime | None,
    ) -> None:
        target = _wait_target(wake_at)
        with self._lock:
            current = self._wait_calls.get(name)
            if current is None:
                pending: Future[None] = Future()
                self._wait_calls[name] = (target, pending)
                owns_call = True
            else:
                if current[0] != target:
                    # schedule_wait_v2 rejects a second target for one name. An overlapping call
                    # gets the same answer before PostgreSQL sees it.
                    raise WaitConflictError(self._task.id, name)
                pending = current[1]
                owns_call = False
        if not owns_call:
            return pending.result()
        try:
            self._cancellation.raise_if_cancelled()
            # The driver sends the datetime with its microseconds, for example .123999 for a
            # target of .1239996 s, which a datetime cannot hold. schedule_wait_v2 compares the
            # target truncated to milliseconds (.123), and it stores the value as sent.
            row = _require_lifecycle_row(
                _fenced_write_rows(
                    self._executor,
                    _STATEMENTS.schedule_wait,
                    (
                        self._task.id,
                        self._worker_id,
                        self._task.fence_token,
                        name,
                        duration_ms,
                        wake_at,
                    ),
                )
            )
            status = row["status"]
            if status == "stale":
                raise WaitLeaseLostError(self._task.id, name)
            if status == "conflict":
                raise WaitConflictError(self._task.id, name)
            if status == "limit_exceeded":
                raise WaitLimitExceededError(self._task.id)
            if status not in {"scheduled", "elapsed"}:
                raise RuntimeError(f"Unexpected wait status: {status}")
            self._log_sink.emit(
                "INFO",
                "workhorse.task.wait_processed",
                "Durable task wait processed",
                {
                    **_task_span_attributes(self._task),
                    "workhorse.queue.name": self._task.queue,
                    "workhorse.wait.name": name,
                    "workhorse.wait.status": str(status),
                    "workhorse.worker.id": self._worker_id,
                },
            )
            wait = _wait_record(self._task.id, row, name=name)
            with self._lock:
                if self._waits is not None:
                    self._waits[name] = wait
            if status == "scheduled":
                # PostgreSQL parked the task, so the code after the wait must not run before the
                # wake. A stale heartbeat, a stale expiry answer, or the lease watchdog can win
                # while the request is in flight. The handler then still stops here, and the
                # outcome that won stays (SM-1929).
                raise self._suspension(cancel=self._arbiter.submit("suspended_for_wait"))
            pending.set_result(None)
        except BaseException as error:
            pending.set_exception(error)
            raise
        finally:
            with self._lock:
                current = self._wait_calls.get(name)
                if current is not None and current[1] is pending:
                    del self._wait_calls[name]

    def wait_for_signal(self, name: str, timeout_ms: int | None = None) -> Json:
        return self._signal_wait(name, None, timeout_ms)

    def receive_signal(self, name: str, receive_id: str, timeout_ms: int | None = None) -> Json:
        _validate_wait_name(receive_id, "Signal receive ID")
        return self._signal_wait(name, receive_id, timeout_ms)

    def _signal_wait(self, name: str, receive_id: str | None, timeout_ms: int | None) -> Json:
        _validate_wait_name(name, "Signal")
        _validate_wait_timeout(timeout_ms, "Signal")
        key = (receive_id is not None, receive_id or name)
        with self._lock:
            current = self._signal_calls.get(key)
            if current is None:
                pending: Future[Json] = Future()
                self._signal_calls[key] = (name, pending)
                owns_call = True
            else:
                mailbox, pending = current
                if receive_id is not None and mailbox != name:
                    raise SignalReceiveConflictError(self._task.id, receive_id)
                owns_call = False
        if not owns_call:
            return pending.result()
        try:
            self._cancellation.raise_if_cancelled()
            parameters = (self._task.id, self._worker_id, self._task.fence_token, name)
            arguments: tuple[object, ...]
            if receive_id is None:
                statement = _STATEMENTS.wait_for_signal
                arguments = (*parameters, timeout_ms)
            else:
                statement = _STATEMENTS.receive_signal
                arguments = (*parameters, receive_id, timeout_ms)
            row = _require_lifecycle_row(_fenced_write_rows(self._executor, statement, arguments))
            status = row["status"]
            if status == "stale":
                raise SignalWaitLeaseLostError(self._task.id, name)
            if status == "conflict" and receive_id is not None:
                raise SignalReceiveConflictError(self._task.id, receive_id)
            if status == "already_waiting":
                raise SignalWaitConflictError(self._task.id, name)
            if status == "limit_exceeded":
                raise SignalWaitLimitExceededError(self._task.id)
            if status == "waiting":
                raise self._suspension(cancel=self._arbiter.submit("suspended_for_wait"))
            if status != "delivered":
                raise RuntimeError(f"Unexpected signal wait status: {status}")
            result = cast(Json, row["payload"])
            pending.set_result(result)
            return result
        except BaseException as error:
            pending.set_exception(error)
            raise
        finally:
            with self._lock:
                current = self._signal_calls.get(key)
                if current is not None and current[1] is pending:
                    del self._signal_calls[key]

    def wait_for_human(self, name: str, context: Json, timeout_ms: int | None = None) -> Json:
        _validate_wait_name(name, "Human wait")
        _validate_wait_timeout(timeout_ms, "Human wait")
        encoded_context = _encode_wait_value(context, "Human wait context")
        with self._lock:
            current = self._human_calls.get(name)
            if current is None:
                pending: Future[Json] = Future()
                self._human_calls[name] = (encoded_context, pending)
                owns_call = True
            else:
                pending_context, pending = current
                if pending_context != encoded_context:
                    raise HumanWaitConflictError(self._task.id, name)
                owns_call = False
        if not owns_call:
            return pending.result()
        try:
            self._cancellation.raise_if_cancelled()
            row = _require_lifecycle_row(
                _fenced_write_rows(
                    self._executor,
                    _STATEMENTS.wait_for_human,
                    (
                        self._task.id,
                        self._worker_id,
                        self._task.fence_token,
                        name,
                        encoded_context,
                        timeout_ms,
                    ),
                )
            )
            status = row["status"]
            if status == "stale":
                raise HumanWaitLeaseLostError(self._task.id, name)
            if status == "already_waiting":
                raise HumanWaitAlreadyWaitingError(self._task.id, name)
            if status == "limit_exceeded":
                raise HumanWaitLimitExceededError(self._task.id)
            if status == "conflict":
                raise HumanWaitConflictError(self._task.id, name)
            if status == "waiting":
                raise self._suspension(cancel=self._arbiter.submit("suspended_for_wait"))
            if status != "completed":
                raise RuntimeError(f"Unexpected human wait status: {status}")
            result = cast(Json, row["result"])
            pending.set_result(result)
            return result
        except BaseException as error:
            pending.set_exception(error)
            raise
        finally:
            with self._lock:
                current = self._human_calls.get(name)
                if current is not None and current[1] is pending:
                    del self._human_calls[name]

    def run_child(self, name: str, type: str, payload: Json, options: EnqueueOptions) -> Json:
        return self.run_child_in(None, name, type, payload, options)

    def run_child_in(
        self,
        join_name: str | None,
        name: str,
        type: str,
        payload: Json,
        options: EnqueueOptions,
    ) -> Json:
        if not isinstance(name, str) or not 1 <= len(name) <= 200:
            raise ValueError("Child name must contain between 1 and 200 characters")

        def build(versions: _ChildVersions | None) -> str:
            request = self._child_request(join_name, name, type, payload, options, versions, {})
            return json.dumps(request, separators=(",", ":"), allow_nan=False, sort_keys=True)

        def write(encoded: str) -> _Row:
            self._cancellation.raise_if_cancelled()
            parameters = (self._task.id, self._worker_id, self._task.fence_token, name, encoded)
            return _require_lifecycle_row(
                _fenced_write_rows(
                    self._executor,
                    _STATEMENTS.create_child if join_name is None else _STATEMENTS.create_child_in,
                    parameters if join_name is None else (*parameters, join_name),
                )
            )

        def run(encoded: str) -> Json:
            row = self._replayed_child_row(join_name, write(encoded), encoded, build, write)
            status = row["status"]
            if status == "stale":
                raise ChildLeaseLostError(self._task.id)
            if status == "conflict":
                raise ChildConflictError(
                    self._task.id, name, cast(str | None, row.get("stored_child_name"))
                )
            if status == "limit_exceeded":
                raise ChildLimitExceededError(self._task.id)
            if status == "result_too_large":
                raise self._child_result_limit_error(row)
            if status in {"created", "completed"}:
                self._log_sink.emit(
                    "INFO",
                    "workhorse.task.child_processed",
                    "Child task processed",
                    {
                        "workhorse.task.id": self._task.id,
                        "workhorse.queue.name": self._task.queue,
                        "workhorse.child.name": name,
                        "workhorse.child.status": str(status),
                        "workhorse.worker.id": self._worker_id,
                    },
                )
            if status == "created":
                raise self._suspension(cancel=self._arbiter.submit("suspended_for_child"))
            if status != "completed":
                raise RuntimeError(f"Unexpected child status: {status}")
            return cast(Json, row["result"])

        request = (
            _serialize_child_request(self._task, type, payload, options, join_name=join_name)
            if join_name is not None
            else None
        )
        return self._child_once(join_name, name, "single", request, build, run)

    def run_children(self, children: Sequence[ChildTaskRequest]) -> dict[str, ChildOutcome]:
        return self.run_children_in(None, children)

    def run_children_in(
        self, join_name: str | None, children: Sequence[ChildTaskRequest]
    ) -> dict[str, ChildOutcome]:
        return cast(dict[str, ChildOutcome], self._run_child_set(join_name, children, "settled"))

    def run_children_all(self, children: Sequence[ChildTaskRequest]) -> dict[str, Json]:
        return self.run_children_all_in(None, children)

    def run_children_all_in(
        self, join_name: str | None, children: Sequence[ChildTaskRequest]
    ) -> dict[str, Json]:
        return self._run_child_set(join_name, children, "all_success")

    def _run_child_set(
        self,
        join_name: str | None,
        children: Sequence[ChildTaskRequest],
        mode: Literal["settled", "all_success"],
    ) -> dict[str, Json]:
        if isinstance(children, (str, bytes)) or not isinstance(children, Sequence):
            raise TypeError("Children must be a sequence")
        if join_name is not None and not children:
            raise ValueError("A named join must contain at least one child")
        if len(children) > _MAX_CHILD_TASKS:
            raise ChildLimitExceededError(self._task.id)
        names: set[str] = set()
        for child in children:
            if not isinstance(child, ChildTaskRequest):
                raise TypeError("Each child must be a ChildTaskRequest")
            if not isinstance(child.name, str) or not 1 <= len(child.name) <= 200:
                raise ValueError("Child name must contain between 1 and 200 characters")
            if child.name in names:
                raise ValueError("Child names must be unique")
            names.add(child.name)
        # Every child is checked before the first contract read of the set.
        inputs = [
            (
                child.name,
                _serialize_child_request(
                    self._task, child.type, child.payload, child.options, join_name=join_name
                ),
            )
            for child in children
        ]

        def build(versions: _ChildVersions | None) -> str:
            contracts: _ChildContracts = {}
            requests: list[dict[str, Json]] = [
                {
                    "name": child.name,
                    "request": self._child_request(
                        join_name,
                        child.name,
                        child.type,
                        child.payload,
                        child.options,
                        versions,
                        contracts,
                    ),
                }
                for child in children
            ]
            return json.dumps(requests, separators=(",", ":"), allow_nan=False, sort_keys=True)

        def write(encoded: str) -> _Row:
            self._cancellation.raise_if_cancelled()
            parameters = (self._task.id, self._worker_id, self._task.fence_token, encoded, mode)
            return _require_lifecycle_row(
                _fenced_write_rows(
                    self._executor,
                    _STATEMENTS.create_children
                    if join_name is None
                    else _STATEMENTS.create_children_in,
                    parameters if join_name is None else (*parameters, join_name),
                )
            )

        def run(encoded: str) -> dict[str, Json]:
            row = self._replayed_child_row(join_name, write(encoded), encoded, build, write)
            status = row["status"]
            if status == "stale":
                raise ChildLeaseLostError(self._task.id)
            if status == "conflict":
                raise ChildConflictError(self._task.id, "child set")
            if status == "limit_exceeded":
                raise ChildLimitExceededError(self._task.id)
            if status == "result_too_large":
                raise self._child_result_limit_error(row)
            if status in {"created", "completed"}:
                self._log_sink.emit(
                    "INFO",
                    "workhorse.task.child_processed",
                    "Child set processed",
                    {
                        "workhorse.task.id": self._task.id,
                        "workhorse.queue.name": self._task.queue,
                        "workhorse.child.count": len(children),
                        "workhorse.child.status": str(status),
                        "workhorse.worker.id": self._worker_id,
                    },
                )
            if status == "created":
                raise self._suspension(cancel=self._arbiter.submit("suspended_for_child"))
            if status != "completed":
                raise RuntimeError(f"Unexpected child-set status: {status}")
            joined = cast(list[dict[str, Json]], row["children"] or [])
            field = "outcome" if mode == "settled" else "result"
            return {str(child["name"]): child[field] for child in joined}

        return self._child_once(join_name, None, mode, inputs, build, run)

    def _child_once[T: Json](
        self,
        join_name: str | None,
        name: str | None,
        mode: str,
        inputs: object,
        build: Callable[[_ChildVersions | None], str],
        run: Callable[[str], T],
    ) -> T:
        if join_name is None:
            key = ("legacy", name)
            encoded = self._initial_child_request(None, build)
            identity = f"{mode}:{encoded}"
        else:
            key = ("named", None)
            encoded = None
            identity = json.dumps(
                (join_name, name, mode, inputs),
                separators=(",", ":"),
                allow_nan=False,
                sort_keys=True,
            )
        with self._lock:
            current = self._child_calls.get(key)
            if current is None:
                pending: Future[Json] = Future()
                self._child_calls[key] = (identity, pending)
            else:
                pending_request, pending = current
                if pending_request != identity:
                    if join_name is None and name is None:
                        raise ChildLimitExceededError(self._task.id)
                    raise ChildConflictError(self._task.id, name or "child set")
        if current is not None:
            return cast(T, pending.result())
        try:
            if encoded is None:
                encoded = self._initial_child_request(join_name, build)
            result = run(encoded)
            pending.set_result(result)
            return result
        except BaseException as error:
            pending.set_exception(error)
            raise
        finally:
            with self._lock:
                del self._child_calls[key]

    def _child_result_limit_error(self, row: _Row) -> ChildResultLimitExceededError:
        return ChildResultLimitExceededError(
            self._task.id,
            int(cast(int, row["result_bytes"] or 0)),
            int(cast(int, row["result_limit_bytes"] or 0)),
        )

    def _child_request(
        self,
        join_name: str | None,
        name: str,
        type: str,
        payload: Json,
        options: EnqueueOptions,
        versions: _ChildVersions | None,
        contracts: _ChildContracts,
    ) -> dict[str, Json]:
        """Serialize one child request under the contract PostgreSQL holds for its type now.

        A child write has no stale-contract retry, so the request carries the current contract. A
        name in versions carries that contract version instead, or none when the version is None.
        A name in versions with no queue in its options keeps the queue of the stored child, so a
        child created before the queue of the parent became the default does not conflict.
        """
        stored = versions.get(name) if versions is not None else None
        pinned = stored is not None
        version = stored[0] if stored is not None else None
        if stored is not None and stored[1] is not None and not options.queue:
            options = replace(options, queue=stored[1])
        request = _serialize_child_request(self._task, type, payload, options, join_name=join_name)
        if pinned and version is None:
            return request
        key = (type, pinned, version)
        if key in contracts:
            definition = contracts[key]
        else:
            rows = self._executor.rows(_CONTRACT_DEFINITION, (type, version))
            definition = rows[0] if rows else None
            contracts[key] = definition
        if definition is not None:
            _apply_contract(definition, type, payload, request, self._payload_validators)
        return request

    def _child_lookup(self, lookup: Callable[[], _LookupResult]) -> _LookupResult:
        """Run a contract lookup, surfacing the handler's cancellation over a failed read."""
        try:
            return lookup()
        except TaskContractValidationError:
            raise
        except Exception:
            self._cancellation.raise_if_cancelled()
            raise

    def _initial_child_request(
        self, join_name: str | None, build: Callable[[_ChildVersions | None], str]
    ) -> str:
        """Build a child request, falling back to the versions existing children were created under.

        A replayed attempt may carry a payload the current contract rejects but the contract its
        child was created under accepts. The fallback keeps that child joinable.
        """
        try:
            return self._child_lookup(lambda: build(None))
        except TaskContractValidationError as error:
            versions = self._child_lookup(lambda: self._accepted_child_versions(join_name))
            if not versions:
                raise
            try:
                return self._child_lookup(lambda: build(versions))
            except TaskContractValidationError:
                raise error from None

    def _replayed_child_row(
        self,
        join_name: str | None,
        row: _Row,
        encoded: str,
        build: Callable[[_ChildVersions | None], str],
        write: Callable[[str], _Row],
    ) -> _Row:
        """Retry a conflict once with each existing child stamped with its accepted version.

        PostgreSQL compares a replayed request with the accepted one, contract stamp included, so a
        contract change since the first activation would otherwise conflict.
        """
        if row["status"] != "conflict":
            return row
        versions = self._child_lookup(lambda: self._accepted_child_versions(join_name))
        if not versions:
            return row
        try:
            accepted = self._child_lookup(lambda: build(versions))
        except TaskContractValidationError:
            return row
        if accepted == encoded:
            return row
        return write(accepted)

    def _accepted_child_versions(self, join_name: str | None) -> _ChildVersions:
        """Return the contract version and queue of each child in this join, by name."""
        task_id = self._task.id
        parameters: tuple[object, ...]
        if join_name is not None:
            statement = _TASK_CHILD_IN
            parameters = (task_id, join_name)
        else:
            statement = _TASK_CHILD
            parameters = (
                (task_id, _MAX_CHILD_TASKS + 1)
                if getattr(self._executor, "dialect", "psycopg") == "asyncpg"
                else (task_id, task_id, _MAX_CHILD_TASKS + 1)
            )
        versions: _ChildVersions = {}
        for edge in self._executor.rows(statement, parameters):
            if str(edge["parent_task_id"]).lower() != task_id.lower():
                continue
            rows = self._executor.rows(_GET_TASK, (str(edge["child_task_id"]),))
            version = rows[0]["contract_version"] if len(rows) == 1 else None
            queue = rows[0]["queue_name"] if len(rows) == 1 else None
            versions[str(edge["child_name"])] = (
                version if isinstance(version, str) else None,
                queue if isinstance(queue, str) else None,
            )
        return versions


# fail_v1 takes the delay as a PostgreSQL integer. A larger delay would fail the failure write,
# so the worker refuses it first (ADR 0111).
_MAX_RETRY_DELAY_MS = 2_147_483_647

# register_worker_v2 takes each maintenance, routine, and registry interval as a PostgreSQL
# integer. A larger value would fail each registration, so every SDK refuses it first (ADR 0112).
_MAX_INTERVAL_MS = 2_147_483_647


def _is_interval_ms(value: object, *, zero: bool = False) -> bool:
    """Whether an interval is an integer from 100 through the SQL limit, or an allowed 0."""
    if isinstance(value, bool) or not isinstance(value, int):
        return False
    return (zero and value == 0) or 100 <= value <= _MAX_INTERVAL_MS


def _checked_retry_delay_ms(value: object, prefix: str) -> int:
    """Return a retry delay override that fail_v1 accepts, or raise ValueError."""
    if (
        isinstance(value, bool)
        or not isinstance(value, int)
        or not 0 <= value <= _MAX_RETRY_DELAY_MS
    ):
        raise ValueError(
            f"{prefix} an integer number of milliseconds between 0 and "
            f"{_MAX_RETRY_DELAY_MS}, or None"
        )
    return value


class Worker:
    """A synchronous worker over a Psycopg connection pool.

    ``heartbeat_ms`` defaults to a third of ``lease_ms``, at least 100, and must be less than
    ``lease_ms``. The smallest supported value is 100. The worker accepts a shorter value, but on a
    loaded host it can renew no lease. ``AsyncWorker`` takes the same option.

    ``on_registration_error`` and ``on_notification_error`` are reporter callbacks. The worker
    calls them synchronously and does not await a returned awaitable. If one raises, the worker
    writes a ``workhorse.worker.reporter_failed`` record and continues. It writes at most one
    record for each callback in each minute.

    Without an OpenTelemetry logger provider, the worker writes its log records to standard output
    as JSON lines. ``WORKHORSE_LOG_LEVEL`` (``debug``, ``info``, ``warn``, or ``off``) sets the
    lowest severity that standard output gets. The constructor raises ``ValueError`` for another
    value.
    """

    def __init__(
        self,
        pool: _PsycopgPool,
        *,
        queue: str | None = None,
        queues: Sequence[str] | None = None,
        worker_name: str | None = None,
        concurrency: int = 1,
        cohorts: int | None = None,
        poll_ms: int | None = None,
        lease_ms: int = 30_000,
        heartbeat_ms: int | None = None,
        maintenance_interval_ms: int = 1_000,
        maintenance_routine_poll_ms: int = 60_000,
        registry_interval_ms: int = 5_000,
        retry_delay_ms: int | Callable[[int, ClaimedTask], int | None] | None = None,
        schedule_namespaces: Sequence[str] = (),
        schedule_catchup_limit: int = 100,
        on_notification_error: Callable[[BaseException], None] | None = None,
        on_registration_error: Callable[[BaseException], None] | None = None,
        _executor: _SyncRowExecutor | None = None,
        _heartbeat_executor_factory: _HeartbeatExecutorFactory | None = None,
        **_removed: Never,
    ) -> None:
        _reject_unknown_options("Worker.__init__", _removed)
        # WORKHORSE_LOG_LEVEL and OTEL_SERVICE_NAME are read here, not at import, so AsyncWorker
        # reads them too. An invalid level stops the constructor, also when the application has a
        # logger provider, so a mistake in the value is never silent (ADR 0131 section 2).
        self._log_sink = _WorkerLogSink.from_environment()
        reported = _reported_pool_size(pool)
        # The listener and the dedicated heartbeat connection each hold one pooled connection,
        # and claims and completions need at least one more (ADR 0071).
        capacity = (
            reported if isinstance(reported, int) and not isinstance(reported, bool) else None
        )
        if capacity is None or capacity < 3:
            found = "unknown" if capacity is None else str(capacity)
            raise ValueError(
                "Worker needs a pool with a known maximum size of at least 3 connections "
                f"(found {found}). Give the worker a pool with a maximum size of at least 3."
            )
        if queue is not None and queues is not None:
            raise ValueError("queue and queues cannot be configured together")
        configured_queues = queues if queues is not None else (queue or "default",)
        unique_queues = tuple(dict.fromkeys(configured_queues))
        if not unique_queues or any(
            not isinstance(name, str) or not name for name in unique_queues
        ):
            raise ValueError("queues must contain at least one non-empty queue name")
        # Registration refuses a queue name of more than 256 UTF-8 bytes (ADR 0133), so the
        # worker refuses it here, before it starts.
        for name in unique_queues:
            _check_queue_name(name)
        if (
            isinstance(concurrency, bool)
            or not isinstance(concurrency, int)
            or not 1 <= concurrency <= 100
        ):
            raise ValueError("concurrency must be an integer between 1 and 100")
        if cohorts is None:
            # The listener and the heartbeat connection each hold a pooled connection.
            cohorts = _dispatch_cohorts(concurrency, capacity - 2)
        elif (
            isinstance(cohorts, bool)
            or not isinstance(cohorts, int)
            or not 1 <= cohorts <= concurrency
        ):
            raise ValueError("cohorts must be an integer between 1 and concurrency")
        resolved_poll_ms = poll_ms if poll_ms is not None else 250
        # Every SDK accepts an explicit poll interval from 1 through 2147483647 ms (ADR 0112).
        if (
            isinstance(resolved_poll_ms, bool)
            or not isinstance(resolved_poll_ms, int)
            or not 1 <= resolved_poll_ms <= _MAX_INTERVAL_MS
        ):
            raise ValueError("poll_ms must be an integer between 1 and 2147483647")
        self._executor = _executor if _executor is not None else _PooledSyncExecutor(pool)
        self._permit_executor: _SyncRowExecutor | None = (
            self._executor if type(self._executor) is _PooledSyncExecutor else None
        )
        self._handlers: dict[str, Handler] = {}
        self._handler_versions: dict[str, str] = {}
        self.queues = unique_queues
        self.queue = unique_queues[0]
        if worker_name is not None:
            invalid_name = "worker_name must be non-empty Unicode text without U+0000"
            if not isinstance(worker_name, str) or not worker_name or "\x00" in worker_name:
                raise ValueError(invalid_name)
            try:
                worker_name.encode("utf-8")
            except UnicodeEncodeError:
                raise ValueError(invalid_name) from None
            _check_name_size("worker name", worker_name)
        self._worker_name = worker_name
        self._hostname = socket.gethostname() or "python-worker"
        self._pid = os.getpid()
        suffix = f"-{self._pid}-{uuid4()}"
        host = re.sub(r"[^A-Za-z0-9_.-]", "-", self._hostname)
        self._worker_id = host[: 200 - len(suffix)] + suffix
        self.concurrency = concurrency
        # Slot cohorts for fast-tier dispatch (ADR 0076). One cohort keeps every slot in one group.
        self.cohorts = cohorts
        self.poll_ms = resolved_poll_ms
        self._notification_poll_ms = poll_ms if poll_ms is not None else 5_000
        self._pool = pool
        self._notification_wake = Event()
        self._notification_listening = Event()
        self._listener_startup_grace_seconds = 5.0
        self._polling_monitor_active = False
        self._polling_monitor_generation = 0
        self._polling_monitor_ever_listened = False
        self._polling_monitor_warned = False
        self._polling_monitor_deadline = 0.0
        self._polling_monitor_timer: Timer | None = None
        self._on_notification_error = on_notification_error
        self._on_registration_error = on_registration_error
        self._reporter_failures = _ReporterFailures(self.worker_id, self._log_sink)
        if not 100 <= lease_ms <= 86_400_000:
            raise ValueError("lease_ms must be between 100 and 86400000")
        self.lease_ms = lease_ms
        self.heartbeat_ms = heartbeat_ms if heartbeat_ms is not None else max(100, lease_ms // 3)
        # The deadline of one round on the dedicated connection (heartbeat_round_bound_ms). Rounds
        # start on a fixed schedule, so after one timed-out round the next round still ends before
        # the lease when 2 * heartbeat_ms + _heartbeat_round_ms < lease_ms, as with the defaults.
        self._heartbeat_round_ms = _heartbeat_round_bound_ms(self.heartbeat_ms)
        if not 0 < self.heartbeat_ms < self.lease_ms:
            raise ValueError("heartbeat_ms must be positive and less than lease_ms")
        if not _is_interval_ms(maintenance_interval_ms):
            raise ValueError(
                "maintenance_interval_ms must be an integer between 100 and 2147483647"
            )
        if not _is_interval_ms(maintenance_routine_poll_ms):
            raise ValueError(
                "maintenance_routine_poll_ms must be an integer between 100 and 2147483647"
            )
        if not _is_interval_ms(registry_interval_ms, zero=True):
            raise ValueError(
                "registry_interval_ms must be 0 or an integer between 100 and 2147483647"
            )
        if (
            isinstance(schedule_catchup_limit, bool)
            or not isinstance(schedule_catchup_limit, int)
            or not 1 <= schedule_catchup_limit <= 10_000
        ):
            raise ValueError("schedule_catchup_limit must be an integer between 1 and 10000")
        unique_namespaces = tuple(dict.fromkeys(schedule_namespaces))
        if any(not isinstance(namespace, str) or not namespace for namespace in unique_namespaces):
            raise ValueError("schedule_namespaces must contain non-empty namespace names")
        self.maintenance_interval_ms = maintenance_interval_ms
        # The tick bounds dispatch latency, so it runs every second. ADR 0011 puts the slow
        # retention routines on their own cadence, because PostgreSQL decides which phase is due.
        self.maintenance_routine_poll_ms = maintenance_routine_poll_ms
        self._last_routine_offer_at = float("-inf")
        if retry_delay_ms is not None and not callable(retry_delay_ms):
            _checked_retry_delay_ms(retry_delay_ms, "retry_delay_ms must be")
        self.retry_delay_ms = retry_delay_ms
        self.registry_interval_ms = registry_interval_ms
        self.schedule_namespaces = unique_namespaces
        self.schedule_catchup_limit = schedule_catchup_limit
        self._last_maintenance_at = float("-inf")
        self._last_registry_refresh_at = float("-inf")
        self._instance_id = ""
        self._registered = False
        # The active slots, the draining state, and the pause state that the last
        # `workhorse.worker.registered` record wrote. None until the first registration of a run.
        self._logged_registration: tuple[int, bool, bool] | None = None
        self._next_queue_index = 0
        # The monotonic time when a claim last asked each queue for tasks, plain or fused. A worker
        # with more than one queue reads it so a fused claim cannot keep the other queues from a
        # claim (ADR 0076, rule 17).
        self._queue_asked_at: dict[str, float] = {}
        # Queues that rejected a fast claim, with the monotonic time to probe them again.
        self._full_tier_until: dict[str, float] = {}
        # Tasks claimed from a queue that answered as fast-tier. Their handlers get the fast-tier
        # context, and their completions take the batched path.
        self._fast_task_ids: set[str] = set()
        # Queues whose last claim answered on the fast tier. A cohort claim asks them for one
        # cohort's share only once every queue is known here.
        self._fast_tier_queues: set[str] = set()
        # The slot accounting of the active run, shared with its handler threads.
        self._dispatch_slots: _DispatchSlots | None = None
        # Fast-tier completions waiting per queue and cohort. A key is present while one of its
        # statements is in flight, and its list holds the completions that arrived meanwhile.
        self._completion_lock = Lock()
        self._pending_completions: dict[tuple[str, int], list[_PendingCompletion]] = {}
        self._state_lock = Lock()
        self._contract_validators: dict[tuple[str, str], Any] = {}
        # Child payload validators are keyed like result validators, so they need their own cache.
        self._child_payload_validators: dict[tuple[str, str], Any] = {}
        # Member adds and group reads run through a queue on the worker's executor, so an add
        # applies task contracts and retries a contract mismatch as an enqueue does.
        self._task_groups = Queue._from_executor(self._executor)
        self._execution_lock = Lock()
        self._wake = Event()
        self._dispatch_wake_version = 0
        self._active_threads: set[Thread] = set()
        # Each admitted handler thread that has not entered _run_claimed_task, with the thread that
        # admitted it and its task ID. The first to remove an entry decides whether the handler
        # thread runs its task or the dispatcher releases it.
        self._unentered_threads: dict[Thread, tuple[Thread, str]] = {}
        self._dispatch_sequence = 0
        self._dispatch_order: dict[str, int] = {}
        self._run_errors: list[BaseException] = []
        # The process runner observes the first fatal error of a run before the drain starts.
        self._fatal_error_observer: Callable[[BaseException], None] | None = None
        self._fatal_error_reported = False
        self._locally_paused = False
        self._remotely_paused = False
        self._stopping = False
        self._stop_version = 0
        # The cancellation token and the arbiter of each handler that runs now. The shutdown abort
        # of the process runner reaches each of them. An attempt that starts after the abort gets
        # it at once.
        self._active_attempts: dict[
            tuple[str, int], tuple[CancellationToken, _AttemptOutcomeArbiter]
        ] = {}
        self._shutdown_aborted = False
        # Whether the shutdown abort came before each running handler returned, keyed by the id of
        # its cancellation token. A batch member records it when the batch callback returns.
        self._shutdown_at_return: dict[int, bool] = {}
        # The end of the stop budget, fixed by the first stop of a run (ADR 0071, rule 8).
        self._stop_deadline: float | None = None
        self._heartbeat_lock = Lock()
        self._heartbeat_members: dict[str, _HeartbeatMember] = {}
        self._heartbeat_thread: Thread | None = None
        self._heartbeat_wake = Event()
        # Heartbeat rounds run on the heartbeat connection that every worker on the pool shares,
        # so a slow handler statement cannot hold a lease renewal back.
        # A private source of heartbeat connections. Tests set it; the worker then reserves its
        # connections from it and shares them with no other worker.
        self._heartbeat_executor_factory = _heartbeat_executor_factory
        self._private_reservation: tuple[_HeartbeatExecutorFactory, _HeartbeatReservation] | None
        self._private_reservation = None
        # The heartbeat reservation of the active run. A worker claims no task while it is not
        # ready (ADR 0071, rule 6).
        self._reservation: _HeartbeatReservation | None = None
        # Counts the starts and the ends of runs. A claim keeps the generation of the run that
        # started it, so it sends nothing once that run released its reservation.
        self._run_generation = 0
        # The end of the cleanup window after the drain. AsyncWorker spends it on the listener.
        self._cleanup_deadline: float | None = None
        # The registration statement in flight. A refresh waits for it until its deadline, and a
        # refresh that finds it still running skips, so stalled statements never pile up.
        self._registration_call: Future[list[_Row]] | None = None
        # The startup budget and the stop budget: max(heartbeat_ms, 5 s) (ADR 0071, rules 3 and 8).
        self._connection_budget_seconds = _connection_budget_ms(self.heartbeat_ms) / 1000
        # Warns once when a maintenance pass or a claim waits longer than the stop budget.
        self._statement_watch = _StatementWatch(
            self._connection_budget_seconds, self._warn_slow_statement
        )
        self._hub_source: _HubSource = self._attach_sync_hub
        # False when the caller listens for notifications itself, as AsyncWorker does.
        self._listens = True
        # Called once the run reserved its heartbeat connection and checked compatibility. An
        # AsyncWorker run subscribes to the shared listener here.
        self._on_connections_ready: Callable[[], None] | None = None

    def _register_heartbeat(
        self,
        task: ClaimedTask,
        settle_status: Callable[[object], None],
        renew: Callable[[float], bool],
        lease_ends_at: Callable[[], float],
        cancellation: CancellationToken,
        errors: list[BaseException],
    ) -> Callable[[], None]:
        member = _HeartbeatMember(task, settle_status, renew, lease_ends_at, cancellation, errors)
        with self._heartbeat_lock:
            self._heartbeat_members[task.id] = member
            if self._heartbeat_thread is None or not self._heartbeat_thread.is_alive():
                self._heartbeat_wake.clear()
                self._heartbeat_thread = Thread(
                    target=self._run_heartbeats,
                    name=f"workhorse-heartbeats-{self.worker_id}",
                    daemon=True,
                )
                self._heartbeat_thread.start()

        def unregister() -> None:
            with self._heartbeat_lock:
                if self._heartbeat_members.get(task.id) is member:
                    del self._heartbeat_members[task.id]
                if not self._heartbeat_members:
                    self._heartbeat_wake.set()

        return unregister

    def _heartbeat_registered(self, member: _HeartbeatMember) -> bool:
        """True while `member` is the registered lease of its task."""
        with self._heartbeat_lock:
            return self._heartbeat_members.get(member.task.id) is member

    def _take_busy_retry(self, busy: list[_HeartbeatMember], now: float) -> list[_HeartbeatMember]:
        """The busy leases that a retry can still renew.

        Each is still the registered lease of its task, so a completed, replaced, or accepted lease
        is gone, and its local lease window has not ended.
        """
        return [
            member
            for member in busy
            if self._heartbeat_registered(member) and member.lease_ends_at() > now
        ]

    def _run_heartbeats(self) -> None:
        # A round falls due one heartbeat_ms after the previous regular round started, not after it
        # ended. A round that ends after its next slot starts one overdue round at once, and the
        # interval after it counts from that start, so missed slots are never replayed. A wake that
        # finds members starts no early round. Between two slots, a busy retry renews only the
        # leases that the latest round reported busy. This one thread runs both kinds of round, so
        # never more than one round is in flight. A retry does not move the regular slot.
        next_at = monotonic() + self.heartbeat_ms / 1000
        # The busy leases of the latest round and the time when their retry falls due. A round of
        # either kind replaces both.
        busy: list[_HeartbeatMember] = []
        retry_at = 0.0
        while True:
            retry_due = bool(busy) and retry_at < next_at
            wait = (retry_at if retry_due else next_at) - monotonic()
            if wait > 0 and self._heartbeat_wake.wait(wait):
                self._heartbeat_wake.clear()
            with self._heartbeat_lock:
                members = list(self._heartbeat_members.values())
                if not members:
                    self._heartbeat_thread = None
                    return
            now = monotonic()
            retry = now < next_at
            if not retry:
                # The regular round takes every lease, the busy ones too.
                busy = []
            elif not retry_due or now < retry_at:
                continue
            else:
                members = self._take_busy_retry(busy, now)
                busy = []
                if not members:
                    # Nothing is left to retry early. The regular slot renews the rest.
                    continue
            leases = [
                {
                    "taskId": task.id,
                    "fenceToken": str(task.fence_token),
                    "leaseMs": self.lease_ms,
                }
                for task in (member.task for member in members)
            ]
            sent_at = monotonic()
            deadline = sent_at + self._heartbeat_round_ms / 1000
            if retry:
                # A busy retry ends by the next regular slot and by the end of the earliest local
                # lease window in it, so it never renews a lease that the worker already gave up.
                deadline = min(deadline, next_at, *(member.lease_ends_at() for member in members))
                if (deadline - sent_at) * 1000 < _BUSY_RETRY_MINIMUM_MS:
                    # A bounded retry with this little time would fail before its heartbeat. The
                    # regular slot renews every lease, the busy ones too.
                    continue
            else:
                next_at = sent_at + self.heartbeat_ms / 1000
            try:
                # One batch holds at most _HEARTBEAT_STATEMENT_LEASE_LIMIT leases. A fused
                # completion claim registers its tasks before the completing attempts unregister,
                # so a round can hold more leases than the concurrency limit. If a batch fails,
                # the round fails, and no batch renews anything locally.
                rows = self._heartbeat_rows(
                    [
                        leases[start : start + _HEARTBEAT_STATEMENT_LEASE_LIMIT]
                        for start in range(0, len(leases), _HEARTBEAT_STATEMENT_LEASE_LIMIT)
                    ],
                    deadline,
                )
            except Exception as error:
                # A failed round proves nothing about ownership, so every task keeps running and
                # the next regular round retries. Each attempt's lease watchdog ends it once its
                # last accepted renewal is a full lease old. The record does not depend on the
                # metric. The round renewed no lease of this worker, so it writes one record, also
                # when it held more than one batch.
                self._log_heartbeat_round_failed(error)
                _record_heartbeat_round_failure(error)
                continue
            try:
                statuses = {str(row["task_id"]): row["status"] for row in rows}
                round_busy: list[_HeartbeatMember] = []
                # An accepted renewal is late when the window before it had less than one interval
                # left when the answer arrived. Both readings use the monotonic clock.
                answered_at = monotonic()
                late = 0
                margin_ms = math.inf
                for member in members:
                    task = member.task
                    # A result counts only for the lease object that the round sent. A lease that
                    # left or was replaced while the round ran gets nothing from it.
                    if not self._heartbeat_registered(member):
                        continue
                    status = statuses.get(task.id, "stale")
                    if status == "accepted":
                        remaining_ms = (member.lease_ends_at() - answered_at) * 1000
                        if remaining_ms < self.heartbeat_ms:
                            late += 1
                            margin_ms = min(margin_ms, remaining_ms)
                        if not member.renew(sent_at):
                            # The answer came after the local lease window ended. The attempt
                            # already ended with lease loss, so the answer renews nothing.
                            continue
                        self._log_sink.emit(
                            "DEBUG",
                            "workhorse.task.heartbeat_accepted",
                            "Task heartbeat accepted",
                            {
                                **_task_span_attributes(task),
                                "workhorse.queue.name": task.queue,
                                "workhorse.worker.id": self.worker_id,
                            },
                        )
                    else:
                        _record_heartbeat_failure(str(status))
                        self._log_sink.emit(
                            "INFO",
                            "workhorse.task.heartbeat_rejected",
                            "Task heartbeat rejected",
                            {
                                **_task_span_attributes(task),
                                "workhorse.queue.name": task.queue,
                                "workhorse.heartbeat.status": str(status),
                                "workhorse.worker.id": self.worker_id,
                            },
                        )
                    if status == "busy":
                        # Another transaction held the row. The round renewed nothing and gave no
                        # ownership verdict, so the lease watchdog keeps its window.
                        round_busy.append(member)
                        continue
                    if status == "accepted":
                        # The renewal above is the whole effect of an accepted lease.
                        continue
                    self._settle_rejection(member, status)
                if round_busy:
                    busy = round_busy
                    retry_at = monotonic() + _busy_retry_delay_ms(self.heartbeat_ms) / 1000
                if late:
                    # One warning for the round. The margin is in whole milliseconds and at least 0.
                    _record_heartbeat_late_renewals(late)
                    self._log_sink.emit(
                        "WARN",
                        "workhorse.worker.heartbeat_late",
                        "Worker renewed leases with less than one heartbeat interval left",
                        {
                            "workhorse.worker.id": self.worker_id,
                            "workhorse.task.count": late,
                            "workhorse.heartbeat.margin_ms": max(0, math.floor(margin_ms)),
                            "workhorse.heartbeat.interval_ms": self.heartbeat_ms,
                        },
                    )
            except BaseException as error:
                for member in members:
                    if not self._heartbeat_registered(member):
                        continue
                    member.errors.append(error)
                    member.cancellation._cancel(error)

    def _log_heartbeat_round_failed(self, error: BaseException) -> None:
        """Write the record of a failed heartbeat round (ADR 0131 section 6.1).

        A round that reached its deadline has no error of PostgreSQL, so ``error.type`` is
        ``timeout``, the text of its failure reason.
        """
        try:
            reason = _heartbeat_round_failure_reason(error)
            error_type = (
                "timeout"
                if isinstance(error, _HeartbeatRoundExpired)
                else str(type(error).__name__)
            )
        except Exception:
            return
        self._log_sink.emit(
            "WARN",
            "workhorse.worker.heartbeat_round_failed",
            "Heartbeat round failed; the worker retries",
            {
                "workhorse.worker.id": self.worker_id,
                "workhorse.heartbeat.failure_reason": reason,
                "error.type": error_type,
            },
        )

    def _settle_rejection(self, member: _HeartbeatMember, status: object) -> None:
        """Settle a rejected lease on its own thread.

        A settlement takes the settlement lock of the attempt and can send an expiry request on
        the ordinary pool. The heartbeat thread never waits for either, so a slow settlement of one
        attempt does not delay the renewal of the other leases.
        """
        with self._heartbeat_lock:
            if member.settling:
                return
            member.settling = True

        def settle() -> None:
            try:
                member.settle_status(status)
            except BaseException as error:
                member.errors.append(error)
                member.cancellation._cancel(error)
            finally:
                with self._heartbeat_lock:
                    member.settling = False

        Thread(
            target=settle,
            name=f"workhorse-heartbeat-settlement-{member.task.id}",
            daemon=True,
        ).start()

    def _heartbeat_rows(
        self, batches: Sequence[Sequence[Mapping[str, object]]], deadline: float
    ) -> list[Mapping[str, object]]:
        """Renew the leases of `batches`, and return one row for each lease that has an answer."""
        reservation = self._reservation
        if reservation is None:
            raise _HeartbeatRoundExpired("the worker holds no heartbeat reservation")
        # One deadline bounds the whole round on the shared connection: the wait for it and the
        # transaction. The round runs on its own thread, so this thread stops waiting at the
        # deadline even when the driver does not.
        heartbeat_round = _HeartbeatRound(
            deadline,
            [{"workerId": self.worker_id, "leases": list(batch)} for batch in batches],
        )
        Thread(
            target=self._run_heartbeat_round,
            args=(heartbeat_round, reservation),
            name="workhorse-heartbeat-round",
            daemon=True,
        ).start()
        try:
            return heartbeat_round.result.result(timeout=max(0.0, deadline - monotonic()))
        except FutureTimeoutError:
            if heartbeat_round.abandon():
                raise _HeartbeatRoundExpired("heartbeat round reached its deadline") from None
            # The round finished as the deadline passed, so its result is about to arrive.
            return heartbeat_round.result.result()

    def _run_heartbeat_round(
        self, heartbeat_round: _HeartbeatRound, reservation: _HeartbeatReservation
    ) -> None:
        try:
            # A round needs at least a quarter of its time to send its statements. With less, it
            # skips cleanly rather than expire during a statement and discard the connection
            # that every worker on the pool shares.
            minimum = max(0.0, heartbeat_round.deadline - monotonic()) / 4
            # The rounds of all workers on the pool share the transactions on the connection. A
            # joined round gets its result from the leader of its transaction.
            group = reservation.group
            turn = group.wait(heartbeat_round)
            if turn == "joined":
                return
            if turn == "expired":
                raise _HeartbeatRoundExpiredCleanly(
                    "the heartbeat connection was busy until the deadline"
                )
            try:
                _lead_heartbeat_transaction(heartbeat_round, reservation, minimum)
            finally:
                group.finish(heartbeat_round)
        except BaseException as error:
            _settle_heartbeat_round(heartbeat_round, error=error)

    def _expire_owned_task(self, task: ClaimedTask, parent_context: object) -> object:
        expiration = _require_lifecycle_row(
            _fenced_write_rows(
                self._executor,
                _STATEMENTS.expire_owned,
                (task.id, self.worker_id, task.fence_token),
            )
        )
        status = expiration["status"]
        if status == "not_due":
            return status
        retry_state = expiration["retry_state"]
        if retry_state is not None:
            with _start_span(
                "workhorse.retry",
                _task_span_attributes(task),
                parent_context=parent_context,
            ) as retry_span:
                retry_span.set_attribute("workhorse.retry.outcome", str(retry_state))
                _record_retry(task)
        self._log_sink.emit(
            "INFO",
            "workhorse.task.ownership_expired",
            "Owned task lease expired",
            {
                **_task_span_attributes(task),
                "workhorse.queue.name": task.queue,
                "workhorse.expiration.status": str(status),
                "workhorse.worker.id": self.worker_id,
            },
        )
        return status

    def handle(self, type: str, handler: Handler) -> Worker:
        return self._handle(type, handler, None)

    def handle_versioned(self, type: str, version: str, handler: Handler) -> Worker:
        """Run unpinned tasks of this type and tasks pinned to this exact version."""
        return self._handle(type, handler, _check_handler_version(version))

    def _register_handler(self, type: str, handler: Handler, version: str | None) -> None:
        with self._state_lock:
            if type in self._handlers and self._handler_versions.get(type) != version:
                raise ValueError(f"cannot change the handler version for {type!r}")
            if version is not None and type not in self._handler_versions:
                if len(self._handler_versions) >= 100:
                    raise ValueError("a worker can register at most 100 versioned task types")
                self._handler_versions[type] = version
            self._handlers[type] = handler

    def _handle(self, type: str, handler: Handler, version: str | None) -> Worker:
        self._register_handler(type, handler, version)
        self._log_sink.emit(
            "DEBUG",
            "workhorse.handler.registered",
            "Task handler registered",
            {"workhorse.task.type": type, "workhorse.worker.id": self.worker_id},
        )
        return self

    def _validate_result_contract(self, task: ClaimedTask, result: Json) -> None:
        version = task.contract_version
        if version is None:
            return
        key = (task.type, version)
        with self._state_lock:
            validator = self._contract_validators.get(key)
        if validator is None:
            rows = self._executor.rows(_CONTRACT_DEFINITION, (task.type, version))
            if len(rows) != 1:
                raise TaskContractUnavailableError(task.type, version)
            document = _stored_schema_document(rows[0])
            if not isinstance(document, Mapping) or "result" not in document:
                raise TaskContractUnavailableError(task.type, version)
            validator = _compile_contract_schema(cast(Json, document["result"]))
            with self._state_lock:
                self._contract_validators[key] = validator
        if not validator.is_valid(result):
            raise TaskContractValidationError(task.type, version, "result")

    def handle_batch(
        self,
        type: str,
        handler: BatchHandler,
        *,
        max_size: int,
        linger_ms: int,
    ) -> Worker:
        return self._handle_batch(type, handler, max_size, linger_ms, None)

    def handle_batch_versioned(
        self,
        type: str,
        version: str,
        handler: BatchHandler,
        *,
        max_size: int,
        linger_ms: int,
    ) -> Worker:
        """Batch unpinned tasks of this type and tasks pinned to this exact version."""
        return self._handle_batch(
            type, handler, max_size, linger_ms, _check_handler_version(version)
        )

    def _handle_batch(
        self,
        type: str,
        handler: BatchHandler,
        max_size: int,
        linger_ms: int,
        version: str | None,
    ) -> Worker:
        if isinstance(max_size, bool) or not isinstance(max_size, int) or not 1 <= max_size <= 100:
            raise ValueError("max_size must be an integer between 1 and 100")
        if max_size > self.concurrency:
            raise ValueError("max_size must not exceed worker concurrency")
        if (
            isinstance(linger_ms, bool)
            or not isinstance(linger_ms, int)
            or not 0 <= linger_ms <= 60_000
        ):
            raise ValueError("linger_ms must be an integer between 0 and 60000")

        pending_lock = Lock()
        pending_queues: dict[str, list[_PendingBatchMember]] = {}

        def drop_cancelled(queue_name: str) -> None:
            # Callers hold pending_lock. A member whose token was cancelled before its callback
            # removed it leaves here, so a selection never takes it.
            pending = pending_queues.get(queue_name)
            if not pending:
                return
            cancelled = [
                waiting for waiting in pending if waiting.item.context.cancellation.cancelled
            ]
            if not cancelled:
                return
            pending[:] = [
                waiting for waiting in pending if not any(waiting is member for member in cancelled)
            ]
            for member in cancelled:
                member.result.set_exception(member.item.context.cancellation.reason)
            if not pending:
                del pending_queues[queue_name]

        def take_batch(
            queue_name: str, member: _PendingBatchMember | None = None
        ) -> list[_PendingBatchMember]:
            # Callers hold pending_lock, and every member enters through insort, so the waiting
            # list is already in dispatch order. The prefix is both the group and its ordering.
            # Callers drop the cancelled members first, so one check decides each selection.
            # If `member` is given, the caller takes a batch only for that member. If another
            # batch already took it, the caller takes nothing and leaves the later members alone.
            pending = pending_queues.get(queue_name)
            if not pending:
                return []
            if member is not None and not any(waiting is member for waiting in pending):
                return []
            batch = pending[:max_size]
            del pending[:max_size]
            if not pending:
                del pending_queues[queue_name]
            return batch

        def record_batch(
            statement: _DriverStatement,
            batch_id: str,
            batch: Sequence[_PendingBatchMember],
        ) -> None:
            tasks = [member.item.context.task for member in batch]
            try:
                row = _require_lifecycle_row(
                    _fenced_write_rows(
                        self._executor,
                        statement,
                        (
                            batch_id,
                            [task.id for task in tasks],
                            [task.attempt for task in tasks],
                            [task.fence_token for task in tasks],
                            self.worker_id,
                        ),
                    )
                )
                if int(cast(int, row["recorded"])) != len(batch):
                    raise RuntimeError("PostgreSQL did not record every batch member")
            except Exception as error:
                tasks = [member.item.context.task for member in batch]
                self._log_sink.emit(
                    "WARN",
                    "workhorse.handler.batch_evidence_failed",
                    "Batch execution evidence could not be persisted",
                    {
                        "workhorse.queue.name": tasks[0].queue,
                        "workhorse.task.type": type,
                        "workhorse.handler.batch.full": len(batch) == max_size,
                        "workhorse.handler.batch.size": len(batch),
                        "workhorse.handler.batch.evidence_phase": (
                            "dispatch"
                            if statement is _STATEMENTS.record_batch_dispatch
                            else "failure"
                        ),
                        "workhorse.worker.id": self.worker_id,
                        "error.type": error.__class__.__name__,
                    },
                )
                return

        def dispatch(batch: Sequence[_PendingBatchMember]) -> None:
            batch_id = str(uuid4())
            first_arrived_at = min(member.arrived_at for member in batch)
            actual_linger_ms = max(0.0, (monotonic() - first_arrived_at) * 1_000)
            queue_name = batch[0].item.context.task.queue
            full = len(batch) == max_size
            _record_batch_metrics(queue_name, type, len(batch), actual_linger_ms, full)
            self._log_sink.emit(
                "INFO",
                "workhorse.handler.batch_dispatched",
                "Task batch dispatched",
                {
                    "workhorse.queue.name": queue_name,
                    "workhorse.task.type": type,
                    "workhorse.handler.batch.full": full,
                    "workhorse.handler.batch.size": len(batch),
                    "workhorse.handler.batch.linger_ms": actual_linger_ms,
                    "workhorse.worker.id": self.worker_id,
                },
            )
            record_batch(_STATEMENTS.record_batch_dispatch, batch_id, batch)
            try:
                try:
                    outcomes = handler(tuple(member.item for member in batch))
                finally:
                    # Each member records the return of the callback before the evidence write, so a
                    # stop during that write cannot turn a failure into a release (ADR 0117).
                    for member in batch:
                        self._mark_shutdown_at_return(member.item.context.cancellation)
                validated = _validate_batch_outcomes(type, outcomes, len(batch))
            except BaseException as cause:
                error = (
                    cause
                    if isinstance(cause, Exception)
                    else RuntimeError(
                        f"Batch handler for {type} raised {cause.__class__.__name__}: {cause}"
                    )
                )
                record_batch(_STATEMENTS.record_batch_failure, batch_id, batch)
                for member in batch:
                    member.result.set_exception(error)
                return
            for member, outcome in zip(batch, validated, strict=True):
                if outcome["status"] == "succeeded":
                    member.result.set_result(outcome["result"])
                else:
                    member.result.set_exception(outcome["error"])

        def leave_batch(member: _PendingBatchMember, reason: BaseException) -> None:
            # A cancellation or a lease loss ends the wait of a member that no batch took yet. The
            # member settles with the reason, and the batch callback never gets it. A member that a
            # batch already took stays in that batch.
            queue_name = member.item.context.task.queue
            with pending_lock:
                pending = pending_queues.get(queue_name)
                index = next(
                    (index for index, waiting in enumerate(pending or ()) if waiting is member),
                    None,
                )
                if pending is None or index is None:
                    return
                del pending[index]
                if not pending:
                    del pending_queues[queue_name]
            member.result.set_exception(reason)

        def batch_member_handler(payload: Any, context: HandlerContext) -> Json:
            context.cancellation.raise_if_cancelled()
            member = _PendingBatchMember(
                arrival_order=self._claim_order(context.task),
                arrived_at=monotonic(),
                item=BatchHandlerItem(cast(Json, payload), context._as_batch_context()),
                result=Future(),
            )
            with pending_lock:
                pending = pending_queues.setdefault(context.task.queue, [])
                insort(pending, member, key=_batch_member_order)
                drop_cancelled(context.task.queue)
                full = len(pending_queues.get(context.task.queue, ())) >= max_size
                # With no linger, the arrival takes its batch at once, under the same lock.
                batch = take_batch(context.task.queue, member) if full or linger_ms == 0 else []
                first_arrived_at = (
                    min(waiting.arrived_at for waiting in pending) if pending else member.arrived_at
                )
            context.cancellation._on_cancel(lambda reason: leave_batch(member, reason))
            if batch:
                dispatch(batch)
            elif linger_ms != 0:
                remaining = max(0.0, first_arrived_at + linger_ms / 1000 - monotonic())
                try:
                    return member.result.result(timeout=remaining)
                except FutureTimeoutError:
                    with pending_lock:
                        drop_cancelled(context.task.queue)
                        # A batch that another member dispatched can hold this member. Then the
                        # members that arrived later wait for their own linger.
                        batch = take_batch(context.task.queue, member)
                    if batch:
                        dispatch(batch)
            return member.result.result()

        self._register_handler(type, batch_member_handler, version)
        self._log_sink.emit(
            "DEBUG",
            "workhorse.handler.registered",
            "Batch task handler registered",
            {
                "workhorse.task.type": type,
                "workhorse.handler.batch.max_size": max_size,
                "workhorse.handler.batch.linger_ms": linger_ms,
                "workhorse.worker.id": self.worker_id,
            },
        )
        return self

    @property
    def worker_id(self) -> str:
        return self._worker_id

    def _check_pid(self) -> None:
        if os.getpid() != self._pid:
            raise RuntimeError("Construct the worker in the child process after the fork.")

    def run_once(self) -> bool:
        """Fill available slots until one empty queue sweep, then drain the claimed tasks."""
        requested_stop_version = self._stop_version_snapshot()
        with self._execution_lock:
            return self._run_loop(
                continuous=False,
                requested_stop_version=requested_stop_version,
            )

    def run(self) -> None:
        """Run until stopped, then return after every claimed task has settled."""
        requested_stop_version = self._stop_version_snapshot()
        self._run_continuously(requested_stop_version)

    def _run_continuously(
        self,
        requested_stop_version: int,
        on_fatal_error: Callable[[BaseException], None] | None = None,
    ) -> None:
        with self._execution_lock:
            with self._state_lock:
                self._fatal_error_observer = on_fatal_error
            try:
                self._run_loop(
                    continuous=True,
                    requested_stop_version=requested_stop_version,
                )
            finally:
                with self._state_lock:
                    self._fatal_error_observer = None

    def _abort_handlers_for_shutdown(self) -> None:
        """Cancel each running handler at the end of the shutdown grace of the process runner.

        The heartbeat continues, because release_owned_v1 and complete_v1 refuse an expired lease.
        An attempt whose outcome already won keeps its own cancellation reason.
        """
        with self._state_lock:
            self._shutdown_aborted = True
            attempts = list(self._active_attempts.items())
        for (task_id, _fence), (cancellation, arbiter) in attempts:
            if arbiter.outcome is None:
                cancellation._cancel(_WorkerShutdownError(task_id))

    def pause(self) -> None:
        """Stop new claims without interrupting running handlers."""
        with self._state_lock:
            self._locally_paused = True
        self._log_sink.emit(
            "INFO",
            "workhorse.worker.paused",
            "Worker paused locally",
            {"workhorse.worker.id": self.worker_id, "workhorse.worker.queues": self.queues},
        )
        self._wake_dispatcher()

    def resume(self) -> None:
        """Allow claims and wake an idle run loop immediately."""
        with self._state_lock:
            self._locally_paused = False
        self._log_sink.emit(
            "INFO",
            "workhorse.worker.resumed",
            "Worker resumed locally",
            {"workhorse.worker.id": self.worker_id, "workhorse.worker.queues": self.queues},
        )
        self._wake_dispatcher()

    def is_paused(self) -> bool:
        with self._state_lock:
            return self._locally_paused or self._remotely_paused

    def stop(self) -> None:
        """Request a graceful stop; the active run call performs the drain."""
        with self._state_lock:
            self._stop_version += 1
            self._stopping = True
            if self._stop_deadline is None:
                self._stop_deadline = monotonic() + self._connection_budget_seconds
            active_slots = len(self._active_threads)
        self._log_sink.emit(
            "INFO",
            "workhorse.worker.stop_requested",
            "Worker stop requested",
            {
                "workhorse.worker.id": self.worker_id,
                "workhorse.worker.active_slots": active_slots,
                "workhorse.worker.queues": self.queues,
            },
        )
        self._wake_dispatcher()

    def _stop_deadline_from_now(self) -> float:
        """The end of the stop budget: from the first stop, or from now when no stop came."""
        with self._state_lock:
            if self._stop_deadline is None:
                self._stop_deadline = monotonic() + self._connection_budget_seconds
            return self._stop_deadline

    def _report_fatal_error(self, error: BaseException) -> None:
        """Report the run's first fatal error when it is observed, before the drain waits.

        A handler that ignores cancellation can hold the drain open, so the process runner starts
        its deadline here rather than after the run raises.
        """
        with self._state_lock:
            if self._fatal_error_reported:
                return
            self._fatal_error_reported = True
            observer = self._fatal_error_observer
        if observer is not None:
            observer(error)

    def _stop_version_snapshot(self) -> int:
        self._check_pid()
        with self._state_lock:
            return self._stop_version

    def _wake_dispatcher(self) -> None:
        """Wake the run loop for a state change, which also ends an empty-poll wait."""
        with self._state_lock:
            self._dispatch_wake_version += 1
        self._wake.set()

    def _claims_halted(self) -> bool:
        with self._state_lock:
            return self._stopping or self._locally_paused or self._remotely_paused

    def _attach_sync_hub(self) -> tuple[_PoolHub | None, Callable[[], None]]:
        """Attach to the hub of this worker's psycopg pool: the shared listener and heartbeat."""
        hub = _SYNC_HUBS.attach(self._pool, _psycopg_pool_hub)
        return hub, lambda: _SYNC_HUBS.detach(hub)

    def _heartbeat_reservation(self, hub: _PoolHub | None) -> _HeartbeatReservation:
        """The heartbeat reservation of this run."""
        factory = self._heartbeat_executor_factory
        if factory is None:
            if hub is None:
                raise RuntimeError("Worker has no pool hub for its heartbeat connection")
            return hub.heartbeat
        # A private factory gets a private reservation, kept while the factory stays the same.
        if self._private_reservation is None or self._private_reservation[0] is not factory:
            self._private_reservation = (
                factory,
                _HeartbeatReservation(lambda _timeout: factory()),
            )
        return self._private_reservation[1]

    def _executor_within(self, seconds: float) -> _SyncRowExecutor:
        """The worker's executor, with each wait for a pool connection bounded by `seconds`."""
        within = getattr(self._executor, "within", None)
        return within(max(0.001, seconds)) if callable(within) else self._executor

    def _gated_executor(self, check: _StatementCheck) -> _SyncRowExecutor:
        """The worker's executor, which runs `check` after it borrows each connection.

        The claim gate must be read after the borrow: the heartbeat connection can be lost while
        a claim waits for a connection (ADR 0071, rule 6). A deadlock resend borrows again, so it
        runs the check again.
        """
        checked = getattr(self._executor, "checked", None)
        if callable(checked):
            return cast(_SyncRowExecutor, checked(check))
        return _CheckedExecutor(self._executor, check)

    def _claim_executor(self, generation: int | None = None) -> _SyncRowExecutor:
        """The executor of a plain claim. It sends nothing while the claim gate is closed.

        `generation` is the run that started the claim. Without it, the current run counts.
        """
        if generation is None:
            generation = self._current_generation()

        def check(parameters: Sequence[object]) -> Sequence[object]:
            if not self._heartbeat_ready(generation):
                raise _ClaimGateClosed("the pool holds no usable heartbeat connection")
            return parameters

        return self._gated_executor(check)

    def _current_generation(self) -> int:
        with self._state_lock:
            return self._run_generation

    def _heartbeat_ready(self, generation: int | None = None) -> bool:
        """True while the run may claim (ADR 0071, rule 6).

        The run must still hold its reservation, the reservation must hold a usable connection,
        and `generation`, when given, must be the current run. A run that released its
        reservation keeps the gate closed for every claim it started.
        """
        with self._state_lock:
            reservation = self._reservation
            current = self._run_generation
        if reservation is None or (generation is not None and generation != current):
            return False
        return reservation.ready()

    def _call_by[T](self, deadline: float, operation: Callable[[], T], name: str) -> T:
        """Run `operation` on its own thread, and wait for it until `deadline`.

        A driver call can wait longer than a pool timeout, for example on a stalled statement.
        So the caller stops waiting at the deadline and raises TimeoutError. The late call keeps
        its own connection and gives it back when it ends. Each caller starts one such thread.
        """
        outcome: Future[T] = Future()

        def run() -> None:
            try:
                outcome.set_result(operation())
            except BaseException as error:
                outcome.set_exception(error)

        Thread(target=run, name=f"workhorse-{name}", daemon=True).start()
        try:
            return outcome.result(max(0.0, deadline - monotonic()))
        except FutureTimeoutError:
            raise TimeoutError(f"{name} did not finish by its deadline") from None

    def _start_connections(
        self,
    ) -> tuple[_PoolHub | None, Callable[[], None], _ReservationSubscription | None]:
        """Attach to the pool's hub, reserve the heartbeat connection, and check compatibility.

        ADR 0071, rule 3: within the startup budget, the worker first reserves the shared
        heartbeat connection, then borrows one ordinary connection for the compatibility query.
        If either step fails, the worker refuses to start.
        """
        deadline = monotonic() + self._connection_budget_seconds
        hub, detach = self._hub_source()
        subscription: _ReservationSubscription | None = None
        try:
            reservation = self._heartbeat_reservation(hub)
            subscription = reservation.subscribe(self.heartbeat_ms, self._wake_dispatcher)
            if not reservation.wait_ready(deadline):
                raise TimeoutError(
                    self._startup_failure("reserve its heartbeat connection")
                ) from reservation.last_error
            # Every startup borrows one ordinary connection and runs the query, so it proves the
            # headroom of the pool now. One deadline bounds the borrow, the query, and the return.
            try:
                self._call_by(
                    deadline,
                    lambda: _assert_sync_compatible(self._executor_within(deadline - monotonic())),
                    "compatibility-check",
                )
            except (TimeoutError, _PoolTimeout) as error:
                raise TimeoutError(
                    self._startup_failure("borrow a connection for the compatibility check")
                ) from error
            with self._state_lock:
                self._run_generation += 1
                self._reservation = reservation
            return hub, detach, subscription
        except BaseException:
            if subscription is not None:
                subscription.close()
            detach()
            raise

    def _startup_failure(self, step: str) -> str:
        return (
            f"Worker could not {step} from pool {_pool_label(self._pool)} within its startup "
            f"budget of {round(self._connection_budget_seconds * 1000)} ms. Grow the pool, or "
            "check that the database accepts connections."
        )

    def _run_loop(self, *, continuous: bool, requested_stop_version: int) -> bool:
        with self._state_lock:
            self._cleanup_deadline = None
            self._shutdown_aborted = False
        # As in TypeScript, a run writes its start record first: before the readiness check and
        # before the first registration. A one-pass call is not a run, so it writes no start and
        # no stop record.
        if continuous:
            self._log_sink.emit(
                "INFO",
                "workhorse.worker.started",
                "Worker started",
                {
                    "workhorse.worker.id": self.worker_id,
                    "workhorse.worker.concurrency": self.concurrency,
                    "workhorse.worker.queues": self.queues,
                },
            )
        hub, detach_hub, reservation_subscription = self._start_connections()
        try:
            on_connections_ready = self._on_connections_ready
            if on_connections_ready is not None:
                on_connections_ready()
            return self._run_started_loop(
                hub, continuous=continuous, requested_stop_version=requested_stop_version
            )
        finally:
            self._end_connections(reservation_subscription)
            detach_hub()

    def _end_connections(self, subscription: _ReservationSubscription | None) -> None:
        """Release the run's reservation. Every claim of this run then finds the gate closed."""
        with self._state_lock:
            self._run_generation += 1
            self._reservation = None
        if subscription is not None:
            subscription.close()

    def _run_started_loop(
        self, hub: _PoolHub | None, *, continuous: bool, requested_stop_version: int
    ) -> bool:
        self._instance_id = str(uuid4())
        self._registered = False
        self._logged_registration = None
        with self._state_lock:
            self._stopping = self._stop_version != requested_stop_version
            if not self._stopping:
                self._stop_deadline = None
            self._run_errors.clear()
            self._fatal_error_reported = False
        listener = self._start_notification_listener(hub) if continuous else None
        # Polling stays correct without a listener, so the worker runs on, but it says so once.
        # An AsyncWorker subscribes to the listener itself, and logs there.
        if continuous and self._listens:
            if listener is None:
                self._log_polling_only()
            else:
                self._start_polling_monitor()
        # Every claim of this run keeps this generation through its last statement.
        run_generation = self._current_generation()
        self._refresh_registration(force=True)
        # Keeps the slots full without one serial claim round trip per task (ADR 0076). A claim
        # reserves the slots it asks for, so claimed tasks never exceed the concurrency. With no
        # claim in flight, any free slot starts one. While one is in flight, another starts only
        # once the unreserved free slots reach the refill batch, so a busy worker claims in
        # batches and its claims overlap. Claims run on their own threads and report back here.
        # A fast-tier completion claims too, and its slots come from the same accounting. On the
        # fast tier the slots split into cohorts, and plain claims leave one at a time, each for
        # the cohort with the most free slots.
        cohorts = self.cohorts
        slots = _DispatchSlots(
            concurrency=self.concurrency,
            refill_batch=_dispatch_refill_batch(self.concurrency),
            # The first cohorts take the remainder of an uneven split.
            cohort_capacity=[
                self.concurrency // cohorts + (1 if cohort < self.concurrency % cohorts else 0)
                for cohort in range(cohorts)
            ],
            listener=listener,
            continuous=continuous,
            cohort_active=[0] * cohorts,
            cohort_handed_over=[0] * cohorts,
            cohort_reserved=[0] * cohorts,
            cohort_claims=[0] * cohorts,
        )
        with self._state_lock:
            self._dispatch_slots = slots
            # A queue counts as asked when the run starts, so the first completions keep their
            # fused claims.
            run_started_at = monotonic()
            self._queue_asked_at = dict.fromkeys(self.queues, run_started_at)
        # Each claim in flight, with its limit, its cohort (None for the whole worker), and the
        # slots it reserved in that cohort.
        claims: dict[int, tuple[int, int | None, int]] = {}
        results: SimpleQueue[_ClaimOutcome] = SimpleQueue()
        next_claim_id = 0
        # A long-running worker runs maintenance on its own thread, so a full, paused, or idle
        # dispatcher never delays a tick or a schedule offer. The first pass runs beside the first
        # claim (ADR 0078). The thread is the only caller, so passes never overlap, and a failed
        # pass still ends the run.
        maintenance: Thread | None = None
        maintenance_stopped = Event()
        maintenance_errors: list[BaseException] = []

        def run_maintenance() -> None:
            try:
                while not maintenance_stopped.is_set():
                    self._run_maintenance_if_due()
                    maintenance_stopped.wait(self._seconds_until_maintenance_due())
            except BaseException as error:
                maintenance_errors.append(error)
                self._report_fatal_error(error)
            finally:
                self._wake.set()

        def settle(outcome: _ClaimOutcome) -> None:
            try:
                admit_and_start(outcome)
            except BaseException:
                # An interrupt can stop the dispatch between an admission and its start.
                self._release_interrupted_admissions()
                raise

        def admit_and_start(outcome: _ClaimOutcome) -> None:
            limit, cohort, cohort_limit = claims.pop(outcome.claim_id)
            admitted: list[tuple[ClaimedTask, Thread]] = []
            with self._state_lock:
                slots.reserved -= limit
                if cohort is None:
                    slots.whole_claims -= 1
                else:
                    slots.cohort_claims[cohort] -= 1
                    slots.cohort_reserved[cohort] -= cohort_limit
                if outcome.claimed is not None:
                    # A claimed task holds a lease, so it runs even when the loop is stopping or
                    # failed.
                    admitted = [
                        (task, self._admit_claimed_task(task, claim_started_at, cohort))
                        for task, claim_started_at in outcome.claimed
                    ]
                    self._settle_claim_progress(slots, outcome)
            if outcome.error is not None:
                self._report_fatal_error(outcome.error)
            self._start_handler_threads(admitted)

        def settle_returned() -> None:
            while not results.empty():
                settle(results.get())

        def start_claim(limit: int, cohort: int | None, cohort_limit: int) -> None:
            nonlocal next_claim_id
            claim_id = next_claim_id
            next_claim_id += 1
            claims[claim_id] = (limit, cohort, cohort_limit)
            notified = self._notification_wake.is_set()
            self._notification_wake.clear()
            with self._state_lock:
                # The notification delay spreads idle workers that one notification woke
                # together. A worker whose last claim found work would claim now anyway, so it
                # skips the delay.
                delayed = notified and slots.consecutive_empty_claims > 0
                slots.fairness_skip_pending = False
                slots.reserved += limit
                if cohort is None:
                    slots.whole_claims += 1
                else:
                    slots.cohort_claims[cohort] += 1
                    slots.cohort_reserved[cohort] += cohort_limit
                wake_version = self._dispatch_wake_version
            Thread(
                target=self._run_dispatch_claim,
                args=(
                    claim_id,
                    limit,
                    limit if cohort is None else cohort_limit,
                    wake_version,
                    delayed,
                    results,
                    run_generation,
                ),
                name=f"workhorse-claim-{claim_id}",
                daemon=True,
            ).start()

        def next_claim() -> tuple[int, int | None, int] | None:
            """Plan the next plain claim: its limit, its cohort, and its slots in that cohort."""
            if not self._heartbeat_ready():
                # No claim without a usable heartbeat reservation. The reservation wakes the
                # dispatcher when its replacement connection arrives.
                return None
            with self._state_lock:
                free = slots.free_slots(len(self._active_threads))
                if free <= 0:
                    return None
                if cohorts == 1 or self._full_tier_until:
                    if claims and free < slots.refill_batch:
                        return None
                    return free, None, free
                if claims:
                    return None
                cohort = slots.roomiest_cohort()
                cohort_limit = min(free, slots.cohort_free(cohort))
                # A claim that still has to learn a queue's tier reserves every free slot, so a
                # queue that answers on the full tier fills them all as before.
                if all(queue in self._fast_tier_queues for queue in self.queues):
                    return (cohort_limit, cohort, cohort_limit) if cohort_limit > 0 else None
                return free, cohort, max(0, cohort_limit)

        with self._state_lock:
            stopping_at_start = self._stopping
        # Fixed when the loop stops starting claims. Claims in flight, the maintenance thread,
        # and the draining registration refresh spend from it (ADR 0071, rule 8).
        stop_deadline: float | None = None
        if continuous and not stopping_at_start:
            maintenance = Thread(
                target=run_maintenance,
                name="workhorse-maintenance",
                daemon=True,
            )
            maintenance.start()

        # As in TypeScript, a run that ends with an error writes no workhorse.worker.stopped.
        loop_failed = False
        try:
            try:
                while True:
                    # Clear before observing. A completion, claim result, or state change that
                    # arrives afterwards remains latched and prevents the following wait.
                    self._wake.clear()
                    settle_returned()
                    self._refresh_registration()
                    with self._state_lock:
                        stopping = self._stopping or bool(self._run_errors)
                        paused = self._locally_paused or self._remotely_paused
                        wake_version = self._dispatch_wake_version
                        failed = slots.claim_error is not None
                        pass_ended = slots.pass_ended
                        empty_wait = slots.empty_wait
                    if stopping or failed or maintenance_errors:
                        break
                    if not continuous and pass_ended:
                        break
                    if paused:
                        if not continuous:
                            break
                        # Paused starts no claims but keeps observing executions and claims. A
                        # pause ends the empty wait, so a resume claims at once. A release wait
                        # ignores the wake of the resume, so it must end here.
                        with self._state_lock:
                            slots.empty_wait = None
                            wait_seconds = self._dispatch_wait_seconds(slots)
                        self._wake.wait(wait_seconds)
                        continue
                    if empty_wait is not None:
                        remaining = empty_wait[0] - monotonic()
                        woken = empty_wait[1] is not None and wake_version != empty_wait[1]
                        if remaining <= 0 or woken:
                            with self._state_lock:
                                if slots.empty_wait is empty_wait:
                                    slots.empty_wait = None
                            continue
                        self._wake.wait(remaining)
                        continue
                    if next_claim() is not None:
                        # tick_v1 promotes and recovers, so a claim between ticks only claims. A
                        # single pass has no maintenance thread and runs a due pass before it
                        # claims.
                        if not continuous:
                            self._run_maintenance_if_due()
                        while (claim := next_claim()) is not None:
                            start_claim(*claim)
                    with self._state_lock:
                        wait_seconds = self._dispatch_wait_seconds(slots)
                    self._wake.wait(wait_seconds)
            finally:
                # Completions stop claiming with the loop. Tasks an in-flight claim returns hold
                # leases, so they run before the drain. A claim that has not returned by the stop
                # deadline is left behind: a task it claims later stays leased until recovery.
                stop_deadline = self._stop_deadline_from_now()
                with self._state_lock:
                    slots.open = False
                while claims:
                    try:
                        outcome = results.get(timeout=max(0.0, stop_deadline - monotonic()))
                    except Empty:
                        break
                    settle(outcome)
        except BaseException as error:
            # The loop's own failure, such as a registration write, reaches the drain below.
            loop_failed = True
            self._report_fatal_error(error)
            raise
        finally:
            if stop_deadline is None:
                stop_deadline = self._stop_deadline_from_now()
            self._stop_polling_monitor()
            maintenance_stopped.set()
            if maintenance is not None:
                # A pass that waits for a pool connection keeps its thread. Its next pass does
                # not start, because the stop event is set.
                maintenance.join(max(0.0, stop_deadline - monotonic()))
            if listener is not None:
                listener.close()
            self._refresh_registration(force=True, draining=True, deadline=stop_deadline)
            self._drain_active_threads()
            # One cleanup window after the drain. Deregistration spends from it, and AsyncWorker
            # spends the rest on the release of the shared listener.
            cleanup_deadline = monotonic() + _CLEANUP_SECONDS
            with self._state_lock:
                self._cleanup_deadline = cleanup_deadline
            self._deregister(deadline=cleanup_deadline)
            with self._state_lock:
                self._stopping = False
                self._stop_deadline = None
                self._dispatch_slots = None
                errors = list(self._run_errors)
                self._run_errors.clear()
                active_slots = len(self._active_threads)
            if (
                continuous
                and not loop_failed
                and not errors
                and not maintenance_errors
                and slots.claim_error is None
            ):
                self._log_sink.emit(
                    "INFO",
                    "workhorse.worker.stopped",
                    "Worker stopped",
                    {
                        "workhorse.worker.id": self.worker_id,
                        "workhorse.worker.active_slots": active_slots,
                        "workhorse.worker.queues": self.queues,
                    },
                )
        if maintenance_errors:
            raise maintenance_errors[0]
        if errors:
            raise errors[0]
        if slots.claim_error is not None:
            raise slots.claim_error
        return slots.claimed_any

    def _settle_claim_progress(self, slots: _DispatchSlots, outcome: _ClaimOutcome) -> None:
        """Record whether a returned plain claim made progress. The caller holds the state lock."""
        assert outcome.claimed is not None
        if outcome.error is not None:
            if slots.claim_error is None:
                slots.claim_error = outcome.error
            return
        if any(task.type in self._handlers for task, _ in outcome.claimed):
            slots.consecutive_empty_claims = 0
            slots.claimed_any = True
            slots.empty_wait = None
            slots.release_run_claims = 0
            slots.release_run_task_ids.clear()
            return
        # A claim that only handed its tasks back made no progress, so a single pass ends.
        slots.pass_ended = True
        # An empty claim inside a run can find only the tasks whose release is still in flight. It
        # starts the release wait too, so the notification of that release does not end the wait.
        releasing = bool(outcome.claimed) or slots.release_run_claims > 0
        if outcome.claimed and slots.continuous:
            # Each release moved its task behind the other ready tasks of its priority. The next
            # claim reaches the next task, so the run claims again at once. A task that comes back,
            # or a long run, starts the release wait: claiming again then would spin on a task no
            # handler here can run.
            task_ids = {task.id for task, _ in outcome.claimed}
            repeated = not task_ids.isdisjoint(slots.release_run_task_ids)
            slots.release_run_task_ids |= task_ids
            slots.release_run_claims += 1
            if not repeated and slots.release_run_claims < _RELEASE_RUN_LIMIT:
                return
        slots.release_run_claims = 0
        slots.release_run_task_ids.clear()
        slots.consecutive_empty_claims += 1
        deadline = monotonic() + self._dispatch_wait_seconds(slots)
        if not releasing:
            if slots.empty_wait is None:
                slots.empty_wait = (deadline, outcome.wake_version)
        elif slots.empty_wait is None or slots.empty_wait[1] is not None:
            slots.empty_wait = (deadline, None)

    def _run_dispatch_claim(
        self,
        claim_id: int,
        limit: int,
        fast_limit: int,
        wake_version: int,
        delayed: bool,
        results: SimpleQueue[_ClaimOutcome],
        generation: int | None = None,
    ) -> None:
        """Run one dispatch claim on its own thread and report the outcome to the run loop.

        `generation` is the run that started the claim, the current run without it.
        """
        if generation is None:
            generation = self._current_generation()
        claimed: list[tuple[ClaimedTask, float]] = []
        outcome = _ClaimOutcome(claim_id, limit, wake_version, None)
        try:
            # The notification jitter spreads workers woken together. It delays only this claim.
            if delayed:
                sleep(random.uniform(0, _NOTIFICATION_CLAIM_DELAY_SECONDS))
                if self._claims_halted():
                    return
            self._claim_across_queues(limit, claimed, fast_limit, generation)
            outcome = _ClaimOutcome(claim_id, limit, wake_version, tuple(claimed))
        except _ClaimGateClosed:
            # The gate closed while the claim waited for its connection. A claim that leased
            # nothing does not count as empty: the reservation wakes dispatch when it is ready.
            outcome = _ClaimOutcome(claim_id, limit, wake_version, tuple(claimed) or None)
        except BaseException as error:
            outcome = _ClaimOutcome(claim_id, limit, wake_version, tuple(claimed), error)
        finally:
            results.put(outcome)
            self._wake.set()

    def _claim_across_queues(
        self,
        limit: int,
        claimed: list[tuple[ClaimedTask, float]],
        fast_limit: int | None = None,
        generation: int | None = None,
    ) -> None:
        """Claim up to limit tasks, checking each queue at most once in rotation order.

        Fast-tier queues together give at most fast_limit of them, the free slots of one cohort.
        """
        if fast_limit is None:
            fast_limit = limit
        for _ in range(len(self.queues)):
            if len(claimed) >= limit:
                return
            with self._state_lock:
                queue_name = self.queues[self._next_queue_index]
                self._next_queue_index = (self._next_queue_index + 1) % len(self.queues)
                self._queue_asked_at[queue_name] = monotonic()
            claim_started_at = monotonic()
            # A closed gate withdraws the claim before it sends a statement, so it is no error.
            with _start_span(
                "workhorse.claim",
                {"workhorse.queue.name": queue_name},
                signals=(_ClaimGateClosed,),
            ) as claim_span:
                fast_claim = self._claim_queue(
                    queue_name,
                    limit - len(claimed),
                    claim_started_at,
                    fast_limit - len(claimed),
                    generation,
                )
                if fast_claim is not None:
                    rows, leased_at = fast_claim
                else:
                    claim_span.set_attribute("workhorse.queue.tier", "full")
                    # The lease of a claimed task starts at its claim, not at the tier read. Thus
                    # a slow read cannot make a task that the claim just leased look expired.
                    leased_at = monotonic()
                    with self._statement_watch.watch("claim"):
                        statement, filters = self._claim_filter(fused=False)
                        rows = self._claim_executor(generation).rows(
                            statement,
                            (
                                queue_name,
                                self.worker_id,
                                limit - len(claimed),
                                self.lease_ms,
                                *filters,
                            ),
                        )
                claimed_tasks = tuple(_claimed_task(row, queue_name) for row in rows)
                _record_claim(
                    queue_name,
                    (monotonic() - claim_started_at) * 1_000,
                    claimed_tasks,
                )
                if rows:
                    for key, value in _task_span_attributes(claimed_tasks[0]).items():
                        claim_span.set_attribute(key, value)
            for task in claimed_tasks:
                self._log_sink.emit(
                    "DEBUG",
                    "workhorse.task.claimed",
                    "Task claimed",
                    {
                        **_task_span_attributes(task),
                        "workhorse.queue.name": queue_name,
                        "workhorse.worker.id": self.worker_id,
                    },
                )
                claimed.append((task, leased_at))

    def _claim_queue(
        self,
        queue_name: str,
        limit: int,
        probed_at: float,
        fast_limit: int | None = None,
        generation: int | None = None,
    ) -> tuple[list[_Row], float] | None:
        """Claim through the fast-tier path, or return None when the queue is full-tier.

        The answer holds the claimed rows and the time the fast claim was sent, which is the lease
        start of those tasks. probed_at is the time of the probe, which sets the probe interval.

        The fast claim is complete_many_and_claim_v2 with no completions, and asks for at most
        fast_limit tasks. Before it sends a fast claim to a queue of unknown tier, the worker reads
        the tier. A full-tier answer makes the worker claim that queue through claim_many until the
        next probe. Thus a full-tier queue never receives the fast claim, which PostgreSQL rejects
        with an error that it writes to its log. A queue that moved to the full tier after the read
        still rejects the fast claim, and the worker then marks it full-tier.
        """
        with self._state_lock:
            if self._full_tier_until.get(queue_name, float("-inf")) > probed_at:
                return None
            known_fast = queue_name in self._fast_tier_queues
        if not known_fast and not self._reads_fast_tier(queue_name, generation):
            self._mark_full_tier(queue_name, probed_at)
            return None
        fast_limit = limit if fast_limit is None else min(limit, fast_limit)
        if fast_limit <= 0:
            return [], probed_at
        sent_at = monotonic()
        try:
            with self._statement_watch.watch("claim"):
                statement, filters = self._claim_filter(fused=True)
                rows = _fenced_write_rows(
                    self._claim_executor(generation),
                    statement,
                    (
                        self.worker_id,
                        [],
                        [],
                        [],
                        queue_name,
                        fast_limit,
                        self.lease_ms,
                        *filters,
                    ),
                )
        except Exception as error:
            if not isinstance(_translate_database_error(error), FastTierUnsupportedError):
                raise
            self._mark_full_tier(queue_name, probed_at)
            return None
        # A claim that finds nothing still returns one row, with every claim column null.
        claimed = [row for row in rows if row["task_id"] is not None]
        with self._state_lock:
            self._full_tier_until.pop(queue_name, None)
            self._fast_tier_queues.add(queue_name)
            self._fast_task_ids.update(str(row["task_id"]) for row in claimed)
        return claimed, sent_at

    def _claim_filter(self, *, fused: bool) -> tuple[_DriverStatement, tuple[object, ...]]:
        with self._state_lock:
            types = self._claim_task_types()
            if not self._handler_versions:
                statement = _STATEMENTS.complete_many_and_claim if fused else _STATEMENTS.claim_many
                return statement, (types,)
            versions = self._handler_versions.copy()
        statement = (
            _STATEMENTS.complete_many_and_claim_versioned
            if fused
            else _STATEMENTS.claim_many_versioned
        )
        return statement, (types, json.dumps(versions, separators=(",", ":")))

    def _claim_task_types(self) -> list[str]:
        """Return the task types that each claim of this worker names (SM-2085).

        These are the types that the worker has a single or batch handler for. A claim thus does
        not take a task of another type, so a higher-priority task without a handler does not hide
        the tasks that this worker can run. The worker reads the list at each claim, so a handler
        that it registers later takes part in the next claim. The release of ADR 0126 stays for a
        task that a claim without this list returned.
        """
        return list(self._handlers)

    def _reads_fast_tier(self, queue_name: str, generation: int | None) -> bool:
        """Read the tier of a queue. A queue without a queue_control row is full-tier."""
        with self._statement_watch.watch("claim"):
            rows = self._claim_executor(generation).rows(_STATEMENTS.queue_tier, (queue_name,))
        return bool(rows) and rows[0]["tier"] == "fast"

    def _mark_full_tier(self, queue_name: str, sent_at: float) -> None:
        """Claim a queue that rejected a fast-tier statement through claim_many until the probe."""
        with self._state_lock:
            self._full_tier_until[queue_name] = sent_at + _TIER_PROBE_INTERVAL_SECONDS
            self._fast_tier_queues.discard(queue_name)

    def _complete_fast_task(self, task: ClaimedTask, encoded_result: str) -> bool:
        """Complete a fast-tier attempt through the batched statement, and refill its slot.

        Completions of one queue and cohort that arrive while its statement is in flight share
        the next one. The statement also claims tasks into the slots the dispatch loop set aside
        for it. A queue that left the fast tier after the claim rejects that statement, so the
        attempt completes through complete_v1 instead.
        """
        reservation = self._reserve_completion_claim(task.queue)
        pending = _PendingCompletion(task, encoded_result, reservation.limit, Event())
        try:
            self._send_batched_completion(pending, (task.queue, reservation.cohort))
        finally:
            self._settle_completion_claim(
                reservation, None if pending.error is not None else pending.claimed
            )
        if pending.error is not None:
            raise pending.error
        if pending.full_tier:
            return (
                _require_lifecycle_row(
                    _fenced_write_rows(
                        self._executor,
                        _STATEMENTS.complete,
                        (task.id, self.worker_id, task.fence_token, encoded_result),
                    )
                )["accepted"]
                is True
            )
        return pending.accepted

    def _reserve_completion_claim(self, queue_name: str) -> _CompletionClaim:
        """Set aside the slots a completion's fused claim may fill (ADR 0076, rules 12, 13, 17).

        The claim asks queue_name for the free slots of the task's cohort plus the slot the task
        leaves. It claims nothing while the worker stops, pauses, waits after an empty claim, or
        holds no usable heartbeat reservation. While another claim for the cohort is in flight, it
        claims the other free slots only when they reach the cohort's refill batch, but it always
        refills the slot the task leaves (SM-1833). It also claims nothing when another queue of
        the worker has waited a fairness interval for a claim (ADR 0076, rule 17).
        """
        running = current_thread()
        # Without a usable heartbeat reservation the completion claims nothing (ADR 0071, rule 6).
        heartbeat_ready = self._heartbeat_ready()
        with self._state_lock:
            slots = self._dispatch_slots
            wake_version = self._dispatch_wake_version
            if slots is None:
                return _CompletionClaim(0, 0, wake_version)
            cohort = slots.thread_cohorts.get(running, 0)
            if (
                not heartbeat_ready
                or not slots.open
                or self._stopping
                or self._run_errors
                or self._locally_paused
                or self._remotely_paused
                or slots.claim_error is not None
                or slots.empty_wait is not None
            ):
                return _CompletionClaim(cohort, 0, wake_version)
            # The completion gives its slot back, so the loop's next plain claim continues the
            # rotation.
            now = monotonic()
            if not slots.fairness_skip_pending and self._other_queue_waiting(queue_name, now):
                slots.fairness_skip_pending = True
                return _CompletionClaim(cohort, 0, wake_version)
            free = min(slots.free_slots(len(self._active_threads)), slots.cohort_free(cohort)) + 1
            held = (
                slots.whole_claims > 0 or slots.cohort_claims[cohort] > 0
            ) and free < slots.refill_batch
            # Until the plain claim after a skip starts, a fused claim refills only its own slot, so
            # it cannot take the slot that the skipped completion gave back.
            limit = 1 if held or slots.fairness_skip_pending else free
            self._queue_asked_at[queue_name] = now
            slots.reserved += limit
            slots.cohort_reserved[cohort] += limit
            slots.handed_over[running] = cohort
            slots.cohort_handed_over[cohort] += 1
            return _CompletionClaim(cohort, limit, wake_version)

    def _other_queue_waiting(self, queue_name: str, now: float) -> bool:
        """Return whether a queue other than queue_name has had no claim for a fairness interval.

        A fused claim asks only its own queue. While that queue has a backlog, its completions
        would keep every slot, and no plain claim would ask the other queues. The fairness interval
        is the poll interval, but at least the default poll interval. The caller holds the state
        lock.
        """
        if len(self.queues) < 2:
            return False
        interval = max(self.poll_ms, _DEFAULT_POLL_MS) / 1000
        return any(
            now - self._queue_asked_at.get(other, now) >= interval
            for other in self.queues
            if other != queue_name
        )

    def _settle_completion_claim(
        self,
        reservation: _CompletionClaim,
        claimed: list[tuple[ClaimedTask, float]] | None,
    ) -> None:
        """Release a fused claim's reservation and start the tasks it claimed in its cohort.

        claimed is None when the completion failed, or when a closed claim gate let the statement
        claim nothing. Neither proves the queue empty.
        """
        if reservation.limit == 0:
            return
        running = current_thread()
        admitted: list[tuple[ClaimedTask, Thread]] = []
        with self._state_lock:
            slots = self._dispatch_slots
            if slots is None:
                return
            slots.reserved -= reservation.limit
            slots.cohort_reserved[reservation.cohort] -= reservation.limit
            # A claimed task took over this handler's slot. Without one, the slot stays this
            # handler's until it exits.
            if not claimed and slots.handed_over.pop(running, None) is not None:
                slots.cohort_handed_over[reservation.cohort] -= 1
            admitted = [
                (next_task, self._admit_claimed_task(next_task, claim_sent_at, reservation.cohort))
                for next_task, claim_sent_at in claimed or ()
            ]
            if claimed and any(next_task.type in self._handlers for next_task, _ in claimed):
                slots.claimed_any = True
                slots.consecutive_empty_claims = 0
            elif claimed is not None and not claimed and len(self.queues) == 1:
                # The fused claim asks one queue only, so it proves that queue empty when this
                # worker has no other.
                slots.consecutive_empty_claims += 1
                slots.pass_ended = True
                if slots.empty_wait is None:
                    slots.empty_wait = (
                        monotonic() + self._dispatch_wait_seconds(slots),
                        reservation.wake_version,
                    )
        self._start_handler_threads(admitted)
        self._wake.set()

    def _send_batched_completion(self, pending: _PendingCompletion, key: tuple[str, int]) -> None:
        """Send a completion in the next statement of its batch key, and wait for its result.

        One statement per key is in flight. The first completion sends its own at once. Those
        that arrive meanwhile wait, and the first of them sends them all together when it returns.
        """
        with self._completion_lock:
            waiting = self._pending_completions.get(key)
            if waiting is None:
                self._pending_completions[key] = []
                batch = [pending]
            else:
                waiting.append(pending)
                batch = None
        if batch is None:
            pending.done.wait()
            if not pending.lead:
                return
            with self._completion_lock:
                batch = self._pending_completions[key]
                self._pending_completions[key] = []
        try:
            self._flush_completions(key[0], batch)
        finally:
            with self._completion_lock:
                waiting = self._pending_completions[key]
                if waiting:
                    waiting[0].lead = True
                    waiting[0].done.set()
                else:
                    del self._pending_completions[key]

    def _flush_completions(self, queue_name: str, batch: list[_PendingCompletion]) -> None:
        """Complete a batch in statements within the protocol's array and claim limits.

        A failed statement fails only the completions it carried.
        """
        start = 0
        while start < len(batch):
            end = start
            claim_limit = 0
            while (
                end < len(batch)
                and end - start < _COMPLETION_BATCH_LIMIT
                and claim_limit + batch[end].limit <= _COMPLETION_BATCH_LIMIT
            ):
                claim_limit += batch[end].limit
                end += 1
            chunk = batch[start:end]
            start = end
            try:
                self._send_completion_chunk(queue_name, chunk, claim_limit)
            except BaseException as error:
                for pending in chunk:
                    pending.error = error
            finally:
                for pending in chunk:
                    pending.done.set()

    def _send_completion_chunk(
        self, queue_name: str, chunk: list[_PendingCompletion], claim_limit: int
    ) -> None:
        """Send one complete_many_and_claim_v2 statement and answer every completion in it.

        The chunk names its tasks in task ID order, as a heartbeat names its leases, so the two
        statements lock shared runtime rows in the same order. The fused claim can still keep a
        lock on a row that another worker leased first. PostgreSQL then rolls back the whole
        statement with 40P01, and _fenced_write_rows sends the chunk again.

        The fused claim names the task types that the worker has handlers for when the chunk is
        sent. Every completion of a batch key belongs to this worker, so the key does not need the
        task types.
        """
        chunk.sort(key=lambda pending: pending.task.id)
        statement, filters = self._claim_filter(fused=True)
        parameters = (
            self.worker_id,
            [pending.task.id for pending in chunk],
            [pending.task.fence_token for pending in chunk],
            [pending.encoded_result for pending in chunk],
            queue_name,
            claim_limit,
            self.lease_ms,
            *filters,
        )
        sent_at = monotonic()
        # The claim limit each attempt sent. A completion that waited behind another batch, or
        # for its connection, reads the claim gate again after the borrow. With the gate closed,
        # it settles its tasks and claims nothing (ADR 0071, rule 6).
        sent_limit = [claim_limit]
        generation = self._current_generation()

        def gate_the_claim(sent: Sequence[object]) -> Sequence[object]:
            limit = claim_limit if self._heartbeat_ready(generation) else 0
            sent_limit[0] = limit
            return (*sent[:5], limit, *sent[6:])

        executor = self._gated_executor(gate_the_claim) if claim_limit > 0 else self._executor
        try:
            # A send that only completes claims nothing, so only a send that claims is watched.
            with self._statement_watch.watch("claim") if claim_limit > 0 else nullcontext():
                rows = _fenced_write_rows(executor, statement, parameters)
        except Exception as error:
            if not isinstance(_translate_database_error(error), FastTierUnsupportedError):
                raise
            self._mark_full_tier(queue_name, sent_at)
            for pending in chunk:
                pending.full_tier = True
            return
        # Only the first row carries the accepted completions. A statement that claims nothing
        # still returns that row, with every claim column null.
        accepted = (
            {str(value) for value in cast(list[object], rows[0]["accepted"] or [])}
            if rows
            else set()
        )
        claimed_rows = [row for row in rows if row["task_id"] is not None]
        claimed_tasks = [_claimed_task(row, queue_name) for row in claimed_rows]
        with self._state_lock:
            self._full_tier_until.pop(queue_name, None)
            self._fast_tier_queues.add(queue_name)
            self._fast_task_ids.update(task.id for task in claimed_tasks)
        if sent_limit[0] > 0:
            _record_claim(queue_name, (monotonic() - sent_at) * 1_000, claimed_tasks)
        for task in claimed_tasks:
            self._log_sink.emit(
                "DEBUG",
                "workhorse.task.claimed",
                "Task claimed",
                {
                    **_task_span_attributes(task),
                    "workhorse.queue.name": queue_name,
                    "workhorse.worker.id": self.worker_id,
                },
            )
        # Claimed tasks go to the completions in order, each up to the slots it reserved.
        remaining = iter(claimed_tasks)
        for pending in chunk:
            pending.accepted = pending.task.id in accepted
            if sent_limit[0] > 0:
                pending.claimed = [(task, sent_at) for task in islice(remaining, pending.limit)]
            # A closed claim gate sent a claim limit of 0. That send proves nothing about the
            # queue, so `claimed` stays None and the worker does not record an empty claim.

    def _due_for_maintenance_routines(self, now_monotonic: float) -> bool:
        """Report whether this tick pass offers the slow routines."""
        return (
            now_monotonic - self._last_routine_offer_at >= self.maintenance_routine_poll_ms / 1000
        )

    def _retry_delay_override(self, task: ClaimedTask) -> int | None:
        """Report the delay this attempt sends to fail_v1, in milliseconds.

        A worker without the option, or a callable that declines, sends None and PostgreSQL
        applies the persisted retry policy.
        """
        override = self.retry_delay_ms
        if callable(override):
            override = override(task.attempt, task)
        if override is None:
            return None
        return _checked_retry_delay_ms(override, "retry_delay_ms must return")

    def _seconds_until_maintenance_due(self) -> float:
        """Report how long the maintenance thread waits for the next tick."""
        due_at = self._last_maintenance_at + self.maintenance_interval_ms / 1000
        return max(0.0, due_at - monotonic())

    def _maintenance_time(self) -> object:
        """The time for one maintenance call, from the database clock.

        Maintenance writes shared due times and retention cutoffs, so a fast or slow host clock
        must not choose them. psycopg binds the text ``now``, and PostgreSQL resolves it at the
        start of the statement's autocommit transaction. asyncpg binds only a ``datetime`` to a
        ``timestamptz`` parameter, so that path reads the database time first.
        """
        if getattr(self._executor, "dialect", "psycopg") != "asyncpg":
            return _DATABASE_NOW
        return self._executor.rows(_STATEMENTS.database_time)[0]["now"]

    def _warn_slow_statement(self, statement: str, elapsed_ms: int) -> None:
        self._log_sink.emit(
            "WARN",
            "workhorse.worker.statement_slow",
            "Worker statement is still waiting after the stop budget",
            {
                "workhorse.worker.id": self.worker_id,
                "workhorse.worker.statement": statement,
                "workhorse.worker.elapsed_ms": elapsed_ms,
            },
        )

    def _run_maintenance_if_due(self) -> bool:
        """Run a due tick and offer the slow routines if they are due."""
        now_monotonic = monotonic()
        last_tick_at = self._last_maintenance_at
        if now_monotonic - last_tick_at < self.maintenance_interval_ms / 1000:
            return False
        last_routines_at = self._last_routine_offer_at
        routines_due = self._due_for_maintenance_routines(now_monotonic)
        # The first pass of a loop has no earlier run, so it records no drift.
        if last_tick_at != float("-inf"):
            _record_maintenance_drift(
                "tick", now_monotonic - last_tick_at, self.maintenance_interval_ms
            )
        if routines_due and last_routines_at != float("-inf"):
            _record_maintenance_drift(
                "background_routines",
                now_monotonic - last_routines_at,
                self.maintenance_routine_poll_ms,
            )
        with self._statement_watch.watch("maintenance"):
            self._run_due_maintenance(now_monotonic, routines_due)
        return True

    def _run_due_maintenance(self, now_monotonic: float, routines_due: bool) -> None:
        """Send the statements of one maintenance pass."""
        with (
            _start_span(
                "workhorse.maintenance",
                {"workhorse.maintenance.operation": "tick"},
            ) as maintenance_span,
            _start_span("workhorse.recovery", {}) as recovery_span,
        ):
            tick = self._executor.rows(_STATEMENTS.tick, (100, 100))
            total_rows = 0
            for row in tick:
                phase = str(row["phase"])
                rows_affected = int(cast(int, row["rows_affected"]))
                duration_ms = float(cast(int | float, row["duration_ms"]))
                skipped_lock = row["skipped_lock"] is True
                has_error = row["error"] is not None
                total_rows += rows_affected
                _record_maintenance(
                    "tick",
                    phase,
                    rows_affected,
                    duration_ms,
                    skipped_lock,
                    has_error,
                )
                if phase == "recover":
                    recovery_span.set_attribute("workhorse.recovery.skipped", skipped_lock)
                    if not skipped_lock and not has_error:
                        expired_leases = int(cast(int, row["expired_leases"]))
                        retried = int(cast(int, row["retried"]))
                        recovery_span.set_attribute(
                            "workhorse.recovery.rows_affected", rows_affected
                        )
                        recovery_span.set_attribute(
                            "workhorse.recovery.expired_leases", expired_leases
                        )
                        recovery_span.set_attribute("workhorse.recovery.retried", retried)
                        _record_recovery(
                            expired_leases,
                            retried,
                            row["retry_dimensions"],
                        )
                    if rows_affected > 0:
                        self._log_sink.emit(
                            "INFO",
                            "workhorse.leases.recovered",
                            "Expired leases recovered",
                            {
                                "workhorse.recovery.rows_affected": rows_affected,
                                "workhorse.recovery.expired_leases": int(
                                    cast(int, row["expired_leases"])
                                ),
                                "workhorse.recovery.retried": int(cast(int, row["retried"])),
                            },
                        )
                _log_maintenance_phase(
                    self._log_sink, "tick", phase, rows_affected, skipped_lock, has_error
                )
            slow_maintenance = []
            if routines_due:
                self._last_routine_offer_at = now_monotonic
                slow_maintenance = self._executor.rows(
                    _STATEMENTS.run_maintenance, (self._maintenance_time(),)
                )
            for row in slow_maintenance:
                phase = str(row["phase"])
                rows_affected = int(cast(int, row["rows_affected"]))
                duration_ms = float(cast(int | float, row["duration_ms"]))
                skipped_lock = row["skipped_lock"] is True
                has_error = row["error"] is not None
                total_rows += rows_affected
                # As in TypeScript, a routine phase has its own loop label.
                _record_maintenance(
                    "statistics_rollup" if phase.startswith("stat_") else "background_routines",
                    phase,
                    rows_affected,
                    duration_ms,
                    skipped_lock,
                    has_error,
                )
                _log_maintenance_phase(
                    self._log_sink,
                    "background_routines",
                    phase,
                    rows_affected,
                    skipped_lock,
                    has_error,
                )
            maintenance_span.set_attribute("workhorse.maintenance.rows_affected", total_rows)
        self._last_maintenance_at = now_monotonic
        if not self.schedule_namespaces:
            return
        fired_occurrences = self._executor.rows(
            _STATEMENTS.fire_due_schedules,
            (
                list(self.schedule_namespaces),
                None,
                self.schedule_catchup_limit,
                self.maintenance_interval_ms,
            ),
        )
        # The lag reads the host clock after the statement returns, as in TypeScript.
        now = datetime.now(UTC)
        for fired in fired_occurrences:
            occurrence = cast(datetime, fired["occurrence_at"])
            task_id = fired["task_id"]
            schedule_attributes = {
                "workhorse.schedule.namespace": str(fired["namespace"]),
                "workhorse.schedule.name": str(fired["schedule_name"]),
            }
            if task_id is None:
                self._log_sink.emit(
                    "DEBUG",
                    "workhorse.schedule.fire_replayed",
                    "Recurring schedule occurrence replayed",
                    schedule_attributes,
                )
            else:
                _record_schedule_fired(
                    str(fired["namespace"]),
                    str(fired["schedule_name"]),
                    (now - occurrence).total_seconds(),
                )
                self._log_sink.emit(
                    "INFO",
                    "workhorse.schedule.fired",
                    "Recurring schedule fired",
                    {**schedule_attributes, "workhorse.task.id": str(task_id)},
                )

    def _refresh_registration(
        self, *, force: bool = False, draining: bool = False, deadline: float | None = None
    ) -> None:
        """Refresh the registry row.

        The wait for the pool connection and for the whole statement ends at ``deadline``, or one
        connection budget after the refresh started without it, and never after the stop
        deadline. So a full pool or a stalled statement cannot hold the dispatch loop or a stop.
        With no time left, the refresh is skipped. A failed refresh is reported, and the next one
        retries.
        """
        if self.registry_interval_ms == 0:
            return
        start = monotonic()
        end = start + self._connection_budget_seconds if deadline is None else deadline
        with self._state_lock:
            stop_deadline = self._stop_deadline
        if stop_deadline is not None:
            end = min(end, stop_deadline)
        if end - start <= 0:
            return
        executor = self._executor_within(end - start)
        now = monotonic()
        if not force and now - self._last_registry_refresh_at < self.registry_interval_ms / 1_000:
            return
        self._last_registry_refresh_at = now
        with self._state_lock:
            active_slots = len(self._active_threads)
        parameters = (
            self.worker_id,
            self._instance_id,
            self._hostname,
            os.getpid(),
            list(self.queues),
            list(self.schedule_namespaces),
            self.concurrency,
            self.lease_ms,
            self.heartbeat_ms,
            self.poll_ms,
            self.maintenance_interval_ms,
            self.maintenance_routine_poll_ms,
            self.registry_interval_ms,
            active_slots,
            draining,
            _PROTOCOL_VERSION,
            _SDK_LANGUAGE,
            _WORKHORSE_VERSION,
            self._worker_name,
        )

        def send() -> list[_Row]:
            return list(executor.rows(_STATEMENTS.register_worker, parameters))

        try:
            row = _require_lifecycle_row(self._registration_rows(send, end))
            paused = row["paused"] is True
        except Exception as error:
            self._log_sink.emit(
                "INFO",
                "workhorse.worker.registration_failed",
                "Worker registration failed",
                {
                    "workhorse.worker.queues": self.queues,
                    "workhorse.worker.id": self.worker_id,
                    "error.type": error.__class__.__name__,
                },
            )
            self._reporter_failures.call(
                "on_registration_error", self._on_registration_error, error
            )
            return
        registration = (active_slots, draining, paused)
        with self._state_lock:
            changed = self._remotely_paused != paused
            self._remotely_paused = paused
            self._registered = True
            # An unchanged refresh writes no record (docs/architecture/telemetry.md).
            registration_changed = self._logged_registration != registration
            self._logged_registration = registration
        if registration_changed:
            self._log_sink.emit(
                "DEBUG",
                "workhorse.worker.registered",
                "Worker registration changed",
                {
                    "workhorse.worker.queues": self.queues,
                    "workhorse.worker.id": self.worker_id,
                    "workhorse.worker.concurrency": self.concurrency,
                    "workhorse.worker.active_slots": active_slots,
                    "workhorse.worker.draining": draining,
                    "workhorse.worker.paused": paused,
                },
            )
        if changed:
            self._log_sink.emit(
                "INFO",
                "workhorse.worker.paused" if paused else "workhorse.worker.resumed",
                "Worker paused remotely" if paused else "Worker resumed remotely",
                {"workhorse.worker.id": self.worker_id, "workhorse.worker.queues": self.queues},
            )
            self._wake_dispatcher()

    def _registration_rows(self, send: Callable[[], list[_Row]], end: float) -> list[_Row]:
        """Send one registration statement on its own thread, and wait for it until `end`.

        A registration statement that stalls must not hold the dispatch loop or a stop. `end` is
        never later than the stop deadline: it is at most one connection budget after the refresh
        started, and a stop that comes later fixes its deadline one budget after itself. One
        statement at most is in flight, so a refresh that finds the last one still running skips.
        """
        with self._state_lock:
            running = self._registration_call
            if running is not None and not running.done():
                raise TimeoutError("an earlier registration refresh still runs")
            # A failed call raises in this frame and its traceback keeps the frame, so a reference
            # to the earlier call here would keep every failed call before it reachable.
            running = None
            call: Future[list[_Row]] = Future()
            self._registration_call = call

        def run() -> None:
            try:
                call.set_result(send())
            except BaseException as error:
                call.set_exception(error)

        Thread(target=run, name="workhorse-registration", daemon=True).start()
        try:
            return call.result(max(0.0, end - monotonic()))
        except FutureTimeoutError:
            raise TimeoutError("the registration refresh did not finish by its deadline") from None

    def _deregister(self, *, deadline: float) -> None:
        """Remove the registry row of this run. The worker waits for it until ``deadline``.

        The delete runs after the last registration statement, if one still runs. That statement
        can commit after the stop deadline, and it would bring back the row of the stopped run.
        A statement that passed its deadline and then committed leaves ``_registered`` false, so
        any registration statement makes the delete run. ``deregister_worker_v2`` deletes the row
        only while it names the instance of this run, so a late call cannot delete the row of a
        later run.
        """
        with self._state_lock:
            registration = self._registration_call
        if not self._registered and registration is None:
            return
        self._registered = False
        worker_id = self.worker_id
        instance_id = self._instance_id

        def deregister() -> list[_Row]:
            if registration is not None:
                wait((registration,))
            # Nothing waits for a delete that starts after the deadline, so it gets one budget.
            remaining = deadline - monotonic()
            executor = self._executor_within(
                remaining if remaining > 0 else self._connection_budget_seconds
            )
            rows = executor.rows(_STATEMENTS.deregister_worker, (worker_id, instance_id))
            self._log_sink.emit(
                "DEBUG",
                "workhorse.worker.deregistered",
                "Worker deregistered",
                {
                    "workhorse.worker.id": worker_id,
                    "workhorse.worker.deregistered": _require_lifecycle_row(rows)["deregistered"]
                    is True,
                },
            )
            return rows

        with suppress(Exception):
            self._call_by(deadline, deregister, "deregistration")

    def _dispatch_wait_seconds(self, slots: _DispatchSlots) -> float:
        """Choose the wait after an empty claim from the live subscription state.

        The caller holds the state lock. Without a live subscription, the backoff restarts when
        the wait before had one, so the empty claims of the live period do not count.
        """
        listener = slots.listener
        listening = self._notification_listening.is_set() or (
            listener is not None and listener.is_listening()
        )
        if not listening and slots.listened_at_last_wait:
            slots.consecutive_empty_claims = min(slots.consecutive_empty_claims, 1)
        slots.listened_at_last_wait = listening
        wait_ms = (
            self._notification_poll_ms
            if listening
            else min(
                _MAX_EMPTY_POLL_MS,
                self.poll_ms * 2 ** max(0, slots.consecutive_empty_claims - 1),
            )
        )
        wait_ms = max(1, round(wait_ms * random.uniform(0.9, 1.1)))
        if self.registry_interval_ms > 0:
            wait_ms = min(wait_ms, self.registry_interval_ms)
        return wait_ms / 1000

    def _wake_from_notification(self) -> None:
        self._notification_wake.set()
        self._wake_dispatcher()

    def _set_notification_listening(self, listening: bool) -> None:
        if listening:
            self._notification_listening.set()
        else:
            self._notification_listening.clear()
        self._observe_notification_listening(listening)

    def _start_polling_monitor(self) -> None:
        with self._state_lock:
            self._polling_monitor_generation += 1
            generation = self._polling_monitor_generation
            self._polling_monitor_active = True
            self._polling_monitor_ever_listened = self._notification_listening.is_set()
            self._polling_monitor_warned = False
            self._polling_monitor_deadline = monotonic() + self._listener_startup_grace_seconds
            if self._polling_monitor_timer is not None:
                self._polling_monitor_timer.cancel()
                self._polling_monitor_timer = None
            if not self._polling_monitor_ever_listened:
                timer = Timer(
                    self._listener_startup_grace_seconds,
                    self._on_polling_grace_elapsed,
                    args=(generation,),
                )
                timer.daemon = True
                self._polling_monitor_timer = timer
                timer.start()

    def _stop_polling_monitor(self) -> None:
        with self._state_lock:
            self._polling_monitor_generation += 1
            self._polling_monitor_active = False
            if self._polling_monitor_timer is not None:
                self._polling_monitor_timer.cancel()
                self._polling_monitor_timer = None

    def _observe_notification_listening(self, listening: bool) -> None:
        should_warn = False
        with self._state_lock:
            if not self._polling_monitor_active or self._stopping:
                return
            if listening:
                self._polling_monitor_ever_listened = True
                self._polling_monitor_warned = False
                if self._polling_monitor_timer is not None:
                    self._polling_monitor_timer.cancel()
                    self._polling_monitor_timer = None
                return
            if not self._polling_monitor_warned and (
                self._polling_monitor_ever_listened or monotonic() >= self._polling_monitor_deadline
            ):
                self._polling_monitor_warned = True
                should_warn = True
        if should_warn:
            self._log_polling_only()

    def _on_polling_grace_elapsed(self, generation: int) -> None:
        should_warn = False
        with self._state_lock:
            if generation != self._polling_monitor_generation:
                return
            self._polling_monitor_timer = None
            if not self._polling_monitor_active or self._stopping:
                return
            if self._notification_listening.is_set():
                self._polling_monitor_ever_listened = True
                return
            if not self._polling_monitor_warned:
                self._polling_monitor_warned = True
                should_warn = True
        if should_warn:
            self._log_polling_only()

    def _start_notification_listener(
        self, hub: _PoolHub | None
    ) -> _NotificationSubscription | None:
        """Subscribe to the listener that every worker on the pool shares (ADR 0071, rule 1)."""
        if not self._listens or hub is None:
            return None
        listener = cast(_SharedTaskNotificationListener, hub.listener)
        return listener.subscribe(
            self.queues,
            self._wake_from_notification,
            self._notification_reporter(),
            self._set_notification_listening,
        )

    def _log_polling_only(self) -> None:
        """Warn that this run has no notification listener, so it finds new tasks by polling."""
        # The pool can change its size after the constructor, so the size is read now.
        size = _reported_pool_size(self._pool)
        self._log_sink.emit(
            "WARN",
            "workhorse.worker.polling_only",
            "Worker has no notification listener and dispatches by polling",
            {
                "workhorse.worker.queues": self.queues,
                "workhorse.worker.id": self.worker_id,
                "workhorse.worker.pool_max_size": (
                    size if isinstance(size, int) and not isinstance(size, bool) else "unknown"
                ),
            },
        )

    def _notification_reporter(self) -> Callable[[BaseException], None] | None:
        """``on_notification_error`` under the reporter isolation, for a listener subscription."""
        reporter = self._on_notification_error
        if reporter is None:
            return None
        return lambda error: self._reporter_failures.call("on_notification_error", reporter, error)

    def _admit_claimed_task(
        self, task: ClaimedTask, claim_sent_at: float, cohort: int | None
    ) -> Thread:
        """Give a claimed task a slot and its handler thread, which the caller starts.

        The caller holds the state lock, so the slot and the reservation it came from change
        together. The task joins cohort while that cohort has a free slot, and the roomiest cohort
        otherwise.
        """
        thread = Thread(
            target=self._run_claimed_task,
            args=(task, claim_sent_at),
            name=f"workhorse-handler-{task.id}",
        )
        self._unentered_threads[thread] = (current_thread(), task.id)
        # The dispatcher assigns this in claim order. A batch coordinator cannot read arrival
        # order off its own lock instead, because handler threads start concurrently and reach
        # that lock in scheduler order, not claim order.
        self._dispatch_order[task.id] = self._dispatch_sequence
        self._dispatch_sequence += 1
        self._active_threads.add(thread)
        slots = self._dispatch_slots
        if slots is not None:
            if cohort is None or slots.cohort_free(cohort) <= 0:
                cohort = slots.roomiest_cohort()
            slots.cohort_active[cohort] += 1
            slots.thread_cohorts[thread] = cohort
        return thread

    def _start_handler_threads(self, admitted: list[tuple[ClaimedTask, Thread]]) -> None:
        """Start the handler threads of admitted tasks, and release each thread that does not start.

        A thread that does not start never runs the finally of _run_claimed_task, so this releases
        its slot and its task in the same way, and the run fails with the error. The later threads
        still start: each holds the lease of its task, and a claimed task runs even when the run
        fails. The task of a thread that does not start keeps its lease until lease recovery.
        The report waits until every thread starts or is released, because the observer of the
        report can also fail to start a thread.
        """
        failure: Exception | None = None
        for _task, thread in admitted:
            try:
                thread.start()
            except Exception as error:
                self._release_unentered_thread(thread)
                with self._state_lock:
                    self._run_errors.append(error)
                    self._stopping = True
                if failure is None:
                    failure = error
        if failure is not None:
            self._report_fatal_error(failure)

    def _release_unentered_thread(self, thread: Thread) -> None:
        """Release an admitted handler thread unless it already entered _run_claimed_task."""
        with self._state_lock:
            entry = self._unentered_threads.pop(thread, None)
            if entry is not None:
                self._release_handler_thread_locked(thread, entry[1])
        self._wake.set()

    def _release_interrupted_admissions(self) -> None:
        """Release the handler threads that this thread admitted and that did not start.

        An interrupt such as KeyboardInterrupt can stop the dispatch after an admission, before or
        in Thread.start. The native thread sets its ident before Thread.start returns, so a thread
        without an ident was not started or is in its start. A thread that the start creates after
        the release finds no entry in _unentered_threads and returns before its handler runs. A
        thread with an ident runs its task, so the release does not touch it.
        """
        admitter = current_thread()
        with self._state_lock:
            for thread, (owner, task_id) in list(self._unentered_threads.items()):
                if owner is admitter and thread.ident is None:
                    del self._unentered_threads[thread]
                    self._release_handler_thread_locked(thread, task_id)
        self._wake.set()

    def _release_handler_thread(self, thread: Thread, task_id: str) -> None:
        """Remove a handler thread and its task from the dispatch state, and free its slot."""
        with self._state_lock:
            self._release_handler_thread_locked(thread, task_id)
        self._wake.set()

    def _release_handler_thread_locked(self, thread: Thread, task_id: str) -> None:
        self._active_threads.discard(thread)
        self._dispatch_order.pop(task_id, None)
        self._fast_task_ids.discard(task_id)
        slots = self._dispatch_slots
        if slots is not None:
            cohort = slots.thread_cohorts.pop(thread, None)
            if cohort is not None:
                slots.cohort_active[cohort] -= 1
                if slots.handed_over.pop(thread, None) is not None:
                    slots.cohort_handed_over[cohort] -= 1

    def _claim_order(self, task: ClaimedTask) -> int:
        with self._state_lock:
            return self._dispatch_order.get(task.id, self._dispatch_sequence)

    def _run_claimed_task(self, task: ClaimedTask, claim_sent_at: float) -> None:
        with self._state_lock:
            if self._unentered_threads.pop(current_thread(), None) is None:
                # The dispatcher released this thread after an interrupt in its start. The task
                # keeps its lease until lease recovery.
                return
        try:
            self._execute_claimed_task(task, claim_sent_at)
        except StaleLeaseError:
            # A lost lease ends this attempt only. Lease recovery already owns the task, and the
            # execution log records the lease_lost outcome, so the worker keeps claiming.
            pass
        except BaseException as error:
            with self._state_lock:
                self._run_errors.append(error)
                self._stopping = True
            self._report_fatal_error(error)
        finally:
            self._release_handler_thread(current_thread(), task.id)

    def _drain_active_threads(self) -> None:
        while True:
            with self._state_lock:
                active = list(self._active_threads)
            if not active:
                return
            for thread in active:
                # A fused completion admits a claimed task's thread under the state lock and
                # starts it after releasing the lock, so the drain can see it before it starts.
                # A thread leaves _unentered_threads when it enters _run_claimed_task, after its
                # start, or when the dispatcher releases it. A released thread can be in its start
                # and cannot join yet, and it does not run its task, so the drain does not wait.
                while True:
                    with self._state_lock:
                        if thread not in self._unentered_threads:
                            break
                    sleep(0.001)
                if thread.is_alive():
                    thread.join()

    def _execute_claimed_task(self, task: ClaimedTask, claim_sent_at: float) -> None:
        arbiter = _AttemptOutcomeArbiter()
        span_outcome = {"value": "unknown"}
        span_errors: list[str] = []
        started_at = monotonic()
        attributes = {"workhorse.queue.name": task.queue, **_task_span_attributes(task)}
        with _start_span(
            "workhorse.handler",
            attributes,
            trace_context=task.trace_context,
            consumer=True,
            marks_errors=False,
        ) as handler_span:
            self._log_sink.emit(
                "DEBUG",
                "workhorse.handler.started",
                "Task handler started",
                {**attributes, "workhorse.worker.id": self.worker_id},
            )
            raised: BaseException | None = None
            try:
                self._execute_claimed_task_within_span(
                    task, claim_sent_at, arbiter, span_outcome, span_errors
                )
            except BaseException as error:
                raised = error
                raise
            finally:
                duration_ms = (monotonic() - started_at) * 1_000
                outcome = _telemetry_outcome(arbiter.outcome)
                handler_outcome = (
                    span_outcome["value"]
                    if span_outcome["value"] != "unknown"
                    else _handler_span_outcome(arbiter.outcome)
                )
                # A heartbeat submits a cancellation before acknowledge_cancel_v1 runs. Each
                # settlement raises if that acknowledgement fails or PostgreSQL refuses it. The
                # attempt then settled nothing, so its outcome is unknown, as in TypeScript. The
                # span gets canceled only after PostgreSQL accepts. A refusal is a lost lease, so
                # the span gets stale.
                if outcome == "canceled" and raised is not None:
                    outcome = "unknown"
                    handler_outcome = "stale" if isinstance(raised, StaleLeaseError) else "unknown"
                handler_span.set_attribute("workhorse.handler.outcome", handler_outcome)
                # As in TypeScript, the handler error comes first, because the worker records it
                # before fail_v1. A failed statement comes after it. A lost lease is an outcome of
                # the attempt, not an error of the span.
                if span_errors:
                    _record_span_error(handler_span, span_errors[0])
                if raised is not None and not isinstance(raised, StaleLeaseError):
                    _record_span_error(handler_span, raised.__class__.__name__)
                _record_handler_execution(task, outcome, duration_ms)
                # As in TypeScript, the execution record comes first, at the settlement, and
                # handler.finished comes last. An attempt whose settlement failed has no outcome.
                # TypeScript writes no execution record for it, so this worker writes none.
                if outcome != "unknown":
                    self._log_sink.emit(
                        "INFO",
                        "workhorse.task.execution_finished",
                        "Task execution finished",
                        {
                            **attributes,
                            "workhorse.worker.id": self.worker_id,
                            "workhorse.handler.outcome": outcome,
                        },
                    )
                self._log_sink.emit(
                    "DEBUG",
                    "workhorse.handler.finished",
                    "Task handler finished",
                    {
                        **attributes,
                        "workhorse.worker.id": self.worker_id,
                        "workhorse.handler.duration_ms": duration_ms,
                    },
                )

    def _execute_claimed_task_within_span(
        self,
        task: ClaimedTask,
        claim_sent_at: float,
        arbiter: _AttemptOutcomeArbiter,
        span_outcome: dict[str, str],
        span_errors: list[str],
    ) -> None:
        handler = self._handlers.get(task.type)
        if handler is None:
            try:
                release_outcome, release_status = self._release_owned_task(task)
            except StaleLeaseError:
                # The worker settled nothing, so the attempt reports the lost lease.
                arbiter.submit("lease_expired")
                raise
            span_outcome["value"] = release_status
            arbiter.submit(release_outcome)
            return
        heartbeat_stop = Event()
        heartbeat_error: list[BaseException] = []
        cancellation = CancellationToken()
        handler_parent_context = _current_context()

        def deliver_status(status: object) -> bool:
            outcome = _outcome_for_status(status, neutral=frozenset({"accepted"}))
            if outcome is None:
                return False
            arbiter.submit(outcome)
            if outcome == "cancelled":
                cancellation._cancel(CancellationRequestedError(task.id))
            elif outcome == "deadline_exceeded":
                cancellation._cancel(DeadlineExceededError(task.id))
            elif outcome == "attempt_timeout":
                cancellation._cancel(ExecutionTimeoutError(task.id, task.attempt))
            else:
                cancellation._cancel(StaleLeaseError(task.id))
            return True

        # The lease watchdog ends this attempt once its last accepted renewal is a full lease old.
        # By then a peer may own the task, so the handler must stop even though no round rejected
        # it. It measures from when a request left, so a slow answer shortens the watchdog instead
        # of overrunning the lease PostgreSQL granted.
        # The heartbeat thread and the watchdog both close the window under renewal_lock, so a
        # late accepted answer cannot open a window that the watchdog found ended.
        renewal_lock = Lock()
        renewed_at = claim_sent_at
        lease_closed = False

        def close_ended_lease() -> bool | None:
            """Close the window if it ended. True if this call closed it, False if it was closed.

            None if the window is still open. The caller holds renewal_lock.
            """
            nonlocal lease_closed
            if lease_closed:
                return False
            if monotonic() < renewed_at + self.lease_ms / 1000:
                return None
            lease_closed = True
            return True

        def renew_lease(sent_at: float) -> bool:
            nonlocal renewed_at
            with renewal_lock:
                closed = close_ended_lease()
                if closed is None:
                    renewed_at = max(renewed_at, sent_at)
                    return True
            # An answer that arrives after the window ended does not renew it. It ends the attempt
            # as the watchdog does. The heartbeat thread calls this, and the end waits for the
            # settlement lock, so it runs on its own thread.
            if closed:
                Thread(
                    target=expire_lease_locally,
                    name=f"workhorse-lease-end-{task.id}",
                    daemon=True,
                ).start()
            return False

        def lease_deadline() -> float:
            with renewal_lock:
                return renewed_at + self.lease_ms / 1000

        # The heartbeat thread and the expiration thread can both ask PostgreSQL to settle this
        # attempt. Whichever asks second finds no active row and reads stale, and so does any round
        # that lands after the settlement. They take turns, so a stale answer caused by this
        # attempt's own settlement arrives after its outcome and cannot replace it.
        settlement_lock = Lock()
        # Renewal outlives the handler: result validation and the fenced final write can wait on
        # the executor past a whole lease, and a lapsed lease would hand the finished task to
        # recovery. Once the handler has returned, a refused renewal, a lapsed watchdog, or an
        # expiry only stops renewing. The fenced settlement then meets the same verdict in
        # PostgreSQL and reconciles it, so the attempt still ends with one transition.
        handler_running = True

        def handler_returned() -> None:
            nonlocal handler_running
            with settlement_lock:
                handler_running = False

        def settle_expiration() -> object:
            status = self._expire_owned_task(task, handler_parent_context)
            if status != "not_due":
                deliver_status(status)
            return status

        def settle_heartbeat_status(status: object) -> None:
            # The heartbeat thread sends only rejections here, on a settlement thread.
            with settlement_lock:
                if not handler_running:
                    unregister_heartbeat()
                    return
                if status in {"deadline_exceeded", "timeout_exceeded"}:
                    try:
                        settled = settle_expiration()
                    except Exception as error:
                        # A failed request does not confirm the expiry, and it is not an error of
                        # the other leases of the round. The handler keeps running. The next round
                        # and the expiry watch ask again (SM-1934).
                        self._log_expiration_request_failure(task, error)
                        return
                    if settled != "not_due":
                        # PostgreSQL settled the expiry. No later round can renew this lease.
                        unregister_heartbeat()
                    return
                if deliver_status(status):
                    # A stale lease or a cancel request is permanent. No later round can renew
                    # the lease, so the rounds stop sending it.
                    unregister_heartbeat()

        def expire_lease_locally() -> None:
            with settlement_lock:
                unregister_heartbeat()
                if not handler_running:
                    return
                arbiter.submit("lease_expired")
            cancellation._cancel(StaleLeaseError(task.id))

        def watch_expiration() -> None:
            expiration_due = _expiration_due(_earliest_expiration(task))
            expiration_retry_at: float | None = None
            expiration_retry = _EXPIRATION_RETRY_SECONDS
            while True:
                expiration_delay = _expiration_delay(expiration_due, expiration_retry_at)
                lease_delay = lease_deadline() - monotonic()
                if expiration_delay is None or lease_delay < expiration_delay:
                    if lease_delay > 0:
                        if heartbeat_stop.wait(lease_delay):
                            return
                        # An accepted round may have moved the deadline while this thread waited.
                        continue
                    with renewal_lock:
                        closed = close_ended_lease()
                    if closed is None:
                        # An accepted round moved the deadline after this thread read it.
                        continue
                    if closed:
                        expire_lease_locally()
                    return
                wait_seconds = max(0.0, expiration_delay)
                if heartbeat_stop.wait(wait_seconds):
                    return
                try:
                    with settlement_lock:
                        if not handler_running:
                            unregister_heartbeat()
                            return
                        try:
                            status = settle_expiration()
                        except Exception as error:
                            # A failed request does not confirm the expiry. The handler keeps
                            # running, and the watch asks again with the not_due backoff. The lease
                            # watchdog still ends an attempt that nobody renews (SM-1934).
                            self._log_expiration_request_failure(task, error)
                            status = "not_due"
                    if status == "not_due":
                        expiration_retry_at = monotonic() + expiration_retry
                        expiration_retry = min(expiration_retry * 2, _EXPIRATION_RETRY_MAX_SECONDS)
                        continue
                    return
                except BaseException as error:
                    heartbeat_error.append(error)
                    cancellation._cancel(error)
                    return

        unregister_heartbeat = self._register_heartbeat(
            task,
            settle_heartbeat_status,
            renew_lease,
            lease_deadline,
            cancellation,
            heartbeat_error,
        )
        expiration_thread = Thread(target=watch_expiration, name=f"workhorse-expiration-{task.id}")
        expiration_thread.start()
        with self._state_lock:
            # Keyed by the attempt, so a later attempt of the same task keeps its own entry.
            self._active_attempts[(task.id, task.fence_token)] = (cancellation, arbiter)
            shutdown_aborted = self._shutdown_aborted
        if shutdown_aborted:
            cancellation._cancel(_WorkerShutdownError(task.id))
        try:
            self._run_supervised_attempt(
                task,
                handler,
                arbiter,
                cancellation,
                heartbeat_error,
                handler_returned,
                span_outcome,
                span_errors,
            )
        finally:
            # The one place this attempt leaves supervision, on every path: a written settlement,
            # an error, a BaseException such as SystemExit, cancellation, expiry, or an accepted
            # durable suspension. Joining the non-daemon expiration thread lets the process exit.
            with self._state_lock:
                self._active_attempts.pop((task.id, task.fence_token), None)
            unregister_heartbeat()
            heartbeat_stop.set()
            expiration_thread.join()

    def _run_supervised_attempt(
        self,
        task: ClaimedTask,
        handler: Handler,
        arbiter: _AttemptOutcomeArbiter,
        cancellation: CancellationToken,
        heartbeat_error: list[BaseException],
        handler_returned: Callable[[], None],
        span_outcome: dict[str, str],
        span_errors: list[str],
    ) -> None:
        """Run the handler and write the attempt's final transition while its lease renews.

        The caller owns heartbeat supervision and releases it once this returns or raises.
        """
        with self._state_lock:
            fast_tier = task.id in self._fast_task_ids
        durability = _HandlerDurability(
            self._executor,
            task,
            self.worker_id,
            cancellation,
            arbiter,
            fast_tier,
            self._child_payload_validators,
            self._task_groups,
            self._log_sink,
            permit_executor=self._permit_executor,
        )

        def finish_ownership_lifecycle(
            cause: Exception | None = None, *, suspended: bool = False
        ) -> bool:
            handler_returned()
            if not suspended and (
                durability.permits.scheduled
                or arbiter.outcome in {"completed", "suspended_for_wait", "suspended_for_child"}
            ):
                self._log_signal_swallowed(task, arbiter.outcome)
            if self._finish_lifecycle_outcome(task, arbiter.outcome):
                return True
            if heartbeat_error:
                if cause is None:
                    raise heartbeat_error[0]
                raise heartbeat_error[0] from cause
            return False

        stopped_at_return = False
        try:
            try:
                result = handler(task.payload, durability.context())
            finally:
                stopped_at_return = self._take_shutdown_at_return(cancellation)
                durability.permits.close()
            if durability.permits.failure is not None:
                raise durability.permits.failure
            self._validate_result_contract(task, result)
            encoded_result = _encode_result(task.type, result, task.result_max_bytes)
        except _DurableWaitSuspension:
            if finish_ownership_lifecycle(suspended=True):
                return
            raise RuntimeError("Durable wait suspension was not accepted by the arbiter") from None
        except Exception as error:
            if finish_ownership_lifecycle(error):
                return
            if stopped_at_return:
                # The process runner stopped the handler at the end of its shutdown grace. The stop
                # is not a failure of the task, so the worker gives it back and its attempt stays.
                # The abort decides this, not the error, but only if it came before the handler
                # returned (ADR 0117).
                self._release_after_shutdown(task, arbiter, span_outcome)
                return
            # As in TypeScript, the span records the handler error before fail_v1, so it keeps the
            # error also when PostgreSQL then reports a lost lease or the write fails.
            span_errors.append(
                _REDACTED_ERROR_NAME if task.redact_error_details else type(error).__name__
            )
            try:
                failure_outcome, failure_state = self._settle_failure(task, error)
            except StaleLeaseError:
                # The worker settled nothing, so the attempt reports the lost lease.
                arbiter.submit("lease_expired")
                raise
            span_outcome["value"] = failure_state
            arbiter.submit(failure_outcome)
            return
        if finish_ownership_lifecycle():
            return
        # After the shutdown abort, the completion goes alone through complete_v1, as Go
        # settleAfterShutdown does. A batched completion could wait behind a statement in flight.
        stopped_for_shutdown = self._stopped_for_shutdown(cancellation)
        try:
            with _start_span("workhorse.complete", _task_span_attributes(task)) as completion_span:
                accepted = (
                    self._complete_fast_task(task, encoded_result)
                    if fast_tier and not stopped_for_shutdown
                    else _require_lifecycle_row(
                        _fenced_write_rows(
                            self._executor,
                            _STATEMENTS.complete,
                            (task.id, self.worker_id, task.fence_token, encoded_result),
                        )
                    )["accepted"]
                )
                completion_span.set_attribute("workhorse.complete.accepted", accepted is True)
                # A completion is a debug record, so a successful task gives one info record:
                # workhorse.task.execution_finished (ADR 0131 section 6). A rejection stays info.
                self._log_sink.emit(
                    "DEBUG" if accepted is True else "INFO",
                    "workhorse.task.completed"
                    if accepted is True
                    else "workhorse.task.completion_rejected",
                    "Task completed" if accepted is True else "Stale task completion rejected",
                    {
                        **_task_span_attributes(task),
                        "workhorse.queue.name": task.queue,
                        "workhorse.complete.accepted": accepted is True,
                        "workhorse.worker.id": self.worker_id,
                    },
                )
        except Exception as error:
            if stopped_for_shutdown:
                # As after a failed release, lease recovery settles the task, and the run raises.
                self._log_shutdown_settlement_failure(task, error)
            raise
        if accepted is not True:
            try:
                self._reconcile_rejected_completion(task, arbiter)
            except StaleLeaseError:
                # A lost lease is not a failed write, so the worker does not log it (SM-2074).
                raise
            except Exception as error:
                if stopped_for_shutdown:
                    # A failed statement of the reconciliation is a failed settlement after the
                    # shutdown abort, as a failed completion is (SM-2087).
                    self._log_shutdown_settlement_failure(task, error)
                raise
            return
        _record_completion(task)
        arbiter.submit("completed")

    def _reconcile_rejected_completion(
        self, task: ClaimedTask, arbiter: _AttemptOutcomeArbiter
    ) -> None:
        """Settle the boundary that made PostgreSQL refuse this attempt's completion.

        A completion refuses a requested cancellation, a due deadline, or a due attempt timeout
        without writing it. Once the handler has returned, renewal no longer settles them, so the
        attempt settles them here under its own fence instead of leaving the task to recovery. Only
        a lost lease remains an error.
        """
        try:
            outcome, _status = self._settle_refusal(task)
        except StaleLeaseError:
            arbiter.submit("lease_expired")
            raise
        arbiter.submit(outcome)

    def _settle_refusal(self, task: ClaimedTask) -> tuple[_AttemptOutcome, str]:
        """Settle the cause of a fenced write that PostgreSQL refused, under the attempt's fence.

        expire_owned_v1 does not read expires_at, so a due deadline or attempt timeout settles also
        after the lease lapsed (SM-1884). A requested cancellation settles when
        acknowledge_cancel_v1 accepts it. Returns the outcome and the handler span outcome. Any
        other answer raises StaleLeaseError.
        """
        status = self._expire_owned_task(task, _current_context())
        outcome = _outcome_for_status(status, neutral=frozenset({"not_due"}))
        if outcome == "cancelled" and self._acknowledge_cancel(task):
            return outcome, "canceled"
        if outcome == "deadline_exceeded" or outcome == "attempt_timeout":
            return outcome, str(status)
        raise StaleLeaseError(task.id)

    def _finish_lifecycle_outcome(self, task: ClaimedTask, outcome: _AttemptOutcome | None) -> bool:
        if outcome in {"completed", "suspended_for_wait", "suspended_for_child"}:
            return True
        if outcome == "cancelled":
            if not self._acknowledge_cancel(task):
                raise StaleLeaseError(task.id)
            return True
        if outcome in {"deadline_exceeded", "attempt_timeout"}:
            return True
        if outcome == "lease_expired":
            raise StaleLeaseError(task.id)
        return False

    def _acknowledge_cancel(self, task: ClaimedTask) -> bool:
        accepted = (
            _require_lifecycle_row(
                _fenced_write_rows(
                    self._executor,
                    _STATEMENTS.acknowledge_cancel,
                    (task.id, self.worker_id, task.fence_token),
                )
            )["accepted"]
            is True
        )
        self._log_sink.emit(
            "INFO",
            "workhorse.task.cancellation_acknowledged",
            "Task cancellation acknowledged",
            {
                **_task_span_attributes(task),
                "workhorse.queue.name": task.queue,
                "workhorse.cancel.accepted": accepted,
                "workhorse.worker.id": self.worker_id,
            },
        )
        return accepted

    def _release_owned_task(self, task: ClaimedTask) -> tuple[_AttemptOutcome, str]:
        """Give back a claim whose task type this worker has no handler for.

        A claim carries no task-type filter, so a worker can hold a task it cannot run. The attempt
        belongs to whichever worker reaches the handler, so PostgreSQL returns the task to its queue
        with its attempt untouched rather than charging this worker's refusal to it. During a
        rolling deployment that is what keeps the old release from retrying away the new one's task
        types.
        """
        attributes = {
            **_task_span_attributes(task),
            "workhorse.queue.name": task.queue,
            "workhorse.worker.id": self.worker_id,
        }
        self._log_sink.emit(
            "WARN",
            "workhorse.handler.missing",
            "No handler registered for the claimed task type",
            attributes,
        )
        return self._release_owned(task, attributes)

    def _release_after_shutdown(
        self,
        task: ClaimedTask,
        arbiter: _AttemptOutcomeArbiter,
        span_outcome: dict[str, str],
    ) -> None:
        """Release the task of a handler that the shutdown abort ended, as Go settleAfterShutdown.

        If the release fails, the worker logs the failure and raises it, so the run raises, as in
        every SDK (SM-2073). Lease recovery settles the task.
        """
        attributes = {
            **_task_span_attributes(task),
            "workhorse.queue.name": task.queue,
            "workhorse.worker.id": self.worker_id,
        }
        try:
            outcome, status = self._release_owned(task, attributes)
        except StaleLeaseError:
            # A lost lease is not a failed write, so the worker does not log it (SM-2074). The
            # worker settled nothing, so the attempt reports the lost lease.
            arbiter.submit("lease_expired")
            raise
        except Exception as error:
            self._log_shutdown_settlement_failure(task, error)
            raise
        span_outcome["value"] = status
        arbiter.submit(outcome)

    def _mark_shutdown_at_return(self, cancellation: CancellationToken) -> None:
        """Record whether the shutdown abort came before the handler returned.

        Only the first record of an attempt counts.
        """
        stopped = self._stopped_for_shutdown(cancellation)
        with self._state_lock:
            self._shutdown_at_return.setdefault(id(cancellation), stopped)

    def _take_shutdown_at_return(self, cancellation: CancellationToken) -> bool:
        """Record the return of the handler, and give the first record of its attempt."""
        self._mark_shutdown_at_return(cancellation)
        with self._state_lock:
            return self._shutdown_at_return.pop(id(cancellation), False)

    def _stopped_for_shutdown(self, cancellation: CancellationToken) -> bool:
        """Whether the shutdown abort of the process runner ended this handler.

        The runner sets the worker flag before it cancels the first token. A batch callback can
        wake at one token and raise before the other tokens of its batch are cancelled, so a member
        whose token is still live reads the flag.
        """
        if cancellation.cancelled:
            return isinstance(cancellation.reason, _WorkerShutdownError)
        with self._state_lock:
            return self._shutdown_aborted

    def _log_signal_swallowed(self, task: ClaimedTask, outcome: _AttemptOutcome | None) -> None:
        """A handler caught the suspension of a durable call and then returned or raised.

        The task still suspends. The record carries no part of the value or the error.
        """
        self._log_sink.emit(
            "WARN",
            "workhorse.handler.signal_swallowed",
            "Task handler swallowed its abort signal",
            {
                **_task_span_attributes(task),
                "workhorse.queue.name": task.queue,
                "workhorse.worker.id": self.worker_id,
                "workhorse.handler.outcome": "succeeded" if outcome == "completed" else "suspended",
            },
        )

    def _log_expiration_request_failure(self, task: ClaimedTask, error: Exception) -> None:
        """An expiry request failed while the handler runs. The worker asks again."""
        self._log_sink.emit(
            "WARN",
            "workhorse.worker.expiration_request_failed",
            "Ownership expiration request failed; the worker asks again",
            {
                **_task_span_attributes(task),
                "workhorse.queue.name": task.queue,
                "workhorse.worker.id": self.worker_id,
                "error.type": type(error).__name__,
            },
        )

    def _log_shutdown_settlement_failure(self, task: ClaimedTask, error: Exception) -> None:
        """A completion, its reconciliation, or a release after the shutdown abort failed.

        Lease recovery settles the task.
        """
        # The caller raises the error next, so the run ends with it.
        self._log_sink.emit(
            "WARN",
            "workhorse.worker.shutdown_settlement_failed",
            "Worker could not settle a task after the shutdown abort",
            {
                **_task_span_attributes(task),
                "workhorse.queue.name": task.queue,
                "workhorse.worker.id": self.worker_id,
                "error.type": type(error).__name__,
            },
        )

    def _release_owned(
        self, task: ClaimedTask, attributes: dict[str, Any]
    ) -> tuple[_AttemptOutcome, str]:
        """Give back an owned task through release_owned_v1 and read the verdict of PostgreSQL."""
        status = _require_lifecycle_row(
            _fenced_write_rows(
                self._executor,
                _STATEMENTS.release_owned,
                (task.id, self.worker_id, task.fence_token),
            )
        )["status"]
        status_text = str(status)
        self._log_sink.emit(
            "INFO",
            "workhorse.task.release_processed",
            "Owned task release processed",
            {**attributes, "workhorse.release.status": status_text},
        )
        if status_text == "released":
            return "released", status_text
        # A boundary the database already passed cannot come back, so not_due never answers a
        # release; treating it as lease loss keeps this total without inventing a fifth outcome.
        outcome = _outcome_for_status(status, neutral=frozenset({"not_due"}))
        if outcome is None:
            return "lease_expired", status_text
        if outcome == "cancelled":
            if not self._acknowledge_cancel(task):
                raise StaleLeaseError(task.id)
            return "cancelled", status_text
        if outcome == "lease_expired":
            # A lease that lapsed under an unchanged fence can still settle a due boundary.
            return self._settle_refusal(task)
        return outcome, status_text

    def _settle_failure(self, task: ClaimedTask, error: Exception) -> tuple[_AttemptOutcome, str]:
        envelope = _error_envelope(error, task.redact_error_details)
        # As in TypeScript, the worker reads the retry delay before the retry span starts. Thus an
        # error of the retry delay marks only the handler span.
        delay: int | None
        if _durable_replay_conflict(error) is not None:
            delay = -1
        elif any(isinstance(cause, CheckpointPermitConfigurationError) for cause in _causes(error)):
            delay = None
        else:
            delay = self._retry_delay_override(task)
        with _start_span("workhorse.retry", _task_span_attributes(task)) as retry_span:
            state = _require_lifecycle_row(
                _fenced_write_rows(
                    self._executor,
                    _STATEMENTS.fail,
                    (task.id, self.worker_id, task.fence_token, json.dumps(envelope), delay),
                )
            )["state"]
            state_text = str(state)
            retry_span.set_attribute("workhorse.retry.outcome", state_text)
            _record_failure(task, state_text)
            self._log_sink.emit(
                "INFO",
                "workhorse.task.failure_processed",
                "Task attempt failure processed",
                {
                    **_task_span_attributes(task),
                    "workhorse.queue.name": task.queue,
                    "workhorse.attempt.outcome": state_text,
                    "workhorse.worker.id": self.worker_id,
                },
            )
        if state in {"ready", "scheduled"}:
            return "retry", state_text
        outcome = _outcome_for_status(
            state,
            neutral=frozenset({"ready", "scheduled", "failed"}),
        )
        if outcome is None:
            return "failed", state_text
        if outcome == "cancelled":
            if not self._acknowledge_cancel(task):
                raise StaleLeaseError(task.id) from error
            return "cancelled", state_text
        if outcome == "lease_expired":
            # A lease that lapsed under an unchanged fence can still settle a due boundary.
            try:
                return self._settle_refusal(task)
            except StaleLeaseError as stale:
                raise stale from error
        return outcome, state_text


def _log_maintenance_phase(
    log_sink: _WorkerLogSink,
    operation: str,
    phase: str,
    rows_affected: int,
    skipped_lock: bool,
    has_error: bool,
) -> None:
    """Log one maintenance phase that changed rows or returned an error, as TypeScript does."""
    if rows_affected == 0 and not has_error:
        return
    log_sink.emit(
        "INFO",
        "workhorse.maintenance.completed",
        "Maintenance phase completed",
        {
            "workhorse.maintenance.operation": operation,
            "workhorse.maintenance.phase": phase,
            "workhorse.maintenance.rows_affected": rows_affected,
            "workhorse.maintenance.skipped_lock": skipped_lock,
        },
    )


def _claimed_task(row: _Row, queue: str) -> ClaimedTask:
    return ClaimedTask(
        id=str(row["task_id"]),
        queue=queue,
        type=str(row["task_type"]),
        priority=int(cast(int, row["priority"])),
        payload=cast(Json, row["payload"]),
        contract_version=cast(str | None, row["contract_version"]),
        result_max_bytes=int(cast(int, row["result_max_bytes"])),
        redact_error_details=row["redact_error_details"] is True,
        trace_context=cast(Json, row["trace_context"]),
        attempt=int(cast(int, row["attempt"])),
        max_attempts=int(cast(int, row["max_attempts"])),
        retry_policy=cast(dict[str, Json] | None, row["retry_policy"]),
        deadline_at=cast(Any, row["deadline_at"]),
        execution_timeout_ms=(
            None
            if row["execution_timeout_ms"] is None
            else int(cast(int, row["execution_timeout_ms"]))
        ),
        attempt_timeout_at=cast(Any, row["attempt_timeout_at"]),
        fence_token=int(cast(int, row["fence_token"])),
        lease_expires_at=cast(Any, row["lease_expires_at"]),
    )


def _validate_batch_outcomes(
    type: str,
    outcomes: object,
    expected: int,
) -> list[BatchHandlerOutcome]:
    if isinstance(outcomes, (str, bytes)) or not isinstance(outcomes, Sequence):
        raise RuntimeError(f"Batch handler for {type} returned a non-sequence outcome value")
    if len(outcomes) != expected:
        raise RuntimeError(
            f"Batch handler for {type} returned {len(outcomes)} outcomes for {expected} tasks"
        )
    validated: list[BatchHandlerOutcome] = []
    for index, outcome in enumerate(outcomes):
        if not isinstance(outcome, Mapping):
            raise RuntimeError(
                f"Batch handler for {type} returned an invalid outcome at index {index}"
            )
        if outcome.get("status") == "succeeded" and "result" in outcome:
            validated.append(cast(BatchHandlerOutcome, outcome))
            continue
        if (
            outcome.get("status") == "failed"
            and "error" in outcome
            and isinstance(outcome["error"], Exception)
        ):
            validated.append(cast(BatchHandlerOutcome, outcome))
            continue
        raise RuntimeError(f"Batch handler for {type} returned an invalid outcome at index {index}")
    return validated


def _checkpoint_record(task_id: str, row: _Row, *, name: str | None = None) -> TaskCheckpoint:
    return TaskCheckpoint(
        task_id=task_id,
        name=name or str(row["checkpoint_name"]),
        value=cast(Json, row["checkpoint_value"]),
        attempt=int(cast(int, row["attempt"])),
        fence_token=int(cast(int, row["fence_token"])),
        worker_id=str(row["worker_id"]),
        created_at=cast(datetime, row["created_at"]),
        input_fingerprint=cast(str | None, row["input_fingerprint"]),
    )


def _progress_record(task_id: str, row: _Row) -> TaskProgress:
    return TaskProgress(
        task_id=task_id,
        value=cast(Json, row["progress_value"]),
        revision=int(cast(int | str, row["revision"])),
        attempt=int(cast(int, row["attempt"])),
        fence_token=int(cast(int | str, row["fence_token"])),
        worker_id=str(row["worker_id"]),
        created_at=cast(datetime, row["created_at"]),
        updated_at=cast(datetime, row["updated_at"]),
    )


def _wait_record(task_id: str, row: _Row, *, name: str | None = None) -> TaskWait:
    mode = str(row["mode"])
    if mode not in {"relative", "absolute"}:
        raise RuntimeError(f"Unexpected durable wait mode: {mode}")
    return TaskWait(
        task_id=task_id,
        name=name or str(row["wait_name"]),
        mode=cast(Literal["relative", "absolute"], mode),
        duration_ms=(
            None if row["duration_ms"] is None else int(cast(int | str, row["duration_ms"]))
        ),
        requested_wake_at=cast(datetime | None, row["requested_wake_at"]),
        wake_at=cast(datetime, row["wake_at"]),
        attempt=int(cast(int, row["attempt"])),
        fence_token=int(cast(int | str, row["fence_token"])),
        worker_id=str(row["worker_id"]),
        created_at=cast(datetime, row["created_at"]),
    )


def _psycopg_pool_heartbeat_executor_factory(
    pool: _PsycopgPool,
) -> Callable[[float | None], tuple[_SyncRowExecutor, Callable[[], None]]]:
    """Open heartbeat executors from `pool`. A timeout in seconds bounds the wait for each."""
    return _psycopg_heartbeat_acquire(lambda: pool)


def _psycopg_heartbeat_acquire(
    pool_ref: Callable[[], _PsycopgPool | None],
) -> Callable[[float | None], tuple[_SyncRowExecutor, Callable[[], None]]]:
    def open_heartbeat_executor(
        timeout: float | None = None,
    ) -> tuple[_SyncRowExecutor, Callable[[], None]]:
        connection = _pool_connection(_require_pool(pool_ref), timeout)
        if getattr(connection, "autocommit", False) is not True:
            connection.close()
            raise ValueError("Heartbeat connection must be in autocommit mode")
        # psycopg then parses each round statement in the cycle that runs it, inside the round's
        # server budgets (_ServerBoundedExecutor).
        executor = _SyncExecutor(cast(_PsycopgConnection, connection), prepare=False)
        return executor, connection.close

    return open_heartbeat_executor


def _pool_connection(pool: _PsycopgPool, timeout: float | None = None) -> _PoolConnectionLease:
    context = _psycopg_pool_connection(pool, timeout)
    connection = context.__enter__()
    return _PoolConnectionLease(context, connection)


def _psycopg_pool_hub(pool_ref: Callable[[], _PsycopgPool | None]) -> _PoolHub:
    """The hub of a psycopg pool: one listener thread and one heartbeat reservation."""

    def open_listener_connection() -> _SyncConnection:
        connection = _pool_connection(_require_pool(pool_ref), _LISTENER_ACQUIRE_SECONDS)
        if getattr(connection, "autocommit", False) is not True:
            connection.close()
            raise ValueError("Notification connection must be in autocommit mode")
        return cast(_SyncConnection, connection)

    return _PoolHub(
        _pool_label(pool_ref()),
        _SharedTaskNotificationListener(open_listener_connection),
        _HeartbeatReservation(_psycopg_heartbeat_acquire(pool_ref)),
    )


def _require_lifecycle_row(rows: list[_Row]) -> _Row:
    if len(rows) != 1:
        raise RuntimeError("PostgreSQL lifecycle transition did not return exactly one row")
    return rows[0]


def _wait_target(wake_at: datetime | None) -> tuple[str, object]:
    """The target of a durable wait, as schedule_wait_v2 compares it.

    The first relative duration fixes the wake time, and a later duration is ignored (ADR 0006), so
    every relative call is one target. A wake time counts to the millisecond, so two times in the
    same UTC millisecond are one target. A relative and an absolute call conflict.
    """
    if wake_at is None:
        return ("relative", None)
    utc = wake_at.astimezone(UTC)
    return ("wake_at", utc.replace(microsecond=utc.microsecond // 1000 * 1000))


def _outcome_for_status(status: object, *, neutral: frozenset[str]) -> _AttemptOutcome | None:
    if not isinstance(status, str):
        raise RuntimeError("PostgreSQL returned a non-string lifecycle status")
    if status in neutral:
        return None
    try:
        return _STATUS_OUTCOMES[status]
    except KeyError as error:
        raise RuntimeError(f"PostgreSQL returned unknown lifecycle status {status!r}") from error


_TELEMETRY_OUTCOMES: dict[_AttemptOutcome | None, _TaskExecutionOutcome] = {
    "completed": "succeeded",
    "failed": "failed",
    "retry": "retry",
    "lease_expired": "lease_lost",
    "released": "released",
    "deadline_exceeded": "deadline_exceeded",
    "attempt_timeout": "timeout",
    "cancelled": "canceled",
    "suspended_for_wait": "suspended",
    "suspended_for_child": "suspended",
    None: "unknown",
}

_HANDLER_SPAN_OUTCOMES: dict[_AttemptOutcome | None, str] = {
    "completed": "succeeded",
    "failed": "failed",
    "retry": "retry",
    "lease_expired": "stale",
    "deadline_exceeded": "deadline_exceeded",
    "attempt_timeout": "timeout_exceeded",
    "cancelled": "canceled",
    "suspended_for_wait": "suspended",
    "suspended_for_child": "suspended",
    None: "unknown",
}


def _telemetry_outcome(
    outcome: _AttemptOutcome | None,
) -> _TaskExecutionOutcome:
    return _TELEMETRY_OUTCOMES[outcome]


def _handler_span_outcome(outcome: _AttemptOutcome | None) -> str:
    return _HANDLER_SPAN_OUTCOMES[outcome]


def _earliest_expiration(task: ClaimedTask) -> datetime | None:
    candidates = [
        value for value in (task.deadline_at, task.attempt_timeout_at) if value is not None
    ]
    return min(candidates) if candidates else None


def _expiration_due(expiration_at: datetime | None) -> float | None:
    """The monotonic time of a database expiry, or None if the attempt has no expiry.

    The watch reads the wall clock only here, once, so a step of the wall clock does not move the
    first expiry request (SM-1869). A past expiry is due now.
    """
    if expiration_at is None:
        return None
    return monotonic() + max(0.0, (expiration_at - _wall_now()).total_seconds())


def _expiration_delay(expiration_due: float | None, retry_at: float | None) -> float | None:
    due = retry_at if retry_at is not None else expiration_due
    return None if due is None else due - monotonic()


def _wall_now() -> datetime:
    return datetime.now(UTC)


_NUMBER_EXPONENT = re.compile(r"\de[+-]")
_JSON_ESCAPE = re.compile(r"\\(?:u([0-9a-fA-F]{4})|.)", re.DOTALL)
_UNSTORABLE_ESCAPE_START = re.compile(r"\\u(?:0000|[dD])")
_UNSTORABLE_RESULT_FORMAT = (
    "{} result contains a NUL character or an unpaired surrogate,"
    " which PostgreSQL jsonb cannot store"
)


def _encode_result(task_type: str, result: object, max_bytes: int) -> str:
    """Encode a handler result, or raise before a completion statement can carry it.

    A non-finite number raises ValueError. So does a string or key that jsonb refuses: one holding
    NUL or an unpaired surrogate. A result that measures more than max_bytes as
    octet_length(result::jsonb::text) raises TaskValueSizeLimitError. Compact ASCII JSON at most
    half the limit, with no exponent, cannot exceed it, so only larger results are measured.
    """
    encoded = json.dumps(result, separators=(",", ":"), allow_nan=False)
    if _has_unstorable_escape(encoded):
        raise ValueError(_UNSTORABLE_RESULT_FORMAT.format(task_type))
    if len(encoded) * 2 <= max_bytes and _NUMBER_EXPONENT.search(encoded) is None:
        return encoded
    actual_bytes = _jsonb_text_bytes(json.loads(encoded))
    if actual_bytes > max_bytes:
        raise TaskValueSizeLimitError(task_type, "result", actual_bytes, max_bytes)
    return encoded


def _has_unstorable_escape(encoded: str) -> bool:
    """Report a \\u escape in ASCII JSON that jsonb refuses: NUL, or a surrogate outside a pair.

    json.dumps escapes every non-ASCII character, so each string's code units appear as escapes.
    Ordinary text escapes no NUL and no surrogate, and every surrogate escape starts with \\ud, so
    only text holding \\u0000, \\ud or \\uD pays for the full scan.
    """
    if _UNSTORABLE_ESCAPE_START.search(encoded) is None:
        return False
    low_expected_at = -1
    for match in _JSON_ESCAPE.finditer(encoded):
        unit = None if match.group(1) is None else int(match.group(1), 16)
        if low_expected_at >= 0:
            if match.start() != low_expected_at or unit is None or not 0xDC00 <= unit <= 0xDFFF:
                return True
            low_expected_at = -1
        elif unit is not None:
            if unit == 0 or 0xDC00 <= unit <= 0xDFFF:
                return True
            if 0xD800 <= unit <= 0xDBFF:
                low_expected_at = match.end()
    return low_expected_at >= 0


# The most exceptions of a cause chain that the conflict check reads. A chain can be a cycle.
_MAX_CAUSE_DEPTH = 16


def _causes(error: BaseException) -> Iterator[BaseException]:
    """Follow the causes that a traceback shows, with a limit for cycles."""
    current: BaseException | None = error
    for _ in range(_MAX_CAUSE_DEPTH):
        if current is None:
            return
        yield current
        current = (
            current.__cause__
            if current.__cause__ is not None
            else None
            if current.__suppress_context__
            else current.__context__
        )


def _durable_replay_conflict(error: BaseException) -> BaseException | None:
    """The durable replay conflict (ADR 0098) or other terminal durable error in the chain, or None.

    The other terminal errors are an oversized checkpoint value (SM-1982) and each child limit and
    child result limit error (SM-2025).

    A handler can wrap a conflict in its own exception, explicitly with `raise ... from` or
    implicitly inside an `except` block. The conflict is terminal also then, as in Go and Rust, and
    the failure envelope records the name of the conflict. The chain follows the cause that a
    traceback shows.
    """
    for current in _causes(error):
        if isinstance(current, TaskActionError) and current.status in (
            "conflict",
            "input_conflict",
            "policy_conflict",
            "exhausted",
        ):
            return current
        if isinstance(
            current,
            (
                CheckpointConflictError,
                CheckpointPermitConflictError,
                WaitConflictError,
                ChildConflictError,
                HumanWaitConflictError,
                SignalReceiveConflictError,
                # Not a replay conflict, but terminal for the same reason: a retry runs the
                # operation of the checkpoint again and still cannot store its value (SM-1982).
                CheckpointValueSizeLimitError,
                # Terminal too: a retry replays the same child calls and gets the same refusal
                # (SM-2025).
                ChildLimitExceededError,
                ChildResultLimitExceededError,
            ),
        ):
            return current
    return None


def _error_envelope(error: Exception, redact_details: bool) -> Json:
    if redact_details:
        return {"name": _REDACTED_ERROR_NAME, "message": _REDACTED_ERROR_MESSAGE}
    # A wrapped durable replay conflict keeps its name. The message and stack stay the outer ones.
    conflict = _durable_replay_conflict(error)
    return _bounded_envelope(
        _storable_text(type(conflict if conflict is not None else error).__name__),
        _storable_text(str(error)),
        _storable_text("".join(traceback.format_exception(error))),
    )


# The UTF-8 byte limit of each envelope field, as protocol/v1/failures.json states it (SM-1983).
_ENVELOPE_NAME_MAX_BYTES = 1024
_ENVELOPE_MESSAGE_MAX_BYTES = 16384
_ENVELOPE_STACK_MAX_BYTES = 65536


def _bounded_envelope(name: str, message: str, stack: str) -> Json:
    """The envelope with each field cut to its limit, and ``truncated`` if a cut happened.

    bound_error_envelope_v1 applies the same cut, so fail_v2 does not change this envelope.
    """
    bounded = {
        "name": _utf8_prefix(name, _ENVELOPE_NAME_MAX_BYTES),
        "message": _utf8_prefix(message, _ENVELOPE_MESSAGE_MAX_BYTES),
        "stack": _utf8_prefix(stack, _ENVELOPE_STACK_MAX_BYTES),
    }
    envelope: dict[str, Json] = dict(bounded)
    if (bounded["name"], bounded["message"], bounded["stack"]) != (name, message, stack):
        envelope["truncated"] = True
    return envelope


def _utf8_prefix(text: str, max_bytes: int) -> str:
    """The longest prefix of `text` whose UTF-8 form has at most `max_bytes` bytes.

    The cut is at a code point boundary. `_storable_text` already replaced each surrogate, so the
    text encodes without an error.
    """
    if len(text) * 4 <= max_bytes:
        return text
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    # The input is valid UTF-8, so "ignore" drops only the bytes of the character that the cut split
    # in two.
    return encoded[:max_bytes].decode("utf-8", errors="ignore")


_UNSTORABLE_TEXT = re.compile("[\x00\ud800-\udfff]")
_SURROGATE_PAIR = re.compile("([\ud800-\udbff])([\udc00-\udfff])")


def _storable_text(text: str) -> str:
    """Return `text` with each NUL and each surrogate outside a pair replaced by U+FFFD.

    PostgreSQL jsonb stores neither, and a refused envelope would stop the worker instead of
    recording the handler's failure. The JVM and .NET workers apply the same rule. A Python string
    holds a surrogate pair as two code points, so this joins the pair into the one character that
    the pair encodes.
    """
    if _UNSTORABLE_TEXT.search(text) is None:
        return text
    joined = _SURROGATE_PAIR.sub(
        lambda pair: chr(0x10000 + ((ord(pair[1]) - 0xD800) << 10) + ord(pair[2]) - 0xDC00), text
    )
    return _UNSTORABLE_TEXT.sub("\ufffd", joined)


__all__ = ["BatchHandler", "Handler", "Worker"]
