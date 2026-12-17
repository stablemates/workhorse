from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime
from typing import TYPE_CHECKING, Any, Literal, NoReturn, cast, get_args

from ._compatibility import (
    assert_async_compatible as _assert_async_compatible,
    assert_sync_compatible as _assert_sync_compatible,
)
from ._drivers import (
    AsyncpgConnection as _AsyncpgConnection,
    AsyncpgExecutor as _AsyncpgExecutor,
    AsyncPsycopgConnection as _AsyncPsycopgConnection,
    AsyncPsycopgExecutor as _AsyncPsycopgExecutor,
    PsycopgConnection as _PsycopgConnection,
    Row as _Row,
    SyncExecutor as _SyncExecutor,
)
from ._protocol import _timestamp
from ._statements import (
    SQL_STATEMENTS as _SQL_STATEMENTS,
    STATEMENTS as _STATEMENTS,
    DriverStatement as _DriverStatement,
)
from ._task_groups import (
    CANCEL as _CANCEL_TASK_GROUP,
    GET as _GET_TASK_GROUP,
    LIST_DRIFT as _LIST_TASK_GROUP_DRIFT,
    LIST_EVENTS as _LIST_TASK_GROUP_EVENTS,
    LIST_MEMBERS as _LIST_TASK_GROUP_MEMBERS,
    REPAIR_DRIFT as _REPAIR_TASK_GROUP_DRIFT,
    drift_limit as _drift_limit,
    drifts as _drifts,
    event_parameters as _event_parameters,
    events as _events,
    member_page as _member_page,
    member_parameters as _member_parameters,
    member_probe_parameters as _member_probe_parameters,
    optional_task_group as _optional_task_group,
    repairs as _repairs,
)
from ._telemetry import emit_log as _emit_log, record_redrive as _record_redrive
from .errors import (
    NameSizeLimitError,
    PurgeIdempotencyConflictError,
    RedriveIdempotencyConflictError,
    _translate_database_error,
)
from .types import (
    Json,
    RetryPolicy,
    TaskCheckpoint,
    TaskGroup,
    TaskGroupDrift,
    TaskGroupEvent,
    TaskGroupMemberPage,
    TaskGroupRepair,
    TaskProgress,
    TaskState,
    TaskWait,
    TerminationStatus,
)

if TYPE_CHECKING:
    import psycopg

    _SyncConnection = psycopg.Connection[Any]
    _AsyncPsycopgConnectionInput = psycopg.AsyncConnection[Any]
else:
    _SyncConnection = _PsycopgConnection
    _AsyncPsycopgConnectionInput = _AsyncPsycopgConnection

_MAX_PAGE_SIZE = 1_000
_MAX_REDRIVE_BATCH_SIZE = 1_000
_DEFAULT_PAYLOAD_BYTES = 16_384
_MAX_PAYLOAD_BYTES = 1_048_576
_MAX_REDACT_KEYS = 50
_TASK_STATES = frozenset(
    {"blocked", "scheduled", "ready", "active", "succeeded", "failed", "canceled"}
)


def _catalogue_statement(name: str) -> _DriverStatement:
    psycopg, asyncpg = _SQL_STATEMENTS[name]
    return _DriverStatement(psycopg=psycopg, asyncpg=asyncpg)


_LIST_TASKS = _catalogue_statement("list_tasks")
_GET_TASK = _catalogue_statement("get_task")
_LIST_TIMELINE = _catalogue_statement("list_task_timeline")
_LIST_DEAD_LETTERS = _catalogue_statement("list_dead_letters")
_REDRIVE = _catalogue_statement("redrive")
_REDRIVE_MANY = _catalogue_statement("redrive_many")
_GET_CHECKPOINT = _catalogue_statement("get_checkpoint")
_LIST_CHECKPOINTS = _catalogue_statement("list_checkpoints")
_GET_PROGRESS = _catalogue_statement("get_progress")
_GET_WAIT = _catalogue_statement("get_wait")
_LIST_WAITS = _catalogue_statement("list_waits")
_LIST_SIGNAL_WAITS = _catalogue_statement("list_signal_waits")
_LIST_HUMAN_WAITS = _catalogue_statement("list_human_waits")
_LIST_WORKERS = _catalogue_statement("list_workers")
_SET_WORKER_PAUSED = _catalogue_statement("set_worker_paused")
_SET_QUEUE_PAUSED = _catalogue_statement("set_queue_paused")
_PURGE_QUEUE = _catalogue_statement("purge_queue")
_SET_QUEUE_TIER = _catalogue_statement("set_queue_tier")
_SET_QUEUE_HISTORY = _catalogue_statement("set_queue_history")
_SET_QUEUE_RETRY_POLICY = _catalogue_statement("set_queue_retry_policy")
_QUEUE_RETRY_POLICY = _catalogue_statement("queue_retry_policy")

QueueTier = Literal["fast", "full"]


@dataclass(frozen=True)
class AdminAudit:
    actor: str
    reason: str
    request_id: str


@dataclass(frozen=True)
class DeadLetterFilter:
    """The dead-letter filter of ``list_dead_letters`` and ``redrive_many``.

    ``finished_after`` and ``finished_before`` must be timezone-aware. A naive ``datetime`` raises
    ``ValueError`` before the SDK calls the SQL function.
    """

    queue: str | None = None
    type: str | None = None
    tags: tuple[str, ...] = ()
    error_name: str | None = None
    finished_after: datetime | None = None
    finished_before: datetime | None = None


@dataclass(frozen=True)
class DeadLetterCursor:
    finished_at: str
    task_id: str


@dataclass(frozen=True)
class DeadLetterQuery(DeadLetterFilter):
    limit: int = 100
    cursor: DeadLetterCursor | None = None


@dataclass(frozen=True)
class DeadLetter:
    task_id: str
    queue: str
    type: str
    concurrency_key: str | None
    priority: int
    payload: Json
    tags: tuple[str, ...]
    current_attempt: int
    max_attempts: int
    retry_policy: RetryPolicy | None
    deadline_at: datetime | None
    execution_timeout_ms: int | None
    error: Json
    finished_at: datetime
    redrive_count: int


@dataclass(frozen=True)
class DeadLetterPage:
    items: tuple[DeadLetter, ...]
    next_cursor: DeadLetterCursor | None


@dataclass(frozen=True)
class TaskListCursor:
    created_at: str
    task_id: str
    signature: str


@dataclass(frozen=True)
class TaskPayloadProjection:
    include: bool = False
    max_bytes: int = _DEFAULT_PAYLOAD_BYTES
    redact_keys: tuple[str, ...] = ()


@dataclass(frozen=True)
class TaskListQuery:
    """The task filter and page settings of ``list_tasks``.

    ``created_after`` and ``created_before`` must be timezone-aware. A naive ``datetime`` raises
    ``ValueError`` before the SDK calls the SQL function.
    """

    queue: str | None = None
    type: str | None = None
    states: tuple[TaskState, ...] = ()
    created_after: datetime | None = None
    created_before: datetime | None = None
    limit: int = 100
    cursor: TaskListCursor | None = None
    payload: TaskPayloadProjection = field(default_factory=TaskPayloadProjection)


@dataclass(frozen=True)
class DependencyPolicy:
    on_success: Literal["release", "cancel", "fail"]
    on_failure: Literal["release", "cancel", "fail"]
    on_cancellation: Literal["release", "cancel", "fail"]


@dataclass(frozen=True)
class TaskListItem:
    id: str
    queue: str
    type: str
    concurrency_key: str | None
    priority: int
    tags: tuple[str, ...]
    state: TaskState
    prerequisite_task_id: str | None
    prerequisite_task_ids: tuple[str, ...]
    dependency_policy: DependencyPolicy | None
    blocked_reason: Literal["prerequisite_pending"] | None
    parent_task_id: str | None
    child_task_ids: tuple[str, ...]
    current_attempt: int
    max_attempts: int
    retry_policy: RetryPolicy | None
    deadline_at: datetime | None
    execution_timeout_ms: int | None
    run_at: datetime
    cancel_requested_at: datetime | None
    cancel_requested_by: str | None
    cancel_reason: str | None
    created_at: datetime
    updated_at: datetime
    payload: Json
    payload_status: Literal["omitted", "included", "too_large"]
    payload_bytes: int | None


