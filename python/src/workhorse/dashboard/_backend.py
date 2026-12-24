from __future__ import annotations

import contextlib
import json
import threading
import time
from collections.abc import Callable, Iterator, Mapping, Sequence
from datetime import UTC, datetime
from decimal import Decimal
from typing import cast

from psycopg.pq import TransactionStatus

from .._drivers import SyncExecutor
from .._statements import DriverStatement
from ..admin import (
    Admin,
    AdminAudit,
    BulkRedriveOptions,
    DeadLetterCursor,
    DeadLetterFilter,
    QueueTier,
    RedriveResult,
)
from ..client import (
    _log_cancellation_processed,
    _log_human_wait_processed,
    _log_signal_processed,
)
from ..dashboard_v1 import _CANCEL_TASK_GROUP_SQL, _TASK_GROUP_DETAIL_SQL, _TASK_GROUPS_SQL
from ..errors import FastTierUnsupportedError, NameSizeLimitError
from ._errors import DashboardRPCError

# How long one health document serves nearby reads, in seconds. It matches the TypeScript host's
# createDashboardQueueHealthReader, so the three backends agree on staleness.
QUEUE_HEALTH_TTL = 3.0
# The wire status for each feature name that set_queue_tier_v1 reports when it refuses a switch.
_REFUSED_TIER_STATUS = {
    "tier change": "live_tasks",
    "concurrency policies": "concurrency_policy",
    "rate-limit policies": "rate_limit_policy",
}


# How long one dashboard read can run before PostgreSQL cancels it, in milliseconds. It is the
# DASHBOARD_STATEMENT_TIMEOUT_MS default of the TypeScript host.
DASHBOARD_STATEMENT_TIMEOUT_MS = 15_000
# The SQLSTATE of a statement that PostgreSQL cancels for its statement_timeout.
_QUERY_CANCELED = "57014"
_BEGIN_READ_ONLY = DriverStatement(psycopg="BEGIN READ ONLY", asyncpg="BEGIN READ ONLY")
_SET_STATEMENT_TIMEOUT = DriverStatement(
    psycopg="SELECT set_config('statement_timeout', %s, true)",
    asyncpg="SELECT set_config('statement_timeout', $1, true)",
)
_COMMIT = DriverStatement(psycopg="COMMIT", asyncpg="COMMIT")
_ROLLBACK = DriverStatement(psycopg="ROLLBACK", asyncpg="ROLLBACK")


def _bounded_rows(
    executor: SyncExecutor,
    timeout_ms: int,
    statement: DriverStatement,
    parameters: Sequence[object],
) -> list[Mapping[str, object]]:
    """Run one read under a transaction-local statement_timeout when the host owns the transaction.

    PostgreSQL arms the statement timer when a statement starts, so the bound must be set before
    the read and not inside it. The setting ends with the transaction, so the caller's connection
    keeps no session state.

    If the connection is idle, the host opens its own read-only transaction with the bound and
    ends it. If the connection is inside a transaction of the caller, the read runs inside that
    transaction with no bound, and the host commits nothing and rolls nothing back: a nested BEGIN
    there starts no new transaction, and a local setting would stay in the caller's transaction.
    The host ends each transaction of its own before the read returns, and it runs one procedure at
    a time on the connection, so a transaction that is open when a read starts is the caller's.
    A read that PostgreSQL cancels answers TIMEOUT on both paths.
    """
    connection = executor.connection
    status = getattr(getattr(connection, "info", None), "transaction_status", None)
    try:
        # The host owns the transaction only when the driver reports an idle connection. A state
        # that it cannot read can hide a transaction of the caller.
        if status != TransactionStatus.IDLE:
            return executor.rows(statement, parameters)
        return _owned_read(executor, timeout_ms, statement, parameters)
    except Exception as error:
        if getattr(error, "sqlstate", None) == _QUERY_CANCELED:
            raise DashboardRPCError(408, "TIMEOUT", "This read exceeded its time bound") from error
        raise


