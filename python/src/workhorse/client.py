from __future__ import annotations

import json
import threading
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator, Mapping, Sequence
from contextlib import asynccontextmanager, contextmanager
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING, Any, NoReturn, cast, get_args

from ._compatibility import (
    AsyncCachedCompatibilityCheck as _AsyncCachedCompatibilityCheck,
    CachedCompatibilityCheck as _CachedCompatibilityCheck,
    SyncRowExecutor as _SyncRowExecutor,
)
from ._contracts import (
    CONTRACT_DEFINITION as _CONTRACT_DEFINITION,
    apply_contract as _apply_contract,
    serialize_contracts as _serialize_contracts,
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
from ._external_waits import (
    encode_wait_value as _encode_wait_value,
    validate_idempotency_key as _validate_idempotency_key,
    validate_requested_by as _validate_requested_by,
    validate_wait_name as _validate_wait_name,
)
from ._fenced_write import (
    async_fenced_write_rows as _async_fenced_write_rows,
    fenced_write_rows as _fenced_write_rows,
)
from ._protocol import (
    check_handler_version as _check_handler_version,
    encode_request_values as _encode_request_values,
    serialize_request as _serialize_request,
    serialize_schedules as _serialize_schedules,
)
from ._statements import (
    MAX_BATCH_SIZE as _MAX_BATCH_SIZE,
    STATEMENTS as _STATEMENTS,
    DriverStatement as _DriverStatement,
)
from ._task_groups import (
    ADD as _ADD_TASK_GROUP_MEMBERS,
    CREATE as _CREATE_TASK_GROUP,
    FOR_TASK as _TASK_GROUP_FOR_TASK,
    GET as _GET_TASK_GROUP,
    LIST_MEMBERS as _LIST_TASK_GROUP_MEMBERS,
    SEAL as _SEAL_TASK_GROUP,
    callback_requests as _callback_requests,
    encode_callbacks as _encode_callbacks,
    group_name as _group_name,
    member_page as _member_page,
    member_parameters as _member_parameters,
    member_probe_parameters as _member_probe_parameters,
    one_task_group as _one_task_group,
    optional_task_group as _optional_task_group,
    task_group_link as _task_group_link,
)
from ._telemetry import (
    WorkhorseLogEvent as _WorkhorseLogEvent,
    emit_log as _emit_log,
    inject_trace_context as _inject_trace_context,
    log_enabled as _log_enabled,
    record_cancellation as _record_cancellation,
    record_enqueue as _record_enqueue,
)
from .errors import (
    HumanWaitIdempotencyConflictError,
    SignalIdempotencyConflictError,
    TaskContractValidationError,
    _translate_database_error,
)
from .types import (
    Budget,
    BudgetDefinition,
    CancelResult,
    ConcurrencyPolicy,
    ConcurrencyPolicyDefinition,
    EnqueueOptions,
    EnqueueRequest,
    EnqueueResult,
    HumanWaitCompletionResult,
    InboxSignalStatus,
    Json,
    PublishedTaskState,
    QueueHealth,
    RateLimit,
    RateLimitPolicy,
    RateLimitPolicyDefinition,
    ScheduleDefinition,
    SignalDeliveryResult,
    TaskGroup,
    TaskGroupBlockResult,
    TaskGroupBuilder,
    TaskGroupLink,
    TaskGroupMemberPage,
    TaskTypeContracts,
    TaskUpdateReceipt,
    TaskUpdateRequestStatus,
    _validate_task_group_add,
)

if TYPE_CHECKING:
    import psycopg

    from ._stdout_log import WorkerLogSink as _WorkerLogSink

    _SyncConnection = psycopg.Connection[Any]
    _AsyncPsycopgConnectionInput = psycopg.AsyncConnection[Any]
else:
    _SyncConnection = _PsycopgConnection
    _AsyncPsycopgConnectionInput = _AsyncPsycopgConnection


class Queue:
    """Synchronous enqueue client over a caller-owned Psycopg connection."""

    def __init__(self, connection: _SyncConnection, default_queue: str = "default") -> None:
        self._executor = _SyncExecutor(cast(_PsycopgConnection, connection))
        self.default_queue = default_queue
        self._compatibility = _CachedCompatibilityCheck(self._executor)
        self._contract_validators: dict[tuple[str, str], Any] = {}
        self._contracts = _ContractCache()
        self._contracts_enabled = False

    @classmethod
    def _from_executor(cls, executor: _SyncRowExecutor, default_queue: str = "default") -> Queue:
        instance = cls.__new__(cls)
        instance._executor = cast(_SyncExecutor, executor)
        instance.default_queue = default_queue
        instance._compatibility = _CachedCompatibilityCheck(executor)
        instance._contract_validators = {}
        instance._contracts = _ContractCache()
        instance._contracts_enabled = False
        return instance

    def enqueue(self, type: str, payload: Json, options: EnqueueOptions | None = None) -> str:
        return self.enqueue_with_result(type, payload, options).task_id

    def health(self) -> QueueHealth:
        """Read PostgreSQL's database-authoritative queue health snapshot."""
        self._compatibility.assert_compatible()
        row = _one_row(
            self._executor.rows(_STATEMENTS.health, (_health_window_start(),)),
            "workhorse.queue_health_v1",
        )
        return _health_document(row.get("snapshot"))

    def cancel(
        self,
        task_id: str,
        *,
        requested_by: str | None = None,
        reason: str | None = None,
    ) -> CancelResult:
        """Request cooperative cancellation with optional audit attribution."""
        self._compatibility.assert_compatible()
        row = _one_row(
            self._executor.rows(_STATEMENTS.cancel, (task_id, requested_by, reason)),
            "workhorse.cancel_v1",
        )
        return _cancel_result(row, task_id)

    def enqueue_with_result(
        self, type: str, payload: Json, options: EnqueueOptions | None = None
    ) -> EnqueueResult:
        return self.enqueue_many_with_results(
            [EnqueueRequest(type, payload, options or EnqueueOptions())]
        )[0]

    def enqueue_many(self, requests: Sequence[EnqueueRequest]) -> list[str]:
        return [result.task_id for result in self.enqueue_many_with_results(requests)]

    def enqueue_many_with_results(self, requests: Sequence[EnqueueRequest]) -> list[EnqueueResult]:
        if not requests:
            return []
        if len(requests) > _MAX_BATCH_SIZE:
            raise ValueError(f"enqueue_many accepts at most {_MAX_BATCH_SIZE} requests")
        return self._submit_requests(
            requests,
            lambda encoded, values: self._executor.rows(_enqueue_statement(values), (encoded,)),
        )

    def _submit_requests(
        self,
        requests: Sequence[EnqueueRequest],
        submit: Callable[[str, list[dict[str, Json]]], list[_Row]],
        log_sink: _WorkerLogSink | None = None,
        *,
        callback_count: int = 0,
    ) -> list[EnqueueResult]:
        """Submit the requests and return one result per task, excluding group callbacks.

        ``submit`` receives the encoded batch and the serialized values. On a contract mismatch,
        PostgreSQL enqueued nothing: the client reloads the named contracts and submits once more.
        ``log_sink`` is the sink of the worker that submits, for a durable call of a handler
        context. Without it, the records go to ``emit_log`` (ADR 0131 section 1).
        """
        # Serialization checks the options first, so an invalid request sends no statement.
        values = _serialize_batch(requests, self.default_queue)
        self._compatibility.assert_compatible()
        # An operator can select a version the cached definition rejects after sync_contracts().
        # That payload never reaches enqueue_many_v1, so a type reloads before the queue reports
        # the rejection, unless this call already read its definition.
        loaded: set[str] = set()
        # A concurrent load can publish an older read and win the shared cache from this call's
        # load, so later items of this call validate against the definition this call read.
        definitions: dict[str, _Row | None] = {}
        for attempt in range(2):
            if attempt:
                values = _serialize_batch(requests, self.default_queue)
            for request, value in zip(requests, values, strict=True):
                if request.type in definitions:
                    definition = definitions[request.type]
                else:
                    definition = self._contract_definition(request.type, loaded)
                    definitions[request.type] = definition
                if definition is None:
                    continue
                try:
                    _apply_contract(
                        definition, request.type, request.payload, value, self._contract_validators
                    )
                except TaskContractValidationError:
                    if request.type in loaded:
                        raise
                    loaded.add(request.type)
                    definition = self._reload_contract(request.type)
                    definitions[request.type] = definition
                    if definition is not None:
                        _apply_contract(
                            definition,
                            request.type,
                            request.payload,
                            value,
                            self._contract_validators,
                        )
            try:
                rows = submit(_encode_request_values(values), values)
            except Exception as error:
                _raise_translated(error)
            stale_types = _contract_mismatch(rows)
            if stale_types is None:
                # Check every result first, as TypeScript does, so a batch whose answer is invalid
                # writes no record and counts nothing.
                results = _results(rows, len(requests) - callback_count)
                _log_enqueue_outcomes(results, requests, self.default_queue, log_sink)
                return results
            for task_type in stale_types:
                loaded.add(task_type)
                definitions[task_type] = self._reload_contract(task_type)
        raise RuntimeError(_CONTRACT_POLICY_CHANGED)

    def _contract_definition(self, task_type: str, loaded: set[str]) -> _Row | None:
        """Return the cached contract, loading it once; unsynced queues use reported types only.

        A type this call loads joins ``loaded``.
        """
        try:
            return self._contracts.get(task_type)
        except KeyError:
            if not self._contracts_enabled:
                return None
        definition = self._reload_contract(task_type)
        loaded.add(task_type)
        return definition

    def _reload_contract(self, task_type: str) -> _Row | None:
        load = self._contracts.start_load(task_type)
        definition = self._load_contract(task_type)
        self._contracts.publish(task_type, load, definition)
        return definition

    def _load_contract(self, task_type: str) -> _Row | None:
        rows = self._executor.rows(_CONTRACT_DEFINITION, (task_type, None))
        return rows[0] if rows else None

    def sync_schedules(
        self,
        namespace: str,
        definitions: Sequence[ScheduleDefinition],
        *,
        prune: bool = True,
    ) -> None:
        # A value that JSON cannot hold fails here, before any statement.
        values = _serialize_schedules(definitions, self.default_queue)
        self._compatibility.assert_compatible()
        # Each type's current contract comes from PostgreSQL, not the cache: firing an occurrence
        # never checks the contract policy, so a stale version would persist on every occurrence.
        contracts: dict[str, _Row | None] = {}
        for value in values:
            task_type = cast(str, value["type"])
            if task_type not in contracts:
                contracts[task_type] = self._load_contract(task_type)
            definition = contracts[task_type]
            if definition is not None:
                _apply_contract(
                    definition, task_type, value["payload"], value, self._contract_validators
                )
        payload = _encode_request_values(values)
        self._executor.rows(_STATEMENTS.sync_schedules, (namespace, payload, prune))
        _log_schedules_synchronized(namespace, len(definitions))

    def sync_concurrency_policies(
        self,
        namespace: str,
        definitions: Sequence[ConcurrencyPolicyDefinition],
        *,
        prune: bool = True,
    ) -> list[ConcurrencyPolicy]:
        self._compatibility.assert_compatible()
        rows = _fenced_write_rows(
            self._executor,
            _STATEMENTS.sync_concurrency_policies,
            (namespace, _concurrency_policy_payload(definitions), prune),
        )
        return [_concurrency_policy(row) for row in rows]

    def list_concurrency_policies(self, queue_names: Sequence[str] = ()) -> list[ConcurrencyPolicy]:
        rows = self._executor.rows(_STATEMENTS.list_concurrency_policies, (list(queue_names),))
        return [_concurrency_policy(row) for row in rows]

    def sync_rate_limit_policies(
        self,
        namespace: str,
        definitions: Sequence[RateLimitPolicyDefinition],
        *,
        prune: bool = True,
    ) -> list[RateLimitPolicy]:
        self._compatibility.assert_compatible()
        rows = self._executor.rows(
            _STATEMENTS.sync_rate_limit_policies,
            (namespace, _rate_limit_policy_payload(definitions), prune),
        )
        return [_rate_limit_policy(row) for row in rows]

    def list_rate_limit_policies(self, queue_names: Sequence[str] = ()) -> list[RateLimitPolicy]:
        names = list(queue_names)
        rows = self._executor.rows(_STATEMENTS.list_rate_limit_policies, (names,))
        return [_rate_limit_policy(row) for row in rows]

    def sync_budgets(
        self,
        namespace: str,
        definitions: Sequence[BudgetDefinition],
        *,
        prune: bool = True,
    ) -> list[Budget]:
        self._compatibility.assert_compatible()
        rows = self._executor.rows(
            _STATEMENTS.sync_budgets,
            (namespace, _budget_payload(definitions), prune),
        )
        return [_budget(row) for row in rows]

    def list_budgets(self, budget_names: Sequence[str] = ()) -> list[Budget]:
        rows = self._executor.rows(_STATEMENTS.list_budgets, (list(budget_names),))
        return [_budget(row) for row in rows]

    def sync_contracts(self, contracts: Mapping[str, TaskTypeContracts]) -> None:
        # A schema number that JSON cannot hold fails here, before any statement.
        payload = json.dumps(
            _serialize_contracts(contracts), separators=(",", ":"), allow_nan=False
        )
        self._compatibility.assert_compatible()
        self._executor.rows(_STATEMENTS.sync_contracts, (payload,))
        self._contracts.clear()
        self._contracts_enabled = True

    def get_task_state(self, task_id: str) -> PublishedTaskState | None:
        """Read only the state that a live task explicitly published."""
        self._compatibility.assert_compatible()
        return _published_state(self._executor.rows(_STATEMENTS.get_task_state, (task_id,)))

    def request_task_update(
        self,
        task_id: str,
        input: Json,
        *,
        expected_handler_version: str,
        request_id: str,
        requested_by: str,
    ) -> TaskUpdateRequestStatus:
        """Submit one update. Keep the same request UUID and input on a retry."""
        parameters = _update_parameters(
            task_id, expected_handler_version, request_id, requested_by, input
        )
        self._compatibility.assert_compatible()
        return _update_status(self._executor.rows(_STATEMENTS.request_task_update, parameters))

    def get_task_update(self, task_id: str, request_id: str) -> TaskUpdateReceipt | None:
        """Read a receipt. A missing receipt does not mean it is safe to submit again."""
        self._compatibility.assert_compatible()
        return _update_receipt(
            self._executor.rows(_STATEMENTS.get_task_update, (task_id, request_id))
        )

    def send_signal(
        self,
        task_id: str,
        name: str,
        payload: Json,
        *,
        idempotency_key: str,
        requested_by: str,
    ) -> SignalDeliveryResult:
        parameters = _signal_parameters(task_id, name, payload, idempotency_key, requested_by)
        self._compatibility.assert_compatible()
        row = _one_row(
            self._executor.rows(_STATEMENTS.send_signal, parameters),
            "workhorse.send_signal_v2",
        )
        return _signal_result(row, task_id, name)

    def send_inbox_signal(
        self,
        task_id: str,
        name: str,
        payload: Json,
        *,
        idempotency_key: str,
        requested_by: str,
        expected_handler_version: str,
    ) -> InboxSignalStatus:
        parameters = _inbox_signal_parameters(
            task_id, name, payload, idempotency_key, requested_by, expected_handler_version
        )
        self._compatibility.assert_compatible()
        row = _one_row(
            self._executor.rows(_STATEMENTS.send_inbox_signal, parameters),
            "workhorse.send_inbox_signal_v1",
        )
        return cast(InboxSignalStatus, _signal_status(row, task_id, name, inbox=True))

    def complete_human_wait(
        self,
        task_id: str,
        name: str,
        result: Json,
        *,
        idempotency_key: str,
        requested_by: str,
    ) -> HumanWaitCompletionResult:
        parameters = _human_parameters(task_id, name, result, idempotency_key, requested_by)
        self._compatibility.assert_compatible()
        row = _one_row(
            self._executor.rows(_STATEMENTS.complete_human_wait, parameters),
            "workhorse.complete_human_wait_v1",
        )
        return _human_result(row, task_id, name)

    def create_task_group(
        self,
        *,
        on_finish: EnqueueRequest | None = None,
        on_success: EnqueueRequest | None = None,
        on_failure: EnqueueRequest | None = None,
        name: str | None = None,
    ) -> TaskGroup:
        """Create an open task group (ADR 0095).

        Add tasks with ``add_to_task_group``, then seal the group with ``seal_task_group``. When
        the group is sealed and every member task is finished, Workhorse enqueues the callbacks
        that the result selects. Each callback is an enqueue request without enqueue idempotency,
        debounce, or throttle.

        ``name`` is a label for a person, for example ``nightly import 2026-12-09``. It is not
        unique, and no call changes it. Workhorse trims space characters from it. The trimmed name
        must have 1 to 200 characters, or the create call fails.
        """
        group, _tasks = self._create_task_group(
            (on_finish, on_success, on_failure), _group_name(name), [], False
        )
        return group

    @contextmanager
    def task_group(
        self,
        *,
        on_finish: EnqueueRequest | None = None,
        on_success: EnqueueRequest | None = None,
        on_failure: EnqueueRequest | None = None,
        name: str | None = None,
    ) -> Iterator[TaskGroupBuilder]:
        """Create a task group, add the tasks the block collects, and seal the group.

        One statement does all three when the block exits without an error, so they share one
        transaction. A group with no tasks finishes at the seal. ``builder.result`` holds the
        group and the enqueue results after the block.

        ``name`` is a label for a person, for example ``nightly import 2026-12-09``. It is not
        unique, and no call changes it. Workhorse trims space characters from it. The trimmed name
        must have 1 to 200 characters, or the create call fails.
        """
        callbacks = _callback_requests(on_finish, on_success, on_failure)
        group_name = _group_name(name)
        builder = TaskGroupBuilder()
        yield builder
        group, tasks = self._create_task_group(
            (on_finish, on_success, on_failure), group_name, builder._requests, True, callbacks
        )
        builder._result = TaskGroupBlockResult(group, tuple(tasks))

    def _create_task_group(
        self,
        callbacks: tuple[EnqueueRequest | None, EnqueueRequest | None, EnqueueRequest | None],
        name: str | None,
        requests: Sequence[EnqueueRequest],
        seal: bool,
        checked: list[tuple[str, EnqueueRequest]] | None = None,
    ) -> tuple[TaskGroup, list[EnqueueResult]]:
        requested = checked if checked is not None else _callback_requests(*callbacks)
        group_ids: list[object] = []

        def submit(_encoded: str, values: list[dict[str, Json]]) -> list[_Row]:
            members = _encode_request_values(values[: len(requests)])
            document = _encode_callbacks(requested, values[len(requests) :])
            rows = self._executor.rows(_CREATE_TASK_GROUP, (document, members, seal, name))
            group_ids[:] = [rows[0]["group_id"]] if rows else []
            return rows

        # A contract mismatch of a member or a callback creates nothing, and the retry serializes
        # the callbacks again under the contract versions the mismatch refreshed.
        results = self._submit_requests(
            [*requests, *(request for _key, request in requested)],
            submit,
            callback_count=len(requested),
        )
        if not group_ids or group_ids[0] is None:
            raise RuntimeError("PostgreSQL created no task group")
        group_id = str(group_ids[0])
        group = self.get_task_group(group_id)
        if group is None:
            raise RuntimeError(f"Task group {group_id} disappeared after its creation")
        return group, results

    def add_to_task_group(
        self, group_id: str, requests: Sequence[EnqueueRequest]
    ) -> list[EnqueueResult]:
        """Enqueue up to 1,000 tasks as members of an open group.

        A sealed group accepts tasks only from a running member task, through its handler context.
        """
        return self._add_to_task_group(group_id, requests, None)

    def _add_to_task_group(
        self,
        group_id: str,
        requests: Sequence[EnqueueRequest],
        member: tuple[str, str, int] | None,
        log_sink: _WorkerLogSink | None = None,
    ) -> list[EnqueueResult]:
        """Add ``requests`` to the group. A running member task gives ``member`` (its task ID,
        worker ID, and fence) and the sink of its worker, so the enqueue records are worker
        records."""
        _validate_task_group_add(requests)
        if not requests:
            return []
        task_id, worker_id, fence_token = member or (None, None, None)
        return self._submit_requests(
            requests,
            lambda encoded, _values: self._executor.rows(
                _ADD_TASK_GROUP_MEMBERS, (group_id, encoded, task_id, worker_id, fence_token)
            ),
            log_sink,
        )

    def seal_task_group(self, group_id: str) -> TaskGroup:
        """Seal an open group. Sealing a sealed or finished group changes nothing."""
        self._compatibility.assert_compatible()
        return _one_task_group(
            self._executor.rows(_SEAL_TASK_GROUP, (group_id,)), "workhorse.seal_task_group_v2"
        )

    def get_task_group(self, group_id: str) -> TaskGroup | None:
        return _optional_task_group(self._executor.rows(_GET_TASK_GROUP, (group_id,)))

    def list_task_group_members(
        self, group_id: str, *, after: int = 0, limit: int = 100
    ) -> TaskGroupMemberPage:
        """Read the member tasks of a group in the order they joined, one page at a time."""
        rows = self._executor.rows(
            _LIST_TASK_GROUP_MEMBERS, _member_parameters(group_id, after, limit)
        )
        probe = _member_probe_parameters(group_id, rows, limit)
        return _member_page(
            rows, probe is not None and bool(self._executor.rows(_LIST_TASK_GROUP_MEMBERS, probe))
        )

    def find_task_group(self, task_id: str) -> TaskGroupLink | None:
        """The group a task is a member of, or whose callback the task is."""
        return _task_group_link(self._executor.rows(_TASK_GROUP_FOR_TASK, (task_id,)))


class AsyncQueue:
    """Asynchronous enqueue client over a caller-owned Psycopg or asyncpg connection."""

    def __init__(
        self,
        executor: _AsyncPsycopgExecutor | _AsyncpgExecutor,
        default_queue: str = "default",
    ) -> None:
        self._executor = executor
        self.default_queue = default_queue
        self._compatibility = _AsyncCachedCompatibilityCheck(executor)
        self._contract_validators: dict[tuple[str, str], Any] = {}
        self._contracts = _ContractCache()
        self._contracts_enabled = False

    @classmethod
    def from_psycopg(
        cls, connection: _AsyncPsycopgConnectionInput, default_queue: str = "default"
    ) -> AsyncQueue:
        return cls(_AsyncPsycopgExecutor(cast(_AsyncPsycopgConnection, connection)), default_queue)

    @classmethod
    def from_asyncpg(
        cls, connection: _AsyncpgConnection, default_queue: str = "default"
    ) -> AsyncQueue:
        return cls(_AsyncpgExecutor(connection), default_queue)

    async def enqueue(self, type: str, payload: Json, options: EnqueueOptions | None = None) -> str:
        return (await self.enqueue_with_result(type, payload, options)).task_id

    async def health(self) -> QueueHealth:
        """Read PostgreSQL's database-authoritative queue health snapshot."""
        await self._compatibility.assert_compatible()
        row = _one_row(
            await self._executor.rows(_STATEMENTS.health, (_health_window_start(),)),
            "workhorse.queue_health_v1",
        )
        return _health_document(row.get("snapshot"))

    async def cancel(
        self,
        task_id: str,
        *,
        requested_by: str | None = None,
        reason: str | None = None,
    ) -> CancelResult:
        """Request cooperative cancellation with optional audit attribution."""
        await self._compatibility.assert_compatible()
        row = _one_row(
            await self._executor.rows(_STATEMENTS.cancel, (task_id, requested_by, reason)),
            "workhorse.cancel_v1",
        )
        return _cancel_result(row, task_id)

    async def enqueue_with_result(
        self, type: str, payload: Json, options: EnqueueOptions | None = None
    ) -> EnqueueResult:
        return (
            await self.enqueue_many_with_results(
                [EnqueueRequest(type, payload, options or EnqueueOptions())]
            )
        )[0]

    async def enqueue_many(self, requests: Sequence[EnqueueRequest]) -> list[str]:
        return [result.task_id for result in await self.enqueue_many_with_results(requests)]

    async def enqueue_many_with_results(
        self, requests: Sequence[EnqueueRequest]
    ) -> list[EnqueueResult]:
        if not requests:
            return []
        if len(requests) > _MAX_BATCH_SIZE:
            raise ValueError(f"enqueue_many accepts at most {_MAX_BATCH_SIZE} requests")
        return await self._submit_requests(
            requests,
            lambda encoded, values: self._executor.rows(_enqueue_statement(values), (encoded,)),
        )

    async def _submit_requests(
        self,
        requests: Sequence[EnqueueRequest],
        submit: Callable[[str, list[dict[str, Json]]], Awaitable[list[_Row]]],
        *,
        callback_count: int = 0,
    ) -> list[EnqueueResult]:
        """Submit the requests and return one result per task, excluding group callbacks.

        ``submit`` receives the encoded batch and the serialized values. On a contract mismatch,
        PostgreSQL enqueued nothing: the client reloads the named contracts and submits once more.
        """
        # Serialization checks the options first, so an invalid request sends no statement.
        values = _serialize_batch(requests, self.default_queue)
        await self._compatibility.assert_compatible()
        # An operator can select a version the cached definition rejects after sync_contracts().
        # That payload never reaches enqueue_many_v1, so a type reloads before the queue reports
        # the rejection, unless this call already read its definition.
        loaded: set[str] = set()
        # A concurrent load can publish an older read and win the shared cache from this call's
        # load, so later items of this call validate against the definition this call read.
        definitions: dict[str, _Row | None] = {}
        for attempt in range(2):
            if attempt:
                values = _serialize_batch(requests, self.default_queue)
            for request, value in zip(requests, values, strict=True):
                if request.type in definitions:
                    definition = definitions[request.type]
                else:
                    definition = await self._contract_definition(request.type, loaded)
                    definitions[request.type] = definition
                if definition is None:
                    continue
                try:
                    _apply_contract(
                        definition, request.type, request.payload, value, self._contract_validators
                    )
                except TaskContractValidationError:
                    if request.type in loaded:
                        raise
                    loaded.add(request.type)
                    definition = await self._reload_contract(request.type)
                    definitions[request.type] = definition
                    if definition is not None:
                        _apply_contract(
                            definition,
                            request.type,
                            request.payload,
                            value,
                            self._contract_validators,
                        )
            try:
                rows = await submit(_encode_request_values(values), values)
            except Exception as error:
                _raise_translated(error)
            stale_types = _contract_mismatch(rows)
            if stale_types is None:
                # Check every result first, as TypeScript does, so a batch whose answer is invalid
                # writes no record and counts nothing.
                results = _results(rows, len(requests) - callback_count)
                _log_enqueue_outcomes(results, requests, self.default_queue)
                return results
            for task_type in stale_types:
                loaded.add(task_type)
                definitions[task_type] = await self._reload_contract(task_type)
        raise RuntimeError(_CONTRACT_POLICY_CHANGED)

    async def _contract_definition(self, task_type: str, loaded: set[str]) -> _Row | None:
        """Return the cached contract, loading it once; unsynced queues use reported types only.

        A type this call loads joins ``loaded``.
        """
        try:
            return self._contracts.get(task_type)
        except KeyError:
            if not self._contracts_enabled:
                return None
        definition = await self._reload_contract(task_type)
        loaded.add(task_type)
        return definition

    async def _reload_contract(self, task_type: str) -> _Row | None:
        load = self._contracts.start_load(task_type)
        definition = await self._load_contract(task_type)
        self._contracts.publish(task_type, load, definition)
        return definition

    async def _load_contract(self, task_type: str) -> _Row | None:
        rows = await self._executor.rows(_CONTRACT_DEFINITION, (task_type, None))
        return rows[0] if rows else None

    async def sync_schedules(
        self,
        namespace: str,
        definitions: Sequence[ScheduleDefinition],
        *,
        prune: bool = True,
    ) -> None:
        # A value that JSON cannot hold fails here, before any statement.
        values = _serialize_schedules(definitions, self.default_queue)
        await self._compatibility.assert_compatible()
        # Each type's current contract comes from PostgreSQL, not the cache: firing an occurrence
        # never checks the contract policy, so a stale version would persist on every occurrence.
        contracts: dict[str, _Row | None] = {}
        for value in values:
            task_type = cast(str, value["type"])
            if task_type not in contracts:
                contracts[task_type] = await self._load_contract(task_type)
            definition = contracts[task_type]
            if definition is not None:
                _apply_contract(
                    definition, task_type, value["payload"], value, self._contract_validators
                )
        payload = _encode_request_values(values)
        await self._executor.rows(_STATEMENTS.sync_schedules, (namespace, payload, prune))
        _log_schedules_synchronized(namespace, len(definitions))

    async def sync_concurrency_policies(
        self,
        namespace: str,
        definitions: Sequence[ConcurrencyPolicyDefinition],
        *,
        prune: bool = True,
    ) -> list[ConcurrencyPolicy]:
        await self._compatibility.assert_compatible()
        rows = await _async_fenced_write_rows(
            self._executor,
            _STATEMENTS.sync_concurrency_policies,
            (namespace, _concurrency_policy_payload(definitions), prune),
        )
        return [_concurrency_policy(row) for row in rows]

    async def list_concurrency_policies(
        self, queue_names: Sequence[str] = ()
    ) -> list[ConcurrencyPolicy]:
        names = list(queue_names)
        rows = await self._executor.rows(_STATEMENTS.list_concurrency_policies, (names,))
        return [_concurrency_policy(row) for row in rows]

    async def sync_rate_limit_policies(
        self,
        namespace: str,
        definitions: Sequence[RateLimitPolicyDefinition],
        *,
        prune: bool = True,
    ) -> list[RateLimitPolicy]:
        await self._compatibility.assert_compatible()
        rows = await self._executor.rows(
            _STATEMENTS.sync_rate_limit_policies,
            (namespace, _rate_limit_policy_payload(definitions), prune),
        )
        return [_rate_limit_policy(row) for row in rows]

    async def list_rate_limit_policies(
        self, queue_names: Sequence[str] = ()
    ) -> list[RateLimitPolicy]:
        names = list(queue_names)
        rows = await self._executor.rows(_STATEMENTS.list_rate_limit_policies, (names,))
        return [_rate_limit_policy(row) for row in rows]

    async def sync_budgets(
        self,
        namespace: str,
        definitions: Sequence[BudgetDefinition],
        *,
        prune: bool = True,
    ) -> list[Budget]:
        await self._compatibility.assert_compatible()
        rows = await self._executor.rows(
            _STATEMENTS.sync_budgets,
            (namespace, _budget_payload(definitions), prune),
        )
        return [_budget(row) for row in rows]

    async def list_budgets(self, budget_names: Sequence[str] = ()) -> list[Budget]:
        names = list(budget_names)
        rows = await self._executor.rows(_STATEMENTS.list_budgets, (names,))
        return [_budget(row) for row in rows]

    async def sync_contracts(self, contracts: Mapping[str, TaskTypeContracts]) -> None:
        # A schema number that JSON cannot hold fails here, before any statement.
        payload = json.dumps(
            _serialize_contracts(contracts), separators=(",", ":"), allow_nan=False
        )
        await self._compatibility.assert_compatible()
        await self._executor.rows(_STATEMENTS.sync_contracts, (payload,))
        self._contracts.clear()
        self._contracts_enabled = True

    async def get_task_state(self, task_id: str) -> PublishedTaskState | None:
        """Read only the state that a live task explicitly published."""
        await self._compatibility.assert_compatible()
        return _published_state(await self._executor.rows(_STATEMENTS.get_task_state, (task_id,)))

    async def request_task_update(
        self,
        task_id: str,
        input: Json,
        *,
        expected_handler_version: str,
        request_id: str,
        requested_by: str,
    ) -> TaskUpdateRequestStatus:
        """Submit one update. Keep the same request UUID and input on a retry."""
        parameters = _update_parameters(
            task_id, expected_handler_version, request_id, requested_by, input
        )
        await self._compatibility.assert_compatible()
        return _update_status(
            await self._executor.rows(_STATEMENTS.request_task_update, parameters)
        )

    async def get_task_update(self, task_id: str, request_id: str) -> TaskUpdateReceipt | None:
        """Read a receipt. A missing receipt does not mean it is safe to submit again."""
        await self._compatibility.assert_compatible()
        return _update_receipt(
            await self._executor.rows(_STATEMENTS.get_task_update, (task_id, request_id))
        )

    async def send_signal(
        self,
        task_id: str,
        name: str,
        payload: Json,
        *,
        idempotency_key: str,
        requested_by: str,
    ) -> SignalDeliveryResult:
        parameters = _signal_parameters(task_id, name, payload, idempotency_key, requested_by)
        await self._compatibility.assert_compatible()
        row = _one_row(
            await self._executor.rows(_STATEMENTS.send_signal, parameters),
            "workhorse.send_signal_v2",
        )
        return _signal_result(row, task_id, name)

    async def send_inbox_signal(
        self,
        task_id: str,
        name: str,
        payload: Json,
        *,
        idempotency_key: str,
        requested_by: str,
        expected_handler_version: str,
    ) -> InboxSignalStatus:
        parameters = _inbox_signal_parameters(
            task_id, name, payload, idempotency_key, requested_by, expected_handler_version
        )
        await self._compatibility.assert_compatible()
        row = _one_row(
            await self._executor.rows(_STATEMENTS.send_inbox_signal, parameters),
            "workhorse.send_inbox_signal_v1",
        )
        return cast(InboxSignalStatus, _signal_status(row, task_id, name, inbox=True))

    async def complete_human_wait(
        self,
        task_id: str,
        name: str,
        result: Json,
        *,
        idempotency_key: str,
        requested_by: str,
    ) -> HumanWaitCompletionResult:
        parameters = _human_parameters(task_id, name, result, idempotency_key, requested_by)
        await self._compatibility.assert_compatible()
        row = _one_row(
            await self._executor.rows(_STATEMENTS.complete_human_wait, parameters),
            "workhorse.complete_human_wait_v1",
        )
        return _human_result(row, task_id, name)

    async def create_task_group(
        self,
        *,
        on_finish: EnqueueRequest | None = None,
        on_success: EnqueueRequest | None = None,
        on_failure: EnqueueRequest | None = None,
        name: str | None = None,
    ) -> TaskGroup:
        """Create an open task group (ADR 0095).

        Add tasks with ``add_to_task_group``, then seal the group with ``seal_task_group``. When
        the group is sealed and every member task is finished, Workhorse enqueues the callbacks
        that the result selects. Each callback is an enqueue request without enqueue idempotency,
        debounce, or throttle.

        ``name`` is a label for a person, for example ``nightly import 2026-12-09``. It is not
        unique, and no call changes it. Workhorse trims space characters from it. The trimmed name
        must have 1 to 200 characters, or the create call fails.
        """
        group, _tasks = await self._create_task_group(
            (on_finish, on_success, on_failure), _group_name(name), [], False
        )
        return group

    @asynccontextmanager
    async def task_group(
        self,
        *,
        on_finish: EnqueueRequest | None = None,
        on_success: EnqueueRequest | None = None,
        on_failure: EnqueueRequest | None = None,
        name: str | None = None,
    ) -> AsyncIterator[TaskGroupBuilder]:
        """Create a task group, add the tasks the block collects, and seal the group.

        One statement does all three when the block exits without an error, so they share one
        transaction. A group with no tasks finishes at the seal. ``builder.result`` holds the
        group and the enqueue results after the block.

        ``name`` is a label for a person, for example ``nightly import 2026-12-09``. It is not
        unique, and no call changes it. Workhorse trims space characters from it. The trimmed name
        must have 1 to 200 characters, or the create call fails.
        """
        callbacks = _callback_requests(on_finish, on_success, on_failure)
        group_name = _group_name(name)
        builder = TaskGroupBuilder()
        yield builder
        group, tasks = await self._create_task_group(
            (on_finish, on_success, on_failure), group_name, builder._requests, True, callbacks
        )
        builder._result = TaskGroupBlockResult(group, tuple(tasks))

    async def _create_task_group(
        self,
        callbacks: tuple[EnqueueRequest | None, EnqueueRequest | None, EnqueueRequest | None],
        name: str | None,
        requests: Sequence[EnqueueRequest],
        seal: bool,
        checked: list[tuple[str, EnqueueRequest]] | None = None,
    ) -> tuple[TaskGroup, list[EnqueueResult]]:
        requested = checked if checked is not None else _callback_requests(*callbacks)
        group_ids: list[object] = []

        async def submit(_encoded: str, values: list[dict[str, Json]]) -> list[_Row]:
            members = _encode_request_values(values[: len(requests)])
            document = _encode_callbacks(requested, values[len(requests) :])
            rows = await self._executor.rows(_CREATE_TASK_GROUP, (document, members, seal, name))
            group_ids[:] = [rows[0]["group_id"]] if rows else []
            return rows

        # A contract mismatch of a member or a callback creates nothing, and the retry serializes
        # the callbacks again under the contract versions the mismatch refreshed.
        results = await self._submit_requests(
            [*requests, *(request for _key, request in requested)],
            submit,
            callback_count=len(requested),
        )
        if not group_ids or group_ids[0] is None:
            raise RuntimeError("PostgreSQL created no task group")
        group_id = str(group_ids[0])
        group = await self.get_task_group(group_id)
        if group is None:
            raise RuntimeError(f"Task group {group_id} disappeared after its creation")
        return group, results

    async def add_to_task_group(
        self, group_id: str, requests: Sequence[EnqueueRequest]
    ) -> list[EnqueueResult]:
        """Enqueue up to 1,000 tasks as members of an open group.

        A sealed group accepts tasks only from a running member task, through its handler context.
        """
        return await self._add_to_task_group(group_id, requests, None)

    async def _add_to_task_group(
        self,
        group_id: str,
        requests: Sequence[EnqueueRequest],
        member: tuple[str, str, int] | None,
    ) -> list[EnqueueResult]:
        _validate_task_group_add(requests)
        if not requests:
            return []
        task_id, worker_id, fence_token = member or (None, None, None)
        return await self._submit_requests(
            requests,
            lambda encoded, _values: self._executor.rows(
                _ADD_TASK_GROUP_MEMBERS, (group_id, encoded, task_id, worker_id, fence_token)
            ),
        )

    async def seal_task_group(self, group_id: str) -> TaskGroup:
        """Seal an open group. Sealing a sealed or finished group changes nothing."""
        await self._compatibility.assert_compatible()
        return _one_task_group(
            await self._executor.rows(_SEAL_TASK_GROUP, (group_id,)), "workhorse.seal_task_group_v2"
        )

    async def get_task_group(self, group_id: str) -> TaskGroup | None:
        return _optional_task_group(await self._executor.rows(_GET_TASK_GROUP, (group_id,)))

    async def list_task_group_members(
        self, group_id: str, *, after: int = 0, limit: int = 100
    ) -> TaskGroupMemberPage:
        """Read the member tasks of a group in the order they joined, one page at a time."""
        rows = await self._executor.rows(
            _LIST_TASK_GROUP_MEMBERS, _member_parameters(group_id, after, limit)
        )
        probe = _member_probe_parameters(group_id, rows, limit)
        return _member_page(
            rows,
            probe is not None and bool(await self._executor.rows(_LIST_TASK_GROUP_MEMBERS, probe)),
        )

    async def find_task_group(self, task_id: str) -> TaskGroupLink | None:
        """The group a task is a member of, or whose callback the task is."""
        return _task_group_link(await self._executor.rows(_TASK_GROUP_FOR_TASK, (task_id,)))


def _raise_translated(error: Exception) -> NoReturn:
    translated = _translate_database_error(error)
    if translated is not None:
        raise translated from error
    raise error


def _health_window_start() -> datetime:
    return datetime.now(UTC) - timedelta(days=1)


def _health_document(value: object) -> QueueHealth:
    if isinstance(value, str | bytes | bytearray):
        value = json.loads(value)
    if not isinstance(value, Mapping):
        raise RuntimeError(
            f"workhorse.queue_health_v1 returned {type(value).__name__}; expected JSON object"
        )
    return cast(QueueHealth, dict(value))


def _log_cancellation_processed(row: Mapping[str, object], task_id: str) -> None:
    """Count and log the cancel_v1 result of one task.

    The dashboard backend writes the same count and record.
    """
    _record_cancellation(str(row["status"]))
    if not _log_enabled("INFO"):
        return
    _emit_log(
        "INFO",
        "workhorse.task.cancellation_processed",
        "Task cancellation processed",
        {
            "workhorse.task.id": task_id,
            "workhorse.task.state": str(row["state"] or "not_found"),
            "workhorse.operation.status": str(row["status"]),
        },
    )


def _cancel_result(row: _Row, task_id: str) -> CancelResult:
    _log_cancellation_processed(row, task_id)
    return CancelResult(
        status=cast(Any, row["status"]),
        task_id=task_id,
        state=cast(Any, row["state"]),
        current_attempt=cast(int | None, row["current_attempt"]),
        requested_at=cast(datetime | None, row["requested_at"]),
        requested_by=cast(str | None, row["requested_by"]),
        reason=cast(str | None, row["reason"]),
        finished_at=cast(datetime | None, row["finished_at"]),
    )


_CONTRACT_POLICY_CHANGED = "contract policy changed again while retrying enqueue"


def _enqueue_statement(values: Sequence[Mapping[str, Json]]) -> _DriverStatement:
    if any("handlerVersion" in value for value in values):
        return _STATEMENTS.enqueue_many_versioned
    return _STATEMENTS.enqueue_many


def _serialize_batch(
    requests: Sequence[EnqueueRequest], default_queue: str
) -> list[dict[str, Json]]:
    trace_context = _inject_trace_context()
    return [_serialize_request(request, default_queue, trace_context) for request in requests]


class _ContractCache:
    """Each task type's current contract, or None when it has none.

    A contract_mismatch row or a payload the cached entry rejects refreshes a stale entry, so the
    cache needs no expiry. Loads run concurrently and can finish out of order. A load publishes
    only when no other load published its type and no clear() ran since it started, so a slower,
    older read never replaces a newer entry.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._definitions: dict[str, _Row | None] = {}
        self._generations: dict[str, int] = {}
        self._epoch = 0

    def get(self, task_type: str) -> _Row | None:
        """Return the cached contract, or raise KeyError when the type has no entry."""
        with self._lock:
            return self._definitions[task_type]

    def start_load(self, task_type: str) -> tuple[int, int]:
        with self._lock:
            return self._epoch, self._generations.get(task_type, 0)

    def publish(self, task_type: str, load: tuple[int, int], definition: _Row | None) -> None:
        with self._lock:
            epoch, generation = load
            if epoch != self._epoch or generation != self._generations.get(task_type, 0):
                return
            self._generations[task_type] = generation + 1
            self._definitions[task_type] = definition

    def clear(self) -> None:
        with self._lock:
            self._definitions.clear()
            self._generations.clear()
            self._epoch += 1


def _contract_mismatch(rows: Sequence[_Row]) -> list[str] | None:
    """Return the task types PostgreSQL reports as carrying a stale contract, if any."""
    for row in rows:
        if row["outcome"] != "contract_mismatch":
            continue
        reason = row.get("reason")
        detail = json.loads(reason) if isinstance(reason, str) else None
        task_types = detail.get("taskTypes") if isinstance(detail, Mapping) else None
        if not isinstance(task_types, list) or not all(isinstance(t, str) for t in task_types):
            raise RuntimeError("PostgreSQL returned invalid contract mismatch details")
        return cast(list[str], task_types)
    return None


# The event name and the body of the log record for each enqueue outcome, as in TypeScript.
_ENQUEUE_LOGS: dict[str, tuple[_WorkhorseLogEvent, str]] = {
    "accepted": ("workhorse.task.enqueued", "Task enqueued"),
    "replayed": ("workhorse.task.enqueue_replayed", "Idempotent enqueue replayed"),
    "replaced": ("workhorse.task.debounced", "Pending task replaced"),
    "non_replaceable": ("workhorse.task.debounce_rejected", "Debounced task not replaceable"),
    "coalesced": ("workhorse.task.throttled", "Throttled enqueue coalesced"),
}


def _log_enqueue_outcomes(
    results: Sequence[EnqueueResult],
    requests: Sequence[EnqueueRequest],
    default_queue: str,
    log_sink: _WorkerLogSink | None = None,
) -> None:
    """Count each enqueue request that PostgreSQL answered, and write one debug record for it.

    The results follow request order. Task group callbacks come last in ``requests`` and have
    no results, so they count nothing and write no record. With ``log_sink``, each
    record is a worker record and goes to that sink. Else it goes to ``emit_log``.
    """
    emit = _emit_log if log_sink is None else log_sink.emit
    logs = log_sink is not None or _log_enabled("DEBUG")
    for index, result in enumerate(results):
        request = requests[index]
        # An empty queue name goes to the default queue, as the serialized request does.
        queue = request.options.queue or default_queue
        _record_enqueue(queue, request.type, result.outcome)
        if not logs:
            continue
        log = _ENQUEUE_LOGS[result.outcome]
        emit(
            "DEBUG",
            log[0],
            log[1],
            {
                "workhorse.task.id": result.task_id,
                "workhorse.task.type": request.type,
                "workhorse.queue.name": queue,
            },
        )


def _log_schedules_synchronized(namespace: str, count: int) -> None:
    if not _log_enabled("INFO"):
        return
    _emit_log(
        "INFO",
        "workhorse.schedules.synchronized",
        "Recurring schedules synchronized",
        {"workhorse.schedule.namespace": namespace, "workhorse.schedule.count": count},
    )


def _results(rows: Sequence[_Row], expected_count: int) -> list[EnqueueResult]:
    """Return one result per request in ordinal order. An empty group returns only its ID."""
    if (
        expected_count == 0
        and len(rows) == 1
        and rows[0]["ordinal"] is None
        and rows[0]["task_id"] is None
        and rows[0]["outcome"] is None
    ):
        return []
    invalid = "PostgreSQL returned an invalid enqueue result"
    if len(rows) != expected_count:
        raise RuntimeError(invalid)
    results: dict[int, EnqueueResult] = {}
    for row in rows:
        ordinal = row.get("ordinal")
        task_id = row.get("task_id")
        outcome = row.get("outcome")
        if (
            type(ordinal) is not int
            or not 1 <= ordinal <= expected_count
            or ordinal in results
            or task_id is None
            or outcome not in ("accepted", "replayed", "replaced", "non_replaceable", "coalesced")
        ):
            raise RuntimeError(invalid)
        reason = row.get("reason")
        if outcome == "non_replaceable":
            if reason not in ("incompatible_key_mode", "not_pending", "window_elapsed_pending"):
                raise RuntimeError("PostgreSQL returned non_replaceable without a valid reason")
        elif reason is not None:
            raise RuntimeError(invalid)
        results[ordinal] = EnqueueResult(task_id=str(task_id), outcome=outcome, reason=reason)
    return [results[ordinal] for ordinal in range(1, expected_count + 1)]


def _one_row(rows: Sequence[_Row], operation: str) -> _Row:
    if len(rows) != 1:
        raise RuntimeError(f"{operation} returned {len(rows)} rows; expected one")
    return rows[0]


def _concurrency_policy(row: _Row) -> ConcurrencyPolicy:
    return ConcurrencyPolicy(
        namespace=str(row["namespace"]),
        queue=str(row["queue_name"]),
        max_active=int(cast(Any, row["max_active"])),
        max_active_per_key=(
            None if row["max_active_per_key"] is None else int(cast(Any, row["max_active_per_key"]))
        ),
        updated_at=cast(datetime, row["updated_at"]),
    )


def _concurrency_policy_payload(definitions: Sequence[ConcurrencyPolicyDefinition]) -> str:
    return json.dumps(
        [
            {
                "queue": definition.queue,
                "maxActive": definition.max_active,
                "maxActivePerKey": definition.max_active_per_key,
            }
            for definition in definitions
        ],
        separators=(",", ":"),
    )


def _rate_limit_policy_payload(definitions: Sequence[RateLimitPolicyDefinition]) -> str:
    return json.dumps(
        [
            {
                "queue": definition.queue,
                "rate": _rate_limit_document(definition.rate),
                "perKey": (
                    None if definition.per_key is None else _rate_limit_document(definition.per_key)
                ),
            }
            for definition in definitions
        ],
        separators=(",", ":"),
    )


def _rate_limit_document(rate: RateLimit) -> dict[str, int]:
    return {"limit": rate.limit, "intervalMs": rate.interval_ms, "burst": rate.burst}


def _rate_limit_policy(row: _Row) -> RateLimitPolicy:
    per_key = (
        None
        if row["per_key_limit"] is None
        else RateLimit(
            limit=int(cast(Any, row["per_key_limit"])),
            interval_ms=int(cast(Any, row["per_key_interval_ms"])),
            burst=int(cast(Any, row["per_key_burst"])),
        )
    )
    return RateLimitPolicy(
        namespace=str(row["namespace"]),
        queue=str(row["queue_name"]),
        rate=RateLimit(
            limit=int(cast(Any, row["rate_limit"])),
            interval_ms=int(cast(Any, row["rate_interval_ms"])),
            burst=int(cast(Any, row["rate_burst"])),
        ),
        per_key=per_key,
        updated_at=cast(datetime, row["updated_at"]),
    )


def _budget_payload(definitions: Sequence[BudgetDefinition]) -> str:
    return json.dumps(
        [
            {
                "name": definition.name,
                "maxActive": definition.max_active,
                "rate": None if definition.rate is None else _rate_limit_document(definition.rate),
            }
            for definition in definitions
        ],
        separators=(",", ":"),
    )


def _budget(row: _Row) -> Budget:
    rate = (
        None
        if row["rate_limit"] is None
        else RateLimit(
            limit=int(cast(Any, row["rate_limit"])),
            interval_ms=int(cast(Any, row["rate_interval_ms"])),
            burst=int(cast(Any, row["rate_burst"])),
        )
    )
    return Budget(
        namespace=str(row["namespace"]),
        name=str(row["budget_name"]),
        max_active=None if row["max_active"] is None else int(cast(Any, row["max_active"])),
        rate=rate,
        updated_at=cast(datetime, row["updated_at"]),
    )


def _signal_parameters(
    task_id: str,
    name: str,
    payload: Json,
    idempotency_key: str,
    requested_by: str,
) -> tuple[object, ...]:
    return (
        task_id,
        _validate_wait_name(name, "Signal"),
        _encode_wait_value(payload, "Signal payload"),
        _validate_idempotency_key(idempotency_key, "Signal idempotency_key"),
        _validate_requested_by(requested_by, "Signal requested_by"),
    )


def _inbox_signal_parameters(
    task_id: str,
    name: str,
    payload: Json,
    idempotency_key: str,
    requested_by: str,
    expected_handler_version: str,
) -> tuple[object, ...]:
    parameters = _signal_parameters(task_id, name, payload, idempotency_key, requested_by)
    return (*parameters, _check_handler_version(expected_handler_version))


def _published_state(rows: Sequence[_Row]) -> PublishedTaskState | None:
    if not rows:
        return None
    row = _one_row(rows, "workhorse.get_task_state_v1")
    return PublishedTaskState(cast(Json, row["state"]), cast(int, row["revision"]))


def _update_parameters(
    task_id: str, version: str, request_id: str, requested_by: str, input: Json
) -> tuple[object, ...]:
    return (
        task_id,
        _check_handler_version(version),
        request_id,
        requested_by,
        json.dumps(input, separators=(",", ":"), allow_nan=False),
    )


def _update_status(rows: Sequence[_Row]) -> TaskUpdateRequestStatus:
    status = _one_row(rows, "workhorse.request_task_update_v1")["status"]
    if status not in get_args(TaskUpdateRequestStatus.__value__):
        raise RuntimeError(f"Unexpected task update status: {status}")
    return cast(TaskUpdateRequestStatus, status)


def _update_receipt(rows: Sequence[_Row]) -> TaskUpdateReceipt | None:
    if not rows:
        return None
    row = _one_row(rows, "workhorse.get_task_update_v1")
    status = row["status"]
    reason = row["reason"]
    if status not in ("pending", "applied", "rejected", "closed") or reason not in (
        None,
        "canceled",
        "failed",
        "finished",
    ):
        raise RuntimeError("Unexpected task update receipt")
    return TaskUpdateReceipt(status, cast(Json, row["result"]), reason)


def _log_signal_processed(task_id: str, name: str, status: str) -> None:
    """Log a signal result for one task. The dashboard backend writes the same record."""
    if not _log_enabled("INFO"):
        return
    _emit_log(
        "INFO",
        "workhorse.task.signal_processed",
        "Task signal processed",
        {
            "workhorse.task.id": task_id,
            "workhorse.signal.name": name,
            "workhorse.signal.status": status,
        },
    )


def _log_human_wait_processed(task_id: str, name: str, status: str) -> None:
    """Log the complete_human_wait_v1 result. The dashboard backend writes the same record."""
    if not _log_enabled("INFO"):
        return
    _emit_log(
        "INFO",
        "workhorse.task.human_wait_processed",
        "Human wait completion processed",
        {
            "workhorse.task.id": task_id,
            "workhorse.human_wait.name": name,
            "workhorse.human_wait.status": status,
        },
    )


def _signal_status(row: _Row, task_id: str, name: str, *, inbox: bool = False) -> str:
    status = str(row["status"])
    if status == "conflict":
        raise SignalIdempotencyConflictError(task_id, name)
    if inbox and status not in get_args(InboxSignalStatus.__value__):
        raise RuntimeError(f"PostgreSQL returned unknown inbox signal status {status!r}")
    _log_signal_processed(task_id, name, status)
    return status


def _signal_result(row: _Row, task_id: str, name: str) -> SignalDeliveryResult:
    return SignalDeliveryResult(
        status=cast(Any, _signal_status(row, task_id, name)),
        task_id=task_id,
        name=name,
        payload=cast(Json, row["payload"]),
        delivered_at=cast(Any, row["delivered_at"]),
        delivered_by=cast(str | None, row["delivered_by"]),
    )


def _human_parameters(
    task_id: str,
    name: str,
    result: Json,
    idempotency_key: str,
    requested_by: str,
) -> tuple[object, ...]:
    return (
        task_id,
        _validate_wait_name(name, "Human wait"),
        _encode_wait_value(result, "Human wait result"),
        _validate_idempotency_key(idempotency_key, "Human wait idempotency_key"),
        _validate_requested_by(requested_by, "Human wait requested_by"),
    )


def _human_result(row: _Row, task_id: str, name: str) -> HumanWaitCompletionResult:
    if row["status"] == "conflict":
        raise HumanWaitIdempotencyConflictError(task_id, name)
    _log_human_wait_processed(task_id, name, str(row["status"]))
    return HumanWaitCompletionResult(
        status=cast(Any, row["status"]),
        task_id=task_id,
        name=name,
        payload=cast(Json, row["result"]),
        completed_at=cast(Any, row["completed_at"]),
        completed_by=cast(str | None, row["completed_by"]),
    )


__all__ = ["AsyncQueue", "Queue"]