@dataclass(frozen=True)
class TaskListPage:
    items: tuple[TaskListItem, ...]
    next_cursor: TaskListCursor | None


@dataclass(frozen=True)
class TaskTimelineCursor:
    task_id: str
    occurred_at: str
    kind: Literal["event", "attempt"]
    record_id: str


@dataclass(frozen=True)
class TaskTimelineEvent:
    kind: Literal["event"]
    record_id: str
    priority: int
    attempt: int | None
    occurred_at: datetime
    event_type: str
    details: Json


@dataclass(frozen=True)
class TaskTimelineAttempt:
    kind: Literal["attempt"]
    record_id: str
    priority: int
    attempt: int
    occurred_at: datetime
    fence_token: int
    worker_id: str
    outcome: str
    started_at: datetime
    claimed_at: datetime
    finished_at: datetime
    error: Json


TaskTimelineEntry = TaskTimelineEvent | TaskTimelineAttempt


@dataclass(frozen=True)
class TaskTimelinePage:
    items: tuple[TaskTimelineEntry, ...]
    next_cursor: TaskTimelineCursor | None


@dataclass(frozen=True)
class TaskSnapshot:
    id: str
    queue: str
    type: str
    concurrency_key: str | None
    priority: int
    payload: Json
    contract_version: str | None
    tags: tuple[str, ...]
    state: TaskState
    prerequisite_task_id: str | None
    prerequisite_task_ids: tuple[str, ...]
    dependency_policy: DependencyPolicy | None
    blocked_reason: Literal["prerequisite_pending"] | None
    parent_task_id: str | None
    child_task_ids: tuple[str, ...]
    current_attempt: int
    max_attempts: int
    retry_policy: RetryPolicy | None
    deadline_at: datetime | None
    execution_timeout_ms: int | None
    fence_token: int
    run_at: datetime
    result: Json
    error: Json
    cancel_requested_at: datetime | None
    cancel_requested_by: str | None
    cancel_reason: str | None
    progress: TaskProgress | None
    created_at: datetime
    updated_at: datetime


@dataclass(frozen=True)
class RedriveResult:
    status: Literal["redriven", "replayed", "eligible", "not_found", "not_failed"]
    source_task_id: str
    target_task_id: str | None
    source_state: TaskState | None
    target_state: TaskState | None
    requested_at: datetime | None


@dataclass(frozen=True)
class BulkRedriveOptions:
    limit: int = 100
    dry_run: bool = False
    cursor: DeadLetterCursor | None = None


@dataclass(frozen=True)
class BulkRedrivePage:
    results: tuple[RedriveResult, ...]
    next_cursor: DeadLetterCursor | None


@dataclass(frozen=True)
class ExternalWaitCursor:
    created_at: str
    task_id: str
    name: str


@dataclass(frozen=True)
class ExternalWait:
    task_id: str
    queue: str
    task_type: str
    name: str
    attempt: int
    created_at: datetime
    deadline_at: datetime


@dataclass(frozen=True)
class HumanWait(ExternalWait):
    context: Json


@dataclass(frozen=True)
class ExternalWaitPage:
    items: tuple[ExternalWait, ...]
    next_cursor: ExternalWaitCursor | None


@dataclass(frozen=True)
class HumanWaitPage:
    items: tuple[HumanWait, ...]
    next_cursor: ExternalWaitCursor | None


@dataclass(frozen=True)
class QueueHistory:
    record_attempts: bool
    record_claims: bool


@dataclass(frozen=True)
class WorkerPauseResult:
    worker_id: str
    paused: bool
    paused_by: str | None
    reason: str | None
    paused_at: datetime | None
    last_heartbeat_at: datetime


@dataclass(frozen=True)
class WorkerRegistryEntry(WorkerPauseResult):
    instance_id: str
    hostname: str
    pid: int
    queues: tuple[str, ...]
    queue: str
    concurrency: int
    active_slots: int
    draining: bool
    started_at: datetime
    worker_name: str | None = None


class _AdminOperations:
    def _sync_rows(
        self, statement: _DriverStatement, parameters: tuple[object, ...] = ()
    ) -> list[_Row]:
        raise NotImplementedError

    async def _async_rows(
        self, statement: _DriverStatement, parameters: tuple[object, ...] = ()
    ) -> list[_Row]:
        raise NotImplementedError