def _owned_read(
    executor: SyncExecutor,
    timeout_ms: int,
    statement: DriverStatement,
    parameters: Sequence[object],
) -> list[Mapping[str, object]]:
    executor.command(_BEGIN_READ_ONLY)
    try:
        executor.rows(_SET_STATEMENT_TIMEOUT, (str(timeout_ms),))
        rows = executor.rows(statement, parameters)
        executor.command(_COMMIT)
    except BaseException:
        # If the connection is broken, the error of the read is the one to report.
        with contextlib.suppress(Exception):
            executor.command(_ROLLBACK)
        raise
    return rows


def _statement(sql: str) -> DriverStatement:
    return DriverStatement(psycopg=sql, asyncpg=sql)


def _iso(value: object) -> object:
    if isinstance(value, datetime):
        return value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    if isinstance(value, Decimal):
        return int(value) if value == value.to_integral_value() else float(value)
    if isinstance(value, Mapping):
        return {str(key): _iso(item) for key, item in value.items()}
    if isinstance(value, Sequence) and not isinstance(value, str | bytes):
        return [_iso(item) for item in value]
    return value


@contextlib.contextmanager
def _redrive_errors() -> Iterator[None]:
    try:
        yield
    except NameSizeLimitError as error:
        if error.source_task_id is None:
            raise
        raise DashboardRPCError(
            400,
            "BAD_REQUEST",
            f"Cannot redrive task {error.source_task_id}: its task type exceeds 256 UTF-8 bytes.",
        ) from error