class Admin(_AdminOperations):
    """Synchronous operator client over a caller-owned Psycopg connection."""

    def __init__(self, connection: _SyncConnection, default_queue: str = "default") -> None:
        self._executor = _SyncExecutor(cast(_PsycopgConnection, connection))
        self.default_queue = default_queue

    @classmethod
    def _from_executor(cls, executor: _SyncExecutor, default_queue: str = "default") -> Admin:
        instance = cls.__new__(cls)
        instance._executor = executor
        instance.default_queue = default_queue
        return instance

    def _sync_rows(
        self, statement: _DriverStatement, parameters: tuple[object, ...] = ()
    ) -> list[_Row]:
        return self._executor.rows(statement, parameters)

    def list_tasks(self, query: TaskListQuery | None = None) -> TaskListPage:
        _assert_sync_compatible(self._executor)
        value = _validate_task_query(query or TaskListQuery())
        return _task_page(self._sync_rows(_LIST_TASKS, _task_parameters(value)))

    def get_task(self, task_id: str) -> TaskSnapshot | None:
        _assert_sync_compatible(self._executor)
        rows = self._sync_rows(_GET_TASK, (task_id,))
        return None if not rows else _task_snapshot(rows[0])

    def get_task_timeline(
        self, task_id: str, *, limit: int = 100, cursor: TaskTimelineCursor | None = None
    ) -> TaskTimelinePage:
        _assert_sync_compatible(self._executor)
        return _timeline_page(
            task_id, self._sync_rows(_LIST_TIMELINE, _timeline_parameters(task_id, limit, cursor))
        )

    def list_dead_letters(self, query: DeadLetterQuery | None = None) -> DeadLetterPage:
        _assert_sync_compatible(self._executor)
        value = query or DeadLetterQuery()
        return _dead_letter_page(
            self._sync_rows(_LIST_DEAD_LETTERS, _dead_letter_parameters(value))
        )

    def terminate_task(self, task_id: str, audit: AdminAudit) -> TerminationStatus:
        """Cancel a full-tier task and fence late writes. This does not stop the process."""
        _validate_audit(audit)
        _assert_sync_compatible(self._executor)
        parameters = (task_id, audit.actor, audit.reason, audit.request_id)
        return _termination_status(self._sync_rows(_STATEMENTS.terminate_task, parameters))

    def redrive(self, source_task_id: str, audit: AdminAudit) -> RedriveResult:
        _assert_sync_compatible(self._executor)
        _validate_audit(audit)
        try:
            return _redriven(
                source_task_id,
                _one(
                    self._sync_rows(
                        _REDRIVE, (source_task_id, audit.actor, audit.reason, audit.request_id)
                    ),
                    "workhorse.redrive_v1",
                ),
            )
        except Exception as error:
            _raise_admin_error(error)

    def redrive_many(
        self,
        filter: DeadLetterFilter,
        audit: AdminAudit,
        options: BulkRedriveOptions | None = None,
    ) -> BulkRedrivePage:
        _assert_sync_compatible(self._executor)
        _validate_audit(audit)
        value = options or BulkRedriveOptions()
        try:
            return _bulk_redriven(
                self._sync_rows(_REDRIVE_MANY, _bulk_redrive_parameters(filter, audit, value)),
                value.dry_run,
            )
        except Exception as error:
            _raise_admin_error(error)

    def get_checkpoint(self, task_id: str, name: str) -> TaskCheckpoint | None:
        _assert_sync_compatible(self._executor)
        rows = self._sync_rows(_GET_CHECKPOINT, (task_id, name))
        return None if not rows else _checkpoint(rows[0])

    def list_checkpoints(self, task_id: str) -> tuple[TaskCheckpoint, ...]:
        _assert_sync_compatible(self._executor)
        return tuple(_checkpoint(row) for row in self._sync_rows(_LIST_CHECKPOINTS, (task_id,)))

    def get_progress(self, task_id: str) -> TaskProgress | None:
        _assert_sync_compatible(self._executor)
        rows = self._sync_rows(_GET_PROGRESS, (task_id,))
        return None if not rows else _progress(rows[0])

    def get_wait(self, task_id: str, name: str) -> TaskWait | None:
        _assert_sync_compatible(self._executor)
        rows = self._sync_rows(_GET_WAIT, (task_id, name))
        return None if not rows else _wait(rows[0])

    def list_waits(self, task_id: str) -> tuple[TaskWait, ...]:
        _assert_sync_compatible(self._executor)
        return tuple(_wait(row) for row in self._sync_rows(_LIST_WAITS, (task_id,)))

    def list_signal_waits(
        self, *, limit: int = 100, cursor: ExternalWaitCursor | None = None
    ) -> ExternalWaitPage:
        _assert_sync_compatible(self._executor)
        return _external_wait_page(
            self._sync_rows(_LIST_SIGNAL_WAITS, _wait_page_parameters(limit, cursor)), limit
        )

    def list_human_waits(
        self, *, limit: int = 100, cursor: ExternalWaitCursor | None = None
    ) -> HumanWaitPage:
        _assert_sync_compatible(self._executor)
        return _human_wait_page(
            self._sync_rows(_LIST_HUMAN_WAITS, _wait_page_parameters(limit, cursor)), limit
        )

    def list_workers(self) -> tuple[WorkerRegistryEntry, ...]:
        _assert_sync_compatible(self._executor)
        return tuple(_worker(row) for row in self._sync_rows(_LIST_WORKERS))

    def set_worker_paused(
        self, worker_id: str, paused: bool, audit: AdminAudit
    ) -> WorkerPauseResult | None:
        _assert_sync_compatible(self._executor)
        _validate_audit(audit)
        rows = self._sync_rows(
            _SET_WORKER_PAUSED, (worker_id, paused, audit.actor, audit.reason, audit.request_id)
        )
        return _worker_paused(worker_id, paused, rows)

    def pause_queue(self, queue_name: str, audit: AdminAudit) -> None:
        self._set_queue_paused(queue_name, True, audit)

    def resume_queue(self, queue_name: str, audit: AdminAudit) -> None:
        self._set_queue_paused(queue_name, False, audit)

    def _set_queue_paused(self, queue_name: str, paused: bool, audit: AdminAudit) -> None:
        _assert_sync_compatible(self._executor)
        _validate_audit(audit)
        self._sync_rows(
            _SET_QUEUE_PAUSED, (queue_name, paused, audit.actor, audit.reason, audit.request_id)
        )
        _log_queue_paused(queue_name, paused)

    def purge_queue(self, queue_name: str, audit: AdminAudit) -> int:
        """Purge the queue, and return how many tasks the purge deleted or canceled.

        The purge deletes the blocked, ready, and scheduled tasks of the queue. If a task outside
        the purge waits for a purged task, the purge cancels that task instead of a delete. The rule
        also applies to a wait through other purged tasks. The count includes the canceled tasks.

        Do not call it in a transaction that holds task row locks, for example after a cancel or an
        enqueue. Two purges run one after the other, so such a transaction can deadlock with another
        purge.
        """
        _assert_sync_compatible(self._executor)
        _validate_audit(audit)
        try:
            row = _one(
                self._sync_rows(
                    _PURGE_QUEUE, (queue_name, audit.actor, audit.reason, audit.request_id)
                ),
                "workhorse.purge_queue_v1",
            )
            return _purged(queue_name, int(cast(int | str, row["deleted_count"])))
        except Exception as error:
            _raise_admin_error(error)

    def set_queue_tier(self, queue_name: str, tier: QueueTier, audit: AdminAudit) -> QueueTier:
        _assert_sync_compatible(self._executor)
        _validate_tier(tier)
        _validate_audit(audit)
        try:
            row = _one(
                self._sync_rows(_SET_QUEUE_TIER, (queue_name, tier, audit.actor, audit.reason)),
                "workhorse.set_queue_tier_v1",
            )
            return _tier_set(queue_name, cast(QueueTier, row["tier"]))
        except Exception as error:
            _raise_admin_error(error)

    def set_queue_history(
        self,
        queue_name: str,
        *,
        record_attempts: bool | None = None,
        record_claims: bool | None = None,
    ) -> QueueHistory:
        _assert_sync_compatible(self._executor)
        try:
            row = _one(
                self._sync_rows(_SET_QUEUE_HISTORY, (queue_name, record_attempts, record_claims)),
                "workhorse.set_queue_history_v1",
            )
            return _queue_history(row)
        except Exception as error:
            _raise_admin_error(error)

    def set_queue_retry_policy(
        self, queue_name: str, policy: RetryPolicy | None, audit: AdminAudit
    ) -> RetryPolicy | None:
        """Set the default retry policy of a queue, or clear it with ``None``.

        An enqueue copies the default into each task of the queue that has no retry policy of its
        own. It copies the default that it sees when it reads the queue settings, so an enqueue in
        progress during a change can keep the earlier default. The result is the stored normalized
        policy. The audit's ``request_id`` is not recorded. An empty queue name is rejected before
        the statement.
        """
        _assert_sync_compatible(self._executor)
        _validate_queue_name(queue_name)
        _validate_audit(audit)
        try:
            row = _one(
                self._sync_rows(
                    _SET_QUEUE_RETRY_POLICY,
                    (queue_name, _policy_parameter(policy), audit.actor, audit.reason),
                ),
                "workhorse.set_queue_retry_policy_v1",
            )
            return _optional_policy(row)
        except Exception as error:
            _raise_admin_error(error)

    def get_queue_retry_policy(self, queue_name: str) -> RetryPolicy | None:
        """The default retry policy of a queue, or ``None`` when the queue has none.

        An empty queue name is rejected before the statement.
        """
        _assert_sync_compatible(self._executor)
        _validate_queue_name(queue_name)
        return _optional_policy(
            _one(
                self._sync_rows(_QUEUE_RETRY_POLICY, (queue_name,)),
                "workhorse.queue_retry_policy_v1",
            )
        )

    def get_task_group(self, group_id: str) -> TaskGroup | None:
        _assert_sync_compatible(self._executor)
        return _optional_task_group(self._sync_rows(_GET_TASK_GROUP, (group_id,)))

    def list_task_group_members(
        self, group_id: str, *, after: int = 0, limit: int = 100
    ) -> TaskGroupMemberPage:
        _assert_sync_compatible(self._executor)
        rows = self._sync_rows(_LIST_TASK_GROUP_MEMBERS, _member_parameters(group_id, after, limit))
        probe = _member_probe_parameters(group_id, rows, limit)
        return _member_page(
            rows, probe is not None and bool(self._sync_rows(_LIST_TASK_GROUP_MEMBERS, probe))
        )

    def list_task_group_events(
        self, group_id: str, *, limit: int = 1_000
    ) -> tuple[TaskGroupEvent, ...]:
        """Read the history of a group in time order: create, seal, cancel, finish, and repairs."""
        _assert_sync_compatible(self._executor)
        return _events(self._sync_rows(_LIST_TASK_GROUP_EVENTS, _event_parameters(group_id, limit)))

    def cancel_task_group(self, group_id: str, audit: AdminAudit) -> TaskGroup | None:
        """Seal an open group and cancel every member task that is not terminal.

        No task can join the group after this call, not even from a running member task. The
        canceled members count as not succeeded, so the group finishes as usual and ``on_finish``
        and ``on_failure`` run. A finished group stays unchanged. Returns None for an unknown group.
        """
        _assert_sync_compatible(self._executor)
        _validate_audit(audit)
        try:
            rows = self._sync_rows(
                _CANCEL_TASK_GROUP, (group_id, audit.actor, audit.reason, audit.request_id)
            )
        except Exception as error:
            _raise_admin_error(error)
        return _optional_task_group(rows)

    def list_task_group_drift(self, *, limit: int = 1_000) -> tuple[TaskGroupDrift, ...]:
        """List unfinished groups whose counters disagree with their member outcomes.

        It also lists sealed groups whose members are all finished. It writes nothing, so it is the
        dry run of ``repair_task_group_drift``.
        """
        _assert_sync_compatible(self._executor)
        return _drifts(self._sync_rows(_LIST_TASK_GROUP_DRIFT, (_drift_limit(limit),)))

    def repair_task_group_drift(
        self, audit: AdminAudit, *, limit: int = 1_000
    ) -> tuple[TaskGroupRepair, ...]:
        """Recount each drifted group from its member outcomes, and finish a sealed group with no
        pending member. The ``counter_repaired`` event of each repaired group records the audit.
        """
        _assert_sync_compatible(self._executor)
        _validate_audit(audit)
        value = _drift_limit(limit)
        return _repairs(
            self._sync_rows(
                _REPAIR_TASK_GROUP_DRIFT, (value, audit.actor, audit.reason, audit.request_id)
            )
        )


class AsyncAdmin(_AdminOperations):
    """Asynchronous operator client over a caller-owned Psycopg or asyncpg connection."""

    def __init__(
        self, executor: _AsyncPsycopgExecutor | _AsyncpgExecutor, default_queue: str = "default"
    ) -> None:
        self._executor = executor
        self.default_queue = default_queue

    @classmethod
    def from_psycopg(
        cls, connection: _AsyncPsycopgConnectionInput, default_queue: str = "default"
    ) -> AsyncAdmin:
        return cls(_AsyncPsycopgExecutor(cast(_AsyncPsycopgConnection, connection)), default_queue)

    @classmethod
    def from_asyncpg(
        cls, connection: _AsyncpgConnection, default_queue: str = "default"
    ) -> AsyncAdmin:
        return cls(_AsyncpgExecutor(connection), default_queue)

    async def _async_rows(
        self, statement: _DriverStatement, parameters: tuple[object, ...] = ()
    ) -> list[_Row]:
        if getattr(self._executor, "dialect", "psycopg") == "asyncpg":
            parameters = _asyncpg_cursor_parameters(statement, parameters)
        return await self._executor.rows(statement, parameters)

    async def list_tasks(self, query: TaskListQuery | None = None) -> TaskListPage:
        await _assert_async_compatible(self._executor)
        value = _validate_task_query(query or TaskListQuery())
        return _task_page(await self._async_rows(_LIST_TASKS, _task_parameters(value)))

    async def get_task(self, task_id: str) -> TaskSnapshot | None:
        await _assert_async_compatible(self._executor)
        rows = await self._async_rows(_GET_TASK, (task_id,))
        return None if not rows else _task_snapshot(rows[0])

    async def get_task_timeline(
        self, task_id: str, *, limit: int = 100, cursor: TaskTimelineCursor | None = None
    ) -> TaskTimelinePage:
        await _assert_async_compatible(self._executor)
        return _timeline_page(
            task_id,
            await self._async_rows(_LIST_TIMELINE, _timeline_parameters(task_id, limit, cursor)),
        )

    async def list_dead_letters(self, query: DeadLetterQuery | None = None) -> DeadLetterPage:
        await _assert_async_compatible(self._executor)
        value = query or DeadLetterQuery()
        return _dead_letter_page(
            await self._async_rows(_LIST_DEAD_LETTERS, _dead_letter_parameters(value))
        )

    async def terminate_task(self, task_id: str, audit: AdminAudit) -> TerminationStatus:
        """Cancel a full-tier task and fence late writes. This does not stop the process."""
        _validate_audit(audit)
        await _assert_async_compatible(self._executor)
        parameters = (task_id, audit.actor, audit.reason, audit.request_id)
        return _termination_status(await self._async_rows(_STATEMENTS.terminate_task, parameters))

    async def redrive(self, source_task_id: str, audit: AdminAudit) -> RedriveResult:
        await _assert_async_compatible(self._executor)
        _validate_audit(audit)
        try:
            return _redriven(
                source_task_id,
                _one(
                    await self._async_rows(
                        _REDRIVE, (source_task_id, audit.actor, audit.reason, audit.request_id)
                    ),
                    "workhorse.redrive_v1",
                ),
            )
        except Exception as error:
            _raise_admin_error(error)

    async def redrive_many(
        self, filter: DeadLetterFilter, audit: AdminAudit, options: BulkRedriveOptions | None = None
    ) -> BulkRedrivePage:
        await _assert_async_compatible(self._executor)
        _validate_audit(audit)
        value = options or BulkRedriveOptions()
        try:
            return _bulk_redriven(
                await self._async_rows(
                    _REDRIVE_MANY, _bulk_redrive_parameters(filter, audit, value)
                ),
                value.dry_run,
            )
        except Exception as error:
            _raise_admin_error(error)

    async def get_checkpoint(self, task_id: str, name: str) -> TaskCheckpoint | None:
        await _assert_async_compatible(self._executor)
        rows = await self._async_rows(_GET_CHECKPOINT, (task_id, name))
        return None if not rows else _checkpoint(rows[0])

    async def list_checkpoints(self, task_id: str) -> tuple[TaskCheckpoint, ...]:
        await _assert_async_compatible(self._executor)
        return tuple(
            _checkpoint(row) for row in await self._async_rows(_LIST_CHECKPOINTS, (task_id,))
        )

    async def get_progress(self, task_id: str) -> TaskProgress | None:
        await _assert_async_compatible(self._executor)
        rows = await self._async_rows(_GET_PROGRESS, (task_id,))
        return None if not rows else _progress(rows[0])

    async def get_wait(self, task_id: str, name: str) -> TaskWait | None:
        await _assert_async_compatible(self._executor)
        rows = await self._async_rows(_GET_WAIT, (task_id, name))
        return None if not rows else _wait(rows[0])

    async def list_waits(self, task_id: str) -> tuple[TaskWait, ...]:
        await _assert_async_compatible(self._executor)
        return tuple(_wait(row) for row in await self._async_rows(_LIST_WAITS, (task_id,)))

    async def list_signal_waits(
        self, *, limit: int = 100, cursor: ExternalWaitCursor | None = None
    ) -> ExternalWaitPage:
        await _assert_async_compatible(self._executor)
        return _external_wait_page(
            await self._async_rows(_LIST_SIGNAL_WAITS, _wait_page_parameters(limit, cursor)), limit
        )

    async def list_human_waits(
        self, *, limit: int = 100, cursor: ExternalWaitCursor | None = None
    ) -> HumanWaitPage:
        await _assert_async_compatible(self._executor)
        return _human_wait_page(
            await self._async_rows(_LIST_HUMAN_WAITS, _wait_page_parameters(limit, cursor)), limit
        )

    async def list_workers(self) -> tuple[WorkerRegistryEntry, ...]:
        await _assert_async_compatible(self._executor)
        return tuple(_worker(row) for row in await self._async_rows(_LIST_WORKERS))

    async def set_worker_paused(
        self, worker_id: str, paused: bool, audit: AdminAudit
    ) -> WorkerPauseResult | None:
        await _assert_async_compatible(self._executor)
        _validate_audit(audit)
        rows = await self._async_rows(
            _SET_WORKER_PAUSED, (worker_id, paused, audit.actor, audit.reason, audit.request_id)
        )
        return _worker_paused(worker_id, paused, rows)

    async def pause_queue(self, queue_name: str, audit: AdminAudit) -> None:
        await self._set_queue_paused(queue_name, True, audit)

    async def resume_queue(self, queue_name: str, audit: AdminAudit) -> None:
        await self._set_queue_paused(queue_name, False, audit)

    async def _set_queue_paused(self, queue_name: str, paused: bool, audit: AdminAudit) -> None:
        await _assert_async_compatible(self._executor)
        _validate_audit(audit)
        await self._async_rows(
            _SET_QUEUE_PAUSED, (queue_name, paused, audit.actor, audit.reason, audit.request_id)
        )
        _log_queue_paused(queue_name, paused)

    async def purge_queue(self, queue_name: str, audit: AdminAudit) -> int:
        """Purge the queue, and return how many tasks the purge deleted or canceled.

        The purge deletes the blocked, ready, and scheduled tasks of the queue. If a task outside
        the purge waits for a purged task, the purge cancels that task instead of a delete. The rule
        also applies to a wait through other purged tasks. The count includes the canceled tasks.

        Do not call it in a transaction that holds task row locks, for example after a cancel or an
        enqueue. Two purges run one after the other, so such a transaction can deadlock with another
        purge.
        """
        await _assert_async_compatible(self._executor)
        _validate_audit(audit)
        try:
            row = _one(
                await self._async_rows(
                    _PURGE_QUEUE, (queue_name, audit.actor, audit.reason, audit.request_id)
                ),
                "workhorse.purge_queue_v1",
            )
            return _purged(queue_name, int(cast(int | str, row["deleted_count"])))
        except Exception as error:
            _raise_admin_error(error)

    async def set_queue_tier(
        self, queue_name: str, tier: QueueTier, audit: AdminAudit
    ) -> QueueTier:
        await _assert_async_compatible(self._executor)
        _validate_tier(tier)
        _validate_audit(audit)
        try:
            row = _one(
                await self._async_rows(
                    _SET_QUEUE_TIER, (queue_name, tier, audit.actor, audit.reason)
                ),
                "workhorse.set_queue_tier_v1",
            )
            return _tier_set(queue_name, cast(QueueTier, row["tier"]))
        except Exception as error:
            _raise_admin_error(error)

    async def set_queue_history(
        self,
        queue_name: str,
        *,
        record_attempts: bool | None = None,
        record_claims: bool | None = None,
    ) -> QueueHistory:
        await _assert_async_compatible(self._executor)
        try:
            row = _one(
                await self._async_rows(
                    _SET_QUEUE_HISTORY, (queue_name, record_attempts, record_claims)
                ),
                "workhorse.set_queue_history_v1",
            )
            return _queue_history(row)
        except Exception as error:
            _raise_admin_error(error)

    async def set_queue_retry_policy(
        self, queue_name: str, policy: RetryPolicy | None, audit: AdminAudit
    ) -> RetryPolicy | None:
        """Set the default retry policy of a queue, or clear it with ``None``.

        An enqueue copies the default into each task of the queue that has no retry policy of its
        own. It copies the default that it sees when it reads the queue settings, so an enqueue in
        progress during a change can keep the earlier default. The result is the stored normalized
        policy. The audit's ``request_id`` is not recorded. An empty queue name is rejected before
        the statement.
        """
        await _assert_async_compatible(self._executor)
        _validate_queue_name(queue_name)
        _validate_audit(audit)
        try:
            row = _one(
                await self._async_rows(
                    _SET_QUEUE_RETRY_POLICY,
                    (queue_name, _policy_parameter(policy), audit.actor, audit.reason),
                ),
                "workhorse.set_queue_retry_policy_v1",
            )
            return _optional_policy(row)
        except Exception as error:
            _raise_admin_error(error)

    async def get_queue_retry_policy(self, queue_name: str) -> RetryPolicy | None:
        """The default retry policy of a queue, or ``None`` when the queue has none.

        An empty queue name is rejected before the statement.
        """
        await _assert_async_compatible(self._executor)
        _validate_queue_name(queue_name)
        return _optional_policy(
            _one(
                await self._async_rows(_QUEUE_RETRY_POLICY, (queue_name,)),
                "workhorse.queue_retry_policy_v1",
            )
        )

    async def get_task_group(self, group_id: str) -> TaskGroup | None:
        await _assert_async_compatible(self._executor)
        return _optional_task_group(await self._async_rows(_GET_TASK_GROUP, (group_id,)))

    async def list_task_group_members(
        self, group_id: str, *, after: int = 0, limit: int = 100
    ) -> TaskGroupMemberPage:
        await _assert_async_compatible(self._executor)
        rows = await self._async_rows(
            _LIST_TASK_GROUP_MEMBERS, _member_parameters(group_id, after, limit)
        )
        probe = _member_probe_parameters(group_id, rows, limit)
        return _member_page(
            rows,
            probe is not None and bool(await self._async_rows(_LIST_TASK_GROUP_MEMBERS, probe)),
        )

    async def list_task_group_events(
        self, group_id: str, *, limit: int = 1_000
    ) -> tuple[TaskGroupEvent, ...]:
        """Read the history of a group in time order: create, seal, cancel, finish, and repairs."""
        await _assert_async_compatible(self._executor)
        return _events(
            await self._async_rows(_LIST_TASK_GROUP_EVENTS, _event_parameters(group_id, limit))
        )

    async def cancel_task_group(self, group_id: str, audit: AdminAudit) -> TaskGroup | None:
        """Seal an open group and cancel every member task that is not terminal.

        No task can join the group after this call, not even from a running member task. The
        canceled members count as not succeeded, so the group finishes as usual and ``on_finish``
        and ``on_failure`` run. A finished group stays unchanged. Returns None for an unknown group.
        """
        await _assert_async_compatible(self._executor)
        _validate_audit(audit)
        try:
            rows = await self._async_rows(
                _CANCEL_TASK_GROUP, (group_id, audit.actor, audit.reason, audit.request_id)
            )
        except Exception as error:
            _raise_admin_error(error)
        return _optional_task_group(rows)

    async def list_task_group_drift(self, *, limit: int = 1_000) -> tuple[TaskGroupDrift, ...]:
        """List unfinished groups whose counters disagree with their member outcomes.

        It also lists sealed groups whose members are all finished. It writes nothing, so it is the
        dry run of ``repair_task_group_drift``.
        """
        await _assert_async_compatible(self._executor)
        return _drifts(await self._async_rows(_LIST_TASK_GROUP_DRIFT, (_drift_limit(limit),)))

    async def repair_task_group_drift(
        self, audit: AdminAudit, *, limit: int = 1_000
    ) -> tuple[TaskGroupRepair, ...]:
        """Recount each drifted group from its member outcomes, and finish a sealed group with no
        pending member. The ``counter_repaired`` event of each repaired group records the audit.
        """
        await _assert_async_compatible(self._executor)
        _validate_audit(audit)
        value = _drift_limit(limit)
        return _repairs(
            await self._async_rows(
                _REPAIR_TASK_GROUP_DRIFT, (value, audit.actor, audit.reason, audit.request_id)
            )
        )