class DashboardBackend:
    def __init__(
        self,
        executor: SyncExecutor,
        *,
        environment: str,
        configured_workers: Sequence[str],
        maintenance_loops: Mapping[str, int],
        read_only: bool,
        statement_timeout_ms: int = DASHBOARD_STATEMENT_TIMEOUT_MS,
        redact_error_stacks: bool = False,
        connection_generation: Callable[[], int] | None = None,
    ) -> None:
        self._executor = executor
        self._statement_timeout_ms = statement_timeout_ms
        self._admin = Admin._from_executor(executor)
        self._environment = environment
        self._configured_workers = tuple(configured_workers)
        self._maintenance_loops = dict(maintenance_loops)
        self._read_only = read_only
        self._redact_error_stacks = redact_error_stacks
        self._health_lock = threading.Lock()
        # The expiry, the connection generation, and the document of the last health read.
        self._health: tuple[float, int, object] | None = None
        # A connection factory can replace its connection with one to another database. Each
        # health document holds only for the connection generation that read it. One connection
        # or a pool reaches one database, so its generation does not change.
        self._connection_generation = connection_generation or (lambda: 0)

    def procedures(self) -> dict[str, Callable[[object, str], object]]:
        return {
            "meta": self.meta,
            "taskCounts": self.task_counts,
            "tasks": self.tasks,
            "tasksCursor": self.tasks_cursor,
            "activity": self.activity,
            "taskFacets": self.task_facets,
            "queues": self.queues,
            "cron": self.cron,
            "workers": self.workers,
            "humanWaits": self.human_waits,
            "events": self.events,
            "eventDetail": self.event_detail,
            "taskDetail": self.task_detail,
            "checkpointValue": self.checkpoint_value,
            "taskValue": self.task_value,
            "settings": self.settings,
            "system": self.system,
            "statsExport": self.stats_export,
            "previewRetentionPolicy": self.preview_retention_policy,
            "setQueuePaused": self.set_queue_paused,
            "purgeQueue": self.purge_queue,
            "setQueueTier": self.set_queue_tier,
            "setQueueHistory": self.set_queue_history,
            "setWorkerPaused": self.set_worker_paused,
            "overrideMaintenancePolicy": self.override_maintenance_policy,
            "revertMaintenancePolicy": self.revert_maintenance_policy,
            "overrideRetentionPolicy": self.override_retention_policy,
            "revertRetentionPolicy": self.revert_retention_policy,
            "runTaskNow": self.run_task_now,
            "cancelTask": self.cancel_task,
            "signalTask": self.signal_task,
            "completeHumanWait": self.complete_human_wait,
            "redriveTask": self.redrive_task,
            "redriveDeadLetters": self.redrive_dead_letters,
            "previewRedriveDeadLetters": lambda value, actor: self.redrive_dead_letters(
                value, actor, dry_run=True
            ),
            "taskGroups": self.task_groups,
            "taskGroupDetail": self.task_group_detail,
            "cancelTaskGroup": self.cancel_task_group,
        }

    def _rows(self, sql: str, parameters: Sequence[object] = ()) -> list[Mapping[str, object]]:
        """Run one mutation statement on the caller's connection, with no read bound."""
        return self._executor.rows(_statement(sql), parameters)

    def _read_rows(self, sql: str, parameters: Sequence[object] = ()) -> list[Mapping[str, object]]:
        """Run one read statement under the statement timeout (see ``_bounded_rows``)."""
        return _bounded_rows(
            self._executor, self._statement_timeout_ms, _statement(sql), parameters
        )

    def _json_result(self, sql: str, parameters: Sequence[object] = ()) -> object:
        value = self._read_rows(sql, parameters)[0]["result"]
        return _iso(json.loads(value) if isinstance(value, str | bytes) else value)

    def _mutation_json_result(self, sql: str, parameters: Sequence[object] = ()) -> object:
        value = self._rows(sql, parameters)[0]["result"]
        return _iso(json.loads(value) if isinstance(value, str | bytes) else value)

    def _queue_health(self) -> object:
        """Read the raw ``queue_health_v1()`` document and share it for ``QUEUE_HEALTH_TTL``.

        Composing the document is a pass over live queue state, and one dashboard page reads it
        from several procedures. Each procedure accepts the document as its ``health`` input, so
        the page pays for one. The lock serialises concurrent misses, so a burst shares one read.
        A failed read is never cached. The document stays as PostgreSQL returned it, because its
        only use is to go straight back as procedure input. A document read on an earlier factory
        connection does not apply, because the new connection can reach another database.
        """
        with self._health_lock:
            now = time.monotonic()
            generation = self._connection_generation()
            if self._health is not None and self._health[0] > now and self._health[1] == generation:
                return self._health[2]
            value = self._read_rows("SELECT workhorse.queue_health_v1() AS result")[0]["result"]
            document = json.loads(value) if isinstance(value, str | bytes) else value
            self._health = (time.monotonic() + QUEUE_HEALTH_TTL, generation, document)
            return document

    def meta(self, _input: object, _actor: str) -> object:
        return {"environment": self._environment}

    def task_counts(self, _input: object, _actor: str) -> object:
        return self._json_result("SELECT workhorse.dashboard_task_counts_v1('{}'::jsonb) AS result")

    def tasks(self, input: object, _actor: str) -> object:
        supplied = cast(Mapping[str, object], input)
        query: dict[str, object] = {
            "filter": "all",
            "queue": None,
            "page": 1,
            "worker": None,
            "taskType": None,
            "priority": None,
            "sort": "updated",
            "tags": [],
            "search": None,
            "pageSize": 50,
            "count": "none",
            **supplied,
            "canCompleteHumanWait": not self._read_only,
        }
        return self._json_result(
            "SELECT workhorse.dashboard_tasks_v1(%s::jsonb) AS result",
            (json.dumps(query),),
        )

    def tasks_cursor(self, input: object, _actor: str) -> object:
        query = {**cast(Mapping[str, object], input), "canCompleteHumanWait": not self._read_only}
        return self._json_result(
            "SELECT workhorse.dashboard_tasks_cursor_v1(%s::jsonb) AS result",
            (json.dumps(query),),
        )

    def activity(self, input: object, _actor: str) -> object:
        value = self._read_rows(
            "SELECT workhorse.dashboard_activity_v1(%s::jsonb) AS result",
            (json.dumps(input),),
        )[0]["result"]
        return _iso(json.loads(value) if isinstance(value, str | bytes) else value)

    def task_facets(self, input: object, _actor: str) -> object:
        query: dict[str, object] = {"configuredWorkers": list(self._configured_workers)}
        # A filter menu names its list, and the procedure then reads only that list.
        facet = input.get("facet") if isinstance(input, dict) else None
        if isinstance(facet, str):
            query["facet"] = facet
        # With a search, the list holds only the values that contain the text.
        search = input.get("search") if isinstance(input, dict) else None
        if isinstance(search, str):
            query["search"] = search
        return self._json_result(
            "SELECT workhorse.dashboard_task_facets_v1(%s::jsonb) AS result",
            (json.dumps(query),),
        )

    def stats_export(self, input: object, _actor: str) -> object:
        # The SQL function applies each default, truncates and clamps each number, and reports it.
        query = _stats_export_query(input)
        return self._json_result(
            "SELECT workhorse.dashboard_stats_export_v1(%s::jsonb) AS result",
            (json.dumps(query),),
        )

    def queues(self, _input: object, _actor: str) -> object:
        page = cast(
            dict[str, object],
            self._json_result(
                "SELECT workhorse.dashboard_queues_v1(%s::jsonb) AS result",
                (json.dumps({"health": self._queue_health()}),),
            ),
        )
        # This host provides every queue mutation, so writable mode alone sets the flags.
        writable = not self._read_only
        return {
            **page,
            "canPause": writable,
            "canPurge": writable,
            "canSetTier": writable,
            "canSetHistory": writable,
        }

    def workers(self, _input: object, _actor: str) -> object:
        return self._json_result(
            "SELECT workhorse.dashboard_workers_v1(%s::jsonb) AS result",
            (
                json.dumps(
                    {
                        "configuredWorkers": list(self._configured_workers),
                        "canManageWorkers": not self._read_only,
                    }
                ),
            ),
        )

    def human_waits(self, _input: object, _actor: str) -> object:
        value = self._read_rows(
            "SELECT workhorse.dashboard_human_waits_v1(%s::jsonb) AS result",
            (
                json.dumps(
                    {
                        "canComplete": not self._read_only,
                        "canSignal": not self._read_only,
                        "health": self._queue_health(),
                    }
                ),
            ),
        )[0]["result"]
        return _iso(json.loads(value) if isinstance(value, str | bytes) else value)

    def _with_stack_redaction(self, input: object) -> dict[str, object]:
        # The host has already dropped each input key that the request schema does not declare,
        # so only the host option sets this key.
        return {
            **cast(Mapping[str, object], input),
            "redactErrorStacks": self._redact_error_stacks,
        }

    def events(self, input: object, _actor: str) -> object:
        value = self._read_rows(
            "SELECT workhorse.dashboard_events_v1(%s::jsonb) AS result",
            (json.dumps(self._with_stack_redaction(input)),),
        )[0]["result"]
        return _iso(json.loads(value) if isinstance(value, str | bytes) else value)

    def event_detail(self, input: object, _actor: str) -> object:
        value = self._read_rows(
            "SELECT workhorse.dashboard_event_detail_v1(%s::jsonb) AS result",
            (json.dumps(self._with_stack_redaction(input)),),
        )[0]["result"]
        if value is None:
            raise DashboardRPCError(404, "NOT_FOUND", "Event not found")
        return _iso(json.loads(value) if isinstance(value, str | bytes) else value)

    def task_detail(self, input: object, _actor: str) -> object:
        supplied = self._with_stack_redaction(input)
        value = self._read_rows(
            "SELECT workhorse.dashboard_task_detail_v1(%s::jsonb) AS result",
            (
                json.dumps(
                    {
                        **supplied,
                        "canSignal": not self._read_only,
                        "canCompleteHumanWait": not self._read_only,
                        "health": self._queue_health(),
                    }
                ),
            ),
        )[0]["result"]
        if value is None:
            raise DashboardRPCError(404, "NOT_FOUND", "Task not found")
        return _iso(json.loads(value) if isinstance(value, str | bytes) else value)

    def checkpoint_value(self, input: object, _actor: str) -> object:
        """Read one saved checkpoint value.

        Task detail withholds a value larger than it carries inline and reports its size, so an
        operator opens that one value here.
        """
        value = self._read_rows(
            "SELECT workhorse.dashboard_checkpoint_value_v1(%s::jsonb) AS result",
            (json.dumps(input),),
        )[0]["result"]
        if value is None:
            raise DashboardRPCError(404, "NOT_FOUND", "Checkpoint not found")
        return _iso(json.loads(value) if isinstance(value, str | bytes) else value)

    def task_value(self, input: object, _actor: str) -> object:
        """Read one task's whole payload or result.

        Task detail withholds either one when it is larger than it carries inline and reports its
        size, so an operator opens that one value here.
        """
        value = self._read_rows(
            "SELECT workhorse.dashboard_task_value_v1(%s::jsonb) AS result",
            (json.dumps(input),),
        )[0]["result"]
        if value is None:
            raise DashboardRPCError(404, "NOT_FOUND", "Task not found")
        return _iso(json.loads(value) if isinstance(value, str | bytes) else value)

    def settings(self, _input: object, _actor: str) -> object:
        value = self._read_rows(
            "SELECT workhorse.dashboard_settings_v1(%s::jsonb) AS result",
            (
                json.dumps(
                    {
                        "writable": not self._read_only,
                        "settingsController": True,
                        "health": self._queue_health(),
                    }
                ),
            ),
        )[0]["result"]
        return _iso(json.loads(value) if isinstance(value, str | bytes) else value)

    def system(self, input: object, _actor: str) -> object:
        value = self._read_rows(
            "SELECT workhorse.dashboard_system_v1(%s::jsonb) AS result",
            (
                json.dumps(
                    {**cast(Mapping[str, object], input or {}), "health": self._queue_health()}
                ),
            ),
        )[0]["result"]
        return _iso(json.loads(value) if isinstance(value, str | bytes) else value)

    def cron(self, _input: object, _actor: str) -> object:
        return self._json_result(
            "SELECT workhorse.dashboard_cron_v1(%s::jsonb) AS result",
            (json.dumps({"maintenanceLoops": self._maintenance_loops}),),
        )

    def preview_retention_policy(self, input: object, _actor: str) -> object:
        # The function merges the definition into the current policy and caps each count.
        return self._json_result(
            "SELECT workhorse.dashboard_retention_preview_v1(%s::jsonb) AS result",
            (json.dumps(input),),
        )

    def set_queue_paused(self, input: object, actor: str) -> object:
        value = cast(Mapping[str, object], input)
        audit = _admin_audit(value, actor)
        if value["paused"]:
            self._admin.pause_queue(cast(str, value["queue"]), audit)
        else:
            self._admin.resume_queue(cast(str, value["queue"]), audit)
        return {"paused": value["paused"]}

    def purge_queue(self, input: object, actor: str) -> object:
        value = cast(Mapping[str, object], input)
        count = self._admin.purge_queue(cast(str, value["queue"]), _admin_audit(value, actor))
        return {"deletedCount": count}

    def set_queue_tier(self, input: object, actor: str) -> object:
        value = cast(Mapping[str, object], input)
        try:
            tier = self._admin.set_queue_tier(
                cast(str, value["queue"]),
                cast(QueueTier, value["tier"]),
                _admin_audit(value, actor),
            )
        except FastTierUnsupportedError as error:
            # set_queue_tier_v1 names its guard in the error detail. This maps that name onto
            # the wire status and decides nothing itself.
            status = _REFUSED_TIER_STATUS.get(error.feature)
            if status is None:
                raise
            return {"status": status, "tier": None}
        return {"status": "set", "tier": tier}

    def set_queue_history(self, input: object, _actor: str) -> object:
        value = cast(Mapping[str, object], input)
        history = self._admin.set_queue_history(
            cast(str, value["queue"]),
            record_attempts=cast(bool | None, value.get("recordAttempts")),
            record_claims=cast(bool | None, value.get("recordClaims")),
        )
        return {"recordAttempts": history.record_attempts, "recordClaims": history.record_claims}

    def set_worker_paused(self, input: object, actor: str) -> object:
        value = cast(Mapping[str, object], input)
        result = self._admin.set_worker_paused(
            cast(str, value["workerId"]),
            cast(bool, value["paused"]),
            _admin_audit(value, actor),
        )
        if result is None:
            raise DashboardRPCError(404, "NOT_FOUND", "Worker not found")
        return {"paused": result.paused}

    def override_maintenance_policy(self, input: object, actor: str) -> None:
        value = cast(Mapping[str, object], input)
        definition = cast(Mapping[str, object], value["definition"])
        names = (
            "timezone",
            "partitionPreparationIntervalMs",
            "terminalCleanupIntervalMs",
            "historyRetentionLocalTime",
            "statisticsRollupIntervalMs",
            "statisticsGroupLimit",
            "statisticsRecomputeBuckets",
        )
        self._rows(
            """
            SELECT (policy).* FROM workhorse.override_maintenance_policy_v2(
              %s::text, %s::integer, %s::integer, %s::time,
              %s::integer, %s::integer, %s::integer, %s::text, %s::text, %s::text) policy
            """,
            (*(definition.get(name) for name in names), *_policy_audit(value, actor)),
        )

    def revert_maintenance_policy(self, input: object, actor: str) -> None:
        value = cast(Mapping[str, object], input)
        settings = cast(Sequence[str], value["settings"])
        self._rows(
            """
            SELECT (policy).* FROM workhorse.revert_maintenance_policy_v2(
              %s::text[], %s::text, %s::text, %s::text) policy
            """,
            ([_camel_to_snake(name) for name in settings], *_policy_audit(value, actor)),
        )

    def override_retention_policy(self, input: object, actor: str) -> None:
        value = cast(Mapping[str, object], input)
        definition = cast(Mapping[str, object], value["definition"])
        overrides = {_camel_to_snake(name): item for name, item in definition.items()}
        self._rows(
            """
            SELECT (policy).* FROM workhorse.override_retention_policy_v2(
              %s::jsonb, %s::text, %s::text, %s::text) policy
            """,
            (json.dumps(overrides), *_policy_audit(value, actor)),
        )

    def revert_retention_policy(self, input: object, actor: str) -> None:
        value = cast(Mapping[str, object], input)
        settings = cast(Sequence[str], value["settings"])
        self._rows(
            """
            SELECT (policy).* FROM workhorse.revert_retention_policy_v2(
              %s::text[], %s::text, %s::text, %s::text) policy
            """,
            ([_camel_to_snake(name) for name in settings], *_policy_audit(value, actor)),
        )

    def run_task_now(self, input: object, actor: str) -> object:
        value = cast(Mapping[str, object], input)
        audit = cast(Mapping[str, object], value["audit"])
        task_id = value["id"]
        row = self._rows(
            """
            SELECT status, state, run_at FROM workhorse.run_task_now_v1(
              %s::uuid, %s::text, %s::text, %s::text)
            """,
            (task_id, actor, audit["reason"], audit["requestId"]),
        )[0]
        if row["status"] == "not_found":
            raise DashboardRPCError(404, "NOT_FOUND", "Task not found")
        return {
            "status": row["status"],
            "id": str(task_id),
            "state": row["state"],
            "runAt": _iso(row["run_at"]),
        }

    def cancel_task(self, input: object, actor: str) -> object:
        value = cast(Mapping[str, object], input)
        audit = cast(Mapping[str, object], value["audit"])
        row = self._rows(
            """
            SELECT status, state, current_attempt, requested_at, requested_by, reason, finished_at
              FROM workhorse.cancel_v1(%s::uuid, %s::text, %s::text)
            """,
            (value["id"], actor, audit.get("reason")),
        )[0]
        # The queue counts and logs this result, so the dashboard writes the same count and record
        # (TypeScript calls the queue).
        _log_cancellation_processed(row, str(value["id"]))
        if row["status"] == "not_found":
            raise DashboardRPCError(404, "NOT_FOUND", "Task not found")
        return {
            "status": row["status"],
            "taskId": str(value["id"]),
            "state": row["state"],
            "currentAttempt": row["current_attempt"],
            "requestedAt": _iso(row["requested_at"]),
            "requestedBy": row["requested_by"],
            "reason": row["reason"],
            "finishedAt": _iso(row["finished_at"]),
        }

    def signal_task(self, input: object, actor: str) -> object:
        value = cast(Mapping[str, object], input)
        row = self._rows(
            """
            SELECT status, payload, delivered_at, delivered_by FROM workhorse.send_signal_v2(
              %s::uuid, %s::text, %s::jsonb, %s::text, %s::text)
            """,
            (
                value["id"],
                value["name"],
                json.dumps(value["payload"]),
                value["idempotencyKey"],
                actor,
            ),
        )[0]
        if row["status"] != "conflict":
            _log_signal_processed(str(value["id"]), str(value["name"]), str(row["status"]))
        if row["status"] == "not_found":
            raise DashboardRPCError(404, "NOT_FOUND", "Task not found")
        return {
            "status": row["status"],
            "taskId": str(value["id"]),
            "name": value["name"],
            "payload": row["payload"],
            "deliveredAt": _iso(row["delivered_at"]),
            "deliveredBy": row["delivered_by"],
        }

    def complete_human_wait(self, input: object, actor: str) -> object:
        value = cast(Mapping[str, object], input)
        row = self._rows(
            """
            SELECT status, result, completed_at, completed_by
              FROM workhorse.complete_human_wait_v1(
                %s::uuid, %s::text, %s::jsonb, %s::text, %s::text)
            """,
            (
                value["id"],
                value["name"],
                json.dumps(value["result"]),
                value["idempotencyKey"],
                actor,
            ),
        )[0]
        if row["status"] != "conflict":
            _log_human_wait_processed(str(value["id"]), str(value["name"]), str(row["status"]))
        if row["status"] == "not_found":
            raise DashboardRPCError(404, "NOT_FOUND", "Task not found")
        return {
            "status": row["status"],
            "taskId": str(value["id"]),
            "name": value["name"],
            "result": row["result"],
            "completedAt": _iso(row["completed_at"]),
            "completedBy": row["completed_by"],
        }

    @_redrive_errors()
    def redrive_task(self, input: object, actor: str) -> object:
        value = cast(Mapping[str, object], input)
        result = self._admin.redrive(cast(str, value["id"]), _admin_audit(value, actor))
        if result.status == "not_found":
            raise DashboardRPCError(404, "NOT_FOUND", "Task not found")
        return _redrive_result(result)

    @_redrive_errors()
    def redrive_dead_letters(self, input: object, actor: str, *, dry_run: bool = False) -> object:
        value = cast(Mapping[str, object], input)
        cursor = cast(Mapping[str, object] | None, value.get("cursor"))
        page = self._admin.redrive_many(
            DeadLetterFilter(
                queue=cast(str | None, value.get("queue")),
                type=cast(str | None, value.get("taskType")),
                tags=tuple(cast(Sequence[str], value.get("tags") or ())),
            ),
            _admin_audit(value, actor),
            BulkRedriveOptions(
                dry_run=dry_run,
                limit=cast(int, value.get("limit", BulkRedriveOptions.limit)),
                cursor=(
                    None
                    if cursor is None
                    else DeadLetterCursor(
                        cast(str, cursor["finishedAt"]), cast(str, cursor["taskId"])
                    )
                ),
            ),
        )
        next_cursor = page.next_cursor
        return {
            "results": [_redrive_result(result) for result in page.results],
            "nextCursor": (
                None
                if next_cursor is None
                else {"finishedAt": next_cursor.finished_at, "taskId": next_cursor.task_id}
            ),
        }

    # The task group procedures (ADR 0095) run the statements that generate-bindings.ts copies
    # from the TypeScript server, so every backend answers them with the same JSON.

    def task_groups(self, input: object, _actor: str) -> object:
        return self._json_result(_TASK_GROUPS_SQL, (json.dumps(input),))

    def task_group_detail(self, input: object, _actor: str) -> object:
        query = {**cast(Mapping[str, object], input), "canCancel": not self._read_only}
        value = self._json_result(_TASK_GROUP_DETAIL_SQL, (json.dumps(query),))
        if value is None:
            raise DashboardRPCError(404, "NOT_FOUND", "Task group not found")
        return value

    def cancel_task_group(self, input: object, actor: str) -> object:
        """Seal the group and cancel each member task that is not terminal.

        The authenticated actor is the actor of the cancel.
        """
        value = cast(Mapping[str, object], input)
        audit = _admin_audit(value, actor)
        request = {
            "id": value["id"],
            "actor": audit.actor,
            "reason": audit.reason,
            "requestId": audit.request_id,
        }
        group = self._mutation_json_result(_CANCEL_TASK_GROUP_SQL, (json.dumps(request),))
        if group is None:
            raise DashboardRPCError(404, "NOT_FOUND", "Task group not found")
        return group