def _validate_tier(tier: str) -> None:
    if tier not in ("fast", "full"):
        raise ValueError("tier must be 'fast' or 'full'")


def _validate_queue_name(queue_name: str) -> None:
    if not isinstance(queue_name, str) or not queue_name:
        raise ValueError("queue must be a non-empty string")


def _policy_parameter(policy: RetryPolicy | None) -> str | None:
    return None if policy is None else json.dumps(dict(policy))


def _optional_policy(row: _Row) -> RetryPolicy | None:
    value = row["retry_policy"]
    return None if value is None else cast(RetryPolicy, _json(value))


def _queue_history(row: _Row) -> QueueHistory:
    return QueueHistory(bool(row["record_attempts"]), bool(row["record_claims"]))


def _termination_status(rows: list[_Row]) -> TerminationStatus:
    status = _one(rows, "workhorse.terminate_task_v1")["status"]
    if status not in get_args(TerminationStatus.__value__):
        raise RuntimeError(f"Unexpected termination status: {status}")
    return cast(TerminationStatus, status)


def _validate_audit(audit: AdminAudit) -> None:
    if not isinstance(audit.actor, str) or not 1 <= len(audit.actor) <= 200:
        raise ValueError("actor must contain between 1 and 200 characters")
    if not isinstance(audit.reason, str) or not 1 <= len(audit.reason) <= 2_000:
        raise ValueError("reason must contain between 1 and 2000 characters")
    if not isinstance(audit.request_id, str) or not 1 <= len(audit.request_id.encode()) <= 512:
        raise ValueError("request_id must contain between 1 and 512 UTF-8 bytes")


def _validate_limit(limit: int, maximum: int, label: str) -> int:
    if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= maximum:
        raise ValueError(f"{label} must be an integer between 1 and {maximum}")
    return limit


def _validate_task_query(query: TaskListQuery) -> TaskListQuery:
    _validate_limit(query.limit, _MAX_PAGE_SIZE, "list_tasks limit")
    _filter_timestamp(query.created_after)
    _filter_timestamp(query.created_before)
    if query.created_after and query.created_before and query.created_after >= query.created_before:
        raise ValueError("created_after must be earlier than created_before")
    if len(set(query.states)) != len(query.states):
        raise ValueError("states must be unique")
    if any(state not in _TASK_STATES for state in query.states):
        raise ValueError("states contains an invalid task state")
    if (
        isinstance(query.payload.max_bytes, bool)
        or not isinstance(query.payload.max_bytes, int)
        or not 1 <= query.payload.max_bytes <= _MAX_PAYLOAD_BYTES
    ):
        raise ValueError("payload max_bytes is out of range")
    if len(query.payload.redact_keys) > _MAX_REDACT_KEYS:
        raise ValueError(f"payload redact_keys must contain at most {_MAX_REDACT_KEYS} keys")
    if len(set(query.payload.redact_keys)) != len(query.payload.redact_keys):
        raise ValueError("payload redact_keys must be unique")
    if any(
        not isinstance(key, str) or not 1 <= len(key) <= 200 for key in query.payload.redact_keys
    ):
        raise ValueError("payload redact_keys must contain strings of 1 to 200 characters")
    return query


def _json(value: object) -> Json:
    return cast(Json, value)


def _filter_timestamp(value: datetime | None) -> str | None:
    """Return a time filter bound as UTC text with microseconds. A naive bound raises ValueError."""
    return _timestamp(value, "microseconds")


def _dependency_policy(row: _Row) -> DependencyPolicy | None:
    if row["dependency_on_failure"] is None:
        return None
    return DependencyPolicy(
        on_success=cast(Any, row["dependency_on_success"]),
        on_failure=cast(Any, row["dependency_on_failure"]),
        on_cancellation=cast(Any, row["dependency_on_cancellation"]),
    )


# The position of the cursor timestamp in the parameters of each paginated statement.
_CURSOR_TIME_PARAMETERS: dict[_DriverStatement, int] = {
    _LIST_TASKS: 2,
    _LIST_TIMELINE: 2,
    _LIST_DEAD_LETTERS: 2,
    _REDRIVE_MANY: 6,
    _LIST_SIGNAL_WAITS: 1,
    _LIST_HUMAN_WAITS: 1,
}


def _asyncpg_cursor_parameters(
    statement: _DriverStatement, parameters: tuple[object, ...]
) -> tuple[object, ...]:
    """Give asyncpg the cursor timestamp of a paginated statement as a datetime.

    A cursor holds the PostgreSQL text of its timestamp. psycopg sends that text, and PostgreSQL
    casts it. asyncpg encodes a ``timestamptz`` parameter itself and accepts only a datetime.
    """
    index = _CURSOR_TIME_PARAMETERS.get(statement)
    if index is None or index >= len(parameters):
        return parameters
    value = parameters[index]
    if not isinstance(value, str):
        return parameters
    return (*parameters[:index], _cursor_time(value), *parameters[index + 1 :])


def _cursor_time(value: str) -> datetime:
    """Parse the PostgreSQL text of a cursor timestamp to a timezone-aware datetime."""
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError as error:
        raise ValueError(f"cursor timestamp {value!r} is not a valid timestamp") from error
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise ValueError(f"cursor timestamp {value!r} must include a time zone offset")
    return parsed


def _task_parameters(query: TaskListQuery) -> tuple[object, ...]:
    filter = {
        **({"queue": query.queue} if query.queue is not None else {}),
        **({"type": query.type} if query.type is not None else {}),
        **({"states": query.states} if query.states else {}),
        **({"createdAfter": _filter_timestamp(query.created_after)} if query.created_after else {}),
        **(
            {"createdBefore": _filter_timestamp(query.created_before)}
            if query.created_before
            else {}
        ),
    }
    projection = {
        "include": query.payload.include,
        "maxBytes": query.payload.max_bytes,
        "redactKeys": query.payload.redact_keys,
    }
    return (
        json.dumps(filter),
        query.limit,
        query.cursor.created_at if query.cursor else None,
        query.cursor.task_id if query.cursor else None,
        query.cursor.signature if query.cursor else None,
        json.dumps(projection),
    )


def _task_item(row: _Row) -> TaskListItem:
    return TaskListItem(
        id=str(row["task_id"]),
        queue=cast(str, row["queue_name"]),
        type=cast(str, row["task_type"]),
        concurrency_key=cast(str | None, row["concurrency_key"]),
        priority=int(cast(int, row["priority"])),
        tags=tuple(cast(list[str], row["tags"])),
        state=cast(TaskState, row["state"]),
        prerequisite_task_id=None
        if row["prerequisite_task_id"] is None
        else str(row["prerequisite_task_id"]),
        prerequisite_task_ids=tuple(
            str(value) for value in cast(list[object], row["prerequisite_task_ids"])
        ),
        dependency_policy=_dependency_policy(row),
        blocked_reason=cast(Any, row["blocked_reason"]),
        parent_task_id=None if row["parent_task_id"] is None else str(row["parent_task_id"]),
        child_task_ids=tuple(str(value) for value in cast(list[object], row["child_task_ids"])),
        current_attempt=int(cast(int, row["current_attempt"])),
        max_attempts=int(cast(int, row["max_attempts"])),
        retry_policy=cast(
            RetryPolicy | None,
            _json(row["retry_policy"]) if row["retry_policy"] is not None else None,
        ),
        deadline_at=cast(datetime | None, row["deadline_at"]),
        execution_timeout_ms=None
        if row["execution_timeout_ms"] is None
        else int(cast(str | int, row["execution_timeout_ms"])),
        run_at=cast(datetime, row["run_at"]),
        cancel_requested_at=cast(datetime | None, row["cancel_requested_at"]),
        cancel_requested_by=cast(str | None, row["cancel_requested_by"]),
        cancel_reason=cast(str | None, row["cancel_reason"]),
        created_at=cast(datetime, row["created_at"]),
        updated_at=cast(datetime, row["updated_at"]),
        payload=_json(row["payload"]) if row["payload"] is not None else None,
        payload_status=cast(Any, row["payload_status"]),
        payload_bytes=None
        if row["payload_bytes"] is None
        else int(cast(str | int, row["payload_bytes"])),
    )


def _task_page(rows: list[_Row]) -> TaskListPage:
    last = rows[-1] if rows else None
    cursor = (
        None
        if last is None or last["has_more"] is not True
        else TaskListCursor(
            str(last["cursor_created_at"]),
            str(last["task_id"]),
            cast(str, last["cursor_signature"]),
        )
    )
    return TaskListPage(tuple(_task_item(row) for row in rows), cursor)