def _stats_export_query(input: object) -> dict[str, object]:
    """The statsExport input with windowDays and pairLimit as the nearest doubles.

    JSON.parse in the TypeScript host reads each number as a double. The host already read each
    request number as ADR 0132 states. These two fields have no range, so this step makes each one
    an explicit double. A number past the double range is BAD_REQUEST, because JSON.parse reads it
    as infinity.
    """
    query = dict(input) if isinstance(input, dict) else {}
    for field in ("windowDays", "pairLimit"):
        value = query.get(field)
        if isinstance(value, bool) or not isinstance(value, int | float):
            continue
        try:
            number = float(value)
        except OverflowError:
            raise DashboardRPCError(
                400, "BAD_REQUEST", f"{field} must be inside the double range"
            ) from None
        # JSON.stringify writes -0 as 0.
        query[field] = 0.0 if number == 0 else number
    return query


def _camel_to_snake(value: str) -> str:
    return "".join(
        ("_" + character.lower()) if character.isupper() else character for character in value
    )


def _redrive_result(result: RedriveResult) -> dict[str, object]:
    return {
        "status": result.status,
        "sourceTaskId": result.source_task_id,
        "targetTaskId": result.target_task_id,
        "sourceState": result.source_state,
        "targetState": result.target_state,
        "requestedAt": _iso(result.requested_at),
    }


def _policy_audit(input: Mapping[str, object], actor: str) -> tuple[str, str, str]:
    """Return the actor, reason, and request ID that a settings mutation records.

    The actor is the actor of the request, as for queue control. The reason and the request ID
    come from the audit of the request.
    """
    audit = _admin_audit(input, actor)
    return audit.actor, audit.reason, audit.request_id


def _admin_audit(input: Mapping[str, object], actor: str) -> AdminAudit:
    audit = cast(Mapping[str, object], input["audit"])
    return AdminAudit(
        actor=actor,
        reason=cast(str, audit["reason"]),
        request_id=cast(str, audit["requestId"]),
    )