def _task_snapshot(row: _Row) -> TaskSnapshot:
    progress = (
        None
        if row["progress_revision"] is None
        else _progress(
            {
                "task_id": row["id"],
                "progress_value": row["progress_value"],
                "revision": row["progress_revision"],
                "attempt": row["progress_attempt"],
                "fence_token": row["progress_fence_token"],
                "worker_id": row["progress_worker_id"],
                "created_at": row["progress_created_at"],
                "updated_at": row["progress_updated_at"],
            }
        )
    )
    return TaskSnapshot(
        id=str(row["id"]),
        queue=cast(str, row["queue_name"]),
        type=cast(str, row["task_type"]),
        concurrency_key=cast(str | None, row["concurrency_key"]),
        priority=int(cast(int, row["priority"])),
        payload=_json(row["payload"]),
        contract_version=cast(str | None, row["contract_version"]),
        tags=tuple(cast(list[str], row["tags"])),
        state=cast(TaskState, row["state"]),
        prerequisite_task_id=None
        if row["prerequisite_task_id"] is None
        else str(row["prerequisite_task_id"]),
        prerequisite_task_ids=tuple(
            str(value) for value in cast(list[object], row["prerequisite_task_ids"])
        ),
        dependency_policy=_dependency_policy(row),
        blocked_reason=cast(Any, row["blocked_reason"]),
        parent_task_id=None if row["parent_task_id"] is None else str(row["parent_task_id"]),
        child_task_ids=tuple(str(value) for value in cast(list[object], row["child_task_ids"])),
        current_attempt=int(cast(int, row["current_attempt"])),
        max_attempts=int(cast(int, row["max_attempts"])),
        retry_policy=cast(
            RetryPolicy | None,
            _json(row["retry_policy"]) if row["retry_policy"] is not None else None,
        ),
        deadline_at=cast(datetime | None, row["deadline_at"]),
        execution_timeout_ms=None
        if row["execution_timeout_ms"] is None
        else int(cast(str | int, row["execution_timeout_ms"])),
        fence_token=int(cast(str | int, row["version"])),
        run_at=cast(datetime, row["run_at"]),
        result=None if row["result"] is None else _json(row["result"]),
        error=None if row["error"] is None else _json(row["error"]),
        cancel_requested_at=cast(datetime | None, row["cancel_requested_at"]),
        cancel_requested_by=cast(str | None, row["cancel_requested_by"]),
        cancel_reason=cast(str | None, row["cancel_reason"]),
        progress=progress,
        created_at=cast(datetime, row["created_at"]),
        updated_at=cast(datetime, row["updated_at"]),
    )


def _timeline_parameters(
    task_id: str, limit: int, cursor: TaskTimelineCursor | None
) -> tuple[object, ...]:
    _validate_limit(limit, _MAX_PAGE_SIZE, "get_task_timeline limit")
    if cursor is not None and cursor.task_id != task_id:
        raise ValueError("cursor task_id must match the requested task_id")
    return (
        task_id,
        limit,
        cursor.occurred_at if cursor else None,
        cursor.kind if cursor else None,
        cursor.record_id if cursor else None,
    )


def _timeline_entry(row: _Row) -> TaskTimelineEntry:
    if row["kind"] == "event":
        return TaskTimelineEvent(
            "event",
            str(row["record_id"]),
            int(cast(int, row["priority"])),
            cast(int | None, row["attempt"]),
            cast(datetime, row["occurred_at"]),
            cast(str, row["event_type"]),
            _json(row["details"]),
        )
    return TaskTimelineAttempt(
        "attempt",
        str(row["record_id"]),
        int(cast(int, row["priority"])),
        int(cast(int, row["attempt"])),
        cast(datetime, row["occurred_at"]),
        int(cast(str | int, row["fence_token"])),
        cast(str, row["worker_id"]),
        cast(str, row["outcome"]),
        cast(datetime, row["started_at"]),
        cast(datetime, row["claimed_at"]),
        cast(datetime, row["finished_at"]),
        None if row["error"] is None else _json(row["error"]),
    )


def _timeline_page(task_id: str, rows: list[_Row]) -> TaskTimelinePage:
    last = rows[-1] if rows else None
    cursor = (
        None
        if last is None or last["has_more"] is not True
        else TaskTimelineCursor(
            task_id,
            str(last["cursor_occurred_at"]),
            cast(Any, last["kind"]),
            str(last["record_id"]),
        )
    )
    return TaskTimelinePage(tuple(_timeline_entry(row) for row in rows), cursor)


def _filter_document(filter: DeadLetterFilter) -> str:
    return json.dumps(
        {
            **({"queue": filter.queue} if filter.queue is not None else {}),
            **({"type": filter.type} if filter.type is not None else {}),
            **({"tags": filter.tags} if filter.tags else {}),
            **({"errorName": filter.error_name} if filter.error_name else {}),
            **(
                {"finishedAfter": _filter_timestamp(filter.finished_after)}
                if filter.finished_after
                else {}
            ),
            **(
                {"finishedBefore": _filter_timestamp(filter.finished_before)}
                if filter.finished_before
                else {}
            ),
        }
    )


def _dead_letter_parameters(query: DeadLetterQuery) -> tuple[object, ...]:
    _validate_limit(query.limit, _MAX_REDRIVE_BATCH_SIZE, "list_dead_letters limit")
    return (
        _filter_document(query),
        query.limit,
        query.cursor.finished_at if query.cursor else None,
        query.cursor.task_id if query.cursor else None,
    )


def _dead_letter(row: _Row) -> DeadLetter:
    return DeadLetter(
        str(row["task_id"]),
        cast(str, row["queue_name"]),
        cast(str, row["task_type"]),
        cast(str | None, row["concurrency_key"]),
        int(cast(int, row["priority"])),
        _json(row["payload"]),
        tuple(cast(list[str], row["tags"])),
        int(cast(int, row["current_attempt"])),
        int(cast(int, row["max_attempts"])),
        cast(
            RetryPolicy | None,
            _json(row["retry_policy"]) if row["retry_policy"] is not None else None,
        ),
        cast(datetime | None, row["deadline_at"]),
        None
        if row["execution_timeout_ms"] is None
        else int(cast(str | int, row["execution_timeout_ms"])),
        _json(row["error"]),
        cast(datetime, row["finished_at"]),
        int(cast(str | int, row["redrive_count"])),
    )


def _dead_letter_page(rows: list[_Row]) -> DeadLetterPage:
    last = rows[-1] if rows else None
    cursor = (
        None
        if last is None or last["has_more"] is not True
        else DeadLetterCursor(str(last["cursor_finished_at"]), str(last["task_id"]))
    )
    return DeadLetterPage(tuple(_dead_letter(row) for row in rows), cursor)


def _redrive_result(row: _Row) -> RedriveResult:
    return RedriveResult(
        cast(Any, row["status"]),
        str(row["source_task_id"]),
        None if row["target_task_id"] is None else str(row["target_task_id"]),
        cast(TaskState | None, row["source_state"]),
        cast(TaskState | None, row["target_state"]),
        cast(datetime | None, row["requested_at"]),
    )


def _bulk_redrive_parameters(
    filter: DeadLetterFilter, audit: AdminAudit, options: BulkRedriveOptions
) -> tuple[object, ...]:
    _validate_limit(options.limit, _MAX_REDRIVE_BATCH_SIZE, "redrive_many limit")
    return (
        _filter_document(filter),
        options.limit,
        options.dry_run,
        audit.actor,
        audit.reason,
        audit.request_id,
        options.cursor.finished_at if options.cursor else None,
        options.cursor.task_id if options.cursor else None,
    )


def _redriven(source_task_id: str, row: _Row) -> RedriveResult:
    # As in TypeScript, the count takes the raw status of the row.
    _record_redrive(str(row["status"]))
    result = _redrive_result(row)
    _emit_log(
        "INFO",
        "workhorse.task.redrive_processed",
        "Dead-letter task redrive processed",
        {
            "workhorse.task.id": source_task_id,
            "workhorse.redrive.target_task_id": result.target_task_id or "none",
            "workhorse.operation.status": result.status,
        },
    )
    return result


def _bulk_redriven(rows: list[_Row], dry_run: bool) -> BulkRedrivePage:
    # As in TypeScript, the page counts each raw status once, with the number of its rows. A dry
    # run counts its rows too.
    statuses: dict[str, int] = {}
    for row in rows:
        status = str(row["status"])
        statuses[status] = statuses.get(status, 0) + 1
    for status, count in statuses.items():
        _record_redrive(status, count)
    page = _bulk_redrive_page(rows)
    _emit_log(
        "INFO",
        "workhorse.tasks.redrive_processed",
        "Dead-letter task redrive batch processed",
        {"workhorse.task.count": len(rows), "workhorse.redrive.dry_run": dry_run},
    )
    return page


def _bulk_redrive_page(rows: list[_Row]) -> BulkRedrivePage:
    last = rows[-1] if rows else None
    cursor = (
        None
        if last is None or last["has_more"] is not True
        else DeadLetterCursor(str(last["source_finished_at_cursor"]), str(last["source_task_id"]))
    )
    return BulkRedrivePage(tuple(_redrive_result(row) for row in rows), cursor)


def _checkpoint(row: _Row) -> TaskCheckpoint:
    return TaskCheckpoint(
        str(row["task_id"]),
        cast(str, row["checkpoint_name"]),
        _json(row["checkpoint_value"]),
        int(cast(int, row["attempt"])),
        int(cast(str | int, row["fence_token"])),
        cast(str, row["worker_id"]),
        cast(datetime, row["created_at"]),
        cast(str | None, row["input_fingerprint"]),
    )


def _progress(row: _Row) -> TaskProgress:
    return TaskProgress(
        str(row["task_id"]),
        _json(row["progress_value"]),
        int(cast(str | int, row["revision"])),
        int(cast(int, row["attempt"])),
        int(cast(str | int, row["fence_token"])),
        cast(str, row["worker_id"]),
        cast(datetime, row["created_at"]),
        cast(datetime, row["updated_at"]),
    )


def _wait(row: _Row) -> TaskWait:
    return TaskWait(
        str(row["task_id"]),
        cast(str, row["wait_name"]),
        cast(Any, row["mode"]),
        None if row["duration_ms"] is None else int(cast(str | int, row["duration_ms"])),
        cast(datetime | None, row["requested_wake_at"]),
        cast(datetime, row["wake_at"]),
        int(cast(int, row["attempt"])),
        int(cast(str | int, row["fence_token"])),
        cast(str, row["worker_id"]),
        cast(datetime, row["created_at"]),
    )


def _wait_page_parameters(limit: int, cursor: ExternalWaitCursor | None) -> tuple[object, ...]:
    _validate_limit(limit, _MAX_PAGE_SIZE, "external wait limit")
    return (
        limit + 1,
        cursor.created_at if cursor else None,
        cursor.task_id if cursor else None,
        cursor.name if cursor else None,
    )


def _external_wait(row: _Row) -> ExternalWait:
    return ExternalWait(
        str(row["task_id"]),
        cast(str, row["queue_name"]),
        cast(str, row["task_type"]),
        cast(str, row["wait_name"]),
        int(cast(int, row["attempt"])),
        cast(datetime, row["created_at"]),
        cast(datetime, row["deadline_at"]),
    )


def _external_wait_page(rows: list[_Row], limit: int) -> ExternalWaitPage:
    page = rows[:limit]
    last = page[-1] if page else None
    cursor = (
        None
        if len(rows) <= limit or last is None
        else ExternalWaitCursor(
            str(last["cursor_created_at"]), str(last["task_id"]), cast(str, last["wait_name"])
        )
    )
    return ExternalWaitPage(tuple(_external_wait(row) for row in page), cursor)


def _human_wait_page(rows: list[_Row], limit: int) -> HumanWaitPage:
    page = rows[:limit]
    last = page[-1] if page else None
    cursor = (
        None
        if len(rows) <= limit or last is None
        else ExternalWaitCursor(
            str(last["cursor_created_at"]), str(last["task_id"]), cast(str, last["wait_name"])
        )
    )
    return HumanWaitPage(
        tuple(
            HumanWait(**_external_wait(row).__dict__, context=_json(row["context"])) for row in page
        ),
        cursor,
    )


def _worker_paused(worker_id: str, paused: bool, rows: list[_Row]) -> WorkerPauseResult | None:
    """Read the pause result. A request that finds no worker row writes no log record."""
    if not rows:
        return None
    result = _worker_pause(rows[0])
    _emit_log(
        "INFO",
        "workhorse.worker.paused" if paused else "workhorse.worker.resumed",
        "Worker paused" if paused else "Worker resumed",
        {"workhorse.worker.id": worker_id},
    )
    return result


def _log_queue_paused(queue_name: str, paused: bool) -> None:
    _emit_log(
        "INFO",
        "workhorse.queue.paused" if paused else "workhorse.queue.resumed",
        "Queue paused" if paused else "Queue resumed",
        {"workhorse.queue.name": queue_name},
    )


def _purged(queue_name: str, count: int) -> int:
    _emit_log(
        "INFO",
        "workhorse.queue.purged",
        "Queue purged",
        {"workhorse.queue.name": queue_name, "workhorse.task.count": count},
    )
    return count


def _tier_set(queue_name: str, tier: QueueTier) -> QueueTier:
    _emit_log(
        "INFO",
        "workhorse.queue.tier_set",
        "Queue tier set",
        {"workhorse.queue.name": queue_name, "workhorse.queue.tier": tier},
    )
    return tier


def _worker_pause(row: _Row) -> WorkerPauseResult:
    return WorkerPauseResult(
        cast(str, row["worker_id"]),
        bool(row["paused"]),
        cast(str | None, row["paused_by"]),
        cast(str | None, row["paused_reason"]),
        cast(datetime | None, row["paused_at"]),
        cast(datetime, row["last_heartbeat_at"]),
    )


def _worker(row: _Row) -> WorkerRegistryEntry:
    base = _worker_pause(row)
    return WorkerRegistryEntry(
        **base.__dict__,
        worker_name=cast(str | None, row["worker_name"]),
        instance_id=str(row["instance_id"]),
        hostname=cast(str, row["hostname"]),
        pid=int(cast(int, row["pid"])),
        queues=tuple(cast(list[str], row["queue_names"])),
        queue=cast(str, row["queue_name"]),
        concurrency=int(cast(int, row["concurrency"])),
        active_slots=int(cast(int, row["active_slots"])),
        draining=bool(row["draining"]),
        started_at=cast(datetime, row["started_at"]),
    )


def _one(rows: list[_Row], operation: str) -> _Row:
    if len(rows) != 1:
        raise RuntimeError(f"{operation} returned {len(rows)} rows; expected one")
    return rows[0]


def _raise_admin_error(error: Exception) -> NoReturn:
    translated = _translate_database_error(error)
    if translated is not None:
        raise translated from error
    sqlstate = getattr(error, "sqlstate", None) or getattr(error, "code", None)
    details = _database_details(error)
    if sqlstate == "P0001":
        source = details.get("redriveSourceTaskId")
        size = details.get("actualBytes")
        if (
            isinstance(source, str)
            and re.fullmatch(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", source)
            and isinstance(size, int)
            and size > 256
        ):
            raise NameSizeLimitError("task type", size, 256, source) from error
    if sqlstate == "P1002":
        raise RedriveIdempotencyConflictError(details) from error
    if sqlstate == "P1006":
        raise PurgeIdempotencyConflictError(details) from error
    raise error


def _database_details(error: Exception) -> dict[str, object]:
    diagnostic = getattr(error, "diag", None)
    raw = getattr(diagnostic, "message_detail", None) or getattr(error, "detail", None)
    if isinstance(raw, str):
        try:
            value = json.loads(raw)
            return value if isinstance(value, dict) else {}
        except json.JSONDecodeError:
            return {}
    return dict(raw) if isinstance(raw, dict) else {}


__all__ = [
    "Admin",
    "AdminAudit",
    "AsyncAdmin",
    "BulkRedriveOptions",
    "BulkRedrivePage",
    "DeadLetter",
    "DeadLetterCursor",
    "DeadLetterFilter",
    "DeadLetterPage",
    "DeadLetterQuery",
    "DependencyPolicy",
    "ExternalWait",
    "ExternalWaitCursor",
    "ExternalWaitPage",
    "HumanWait",
    "HumanWaitPage",
    "QueueHistory",
    "QueueTier",
    "RedriveResult",
    "TaskListCursor",
    "TaskListItem",
    "TaskListPage",
    "TaskListQuery",
    "TaskPayloadProjection",
    "TaskSnapshot",
    "TaskTimelineAttempt",
    "TaskTimelineCursor",
    "TaskTimelineEntry",
    "TaskTimelineEvent",
    "TaskTimelinePage",
    "WorkerPauseResult",
    "WorkerRegistryEntry",
]
