from __future__ import annotations

import json
import math
from collections.abc import Mapping, Sequence
from datetime import UTC, datetime
from typing import Literal, cast

from ._statements import (
    DEFAULT_VALUE_MAX_BYTES,
    MAX_BATCH_SIZE,
    MAXIMUM_PROTOCOL_VERSION,
    MINIMUM_PROTOCOL_VERSION,
    MINIMUM_SCHEMA_VERSION,
    PROTOCOL_VERSION,
)
from .errors import CompatibilityCode, NameSizeLimitError, ProtocolCompatibilityError
from .types import (
    ClaimedTask,
    Debounce,
    Dependencies,
    EnqueueOptions,
    EnqueueRequest,
    Idempotency,
    Json,
    ScheduleDefinition,
    Throttle,
)

DEFAULT_MAX_ATTEMPTS = 25
DEFAULT_IDEMPOTENCY_TTL_MS = 86_400_000
# PostgreSQL's prerequisite fan-in limit for one task.
MAX_TASK_DEPENDENCIES = 100
# The UTF-8 size limit of a task type and of a queue name (ADR 0133).
MAX_NAME_BYTES = 256


def check_handler_version(value: object) -> str:
    if isinstance(value, str) and "\0" not in value:
        try:
            if 1 <= len(value.encode("utf-8")) <= MAX_NAME_BYTES:
                return value
        except UnicodeEncodeError:
            pass
    raise ValueError("handler version must be a string of 1 to 256 UTF-8 bytes without NUL")


def check_task_type(value: object) -> None:
    """Refuse a task type of more than 256 UTF-8 bytes, before any statement (ADR 0133)."""
    _check_name_size("task type", value)


def check_queue_name(value: object) -> None:
    """Refuse a queue name of more than 256 UTF-8 bytes, before any statement (ADR 0133)."""
    _check_name_size("queue name", value)


def _check_name_size(kind: str, value: object) -> None:
    # A value that is not a str is left to the checks that read it as one.
    if not isinstance(value, str):
        return
    # JSON carries a surrogate pair as one character, so the pair counts as its UTF-8 form.
    joined = value.encode("utf-16", "surrogatepass").decode("utf-16", "surrogatepass")
    size = len(joined.encode("utf-8", "surrogatepass"))
    if size > MAX_NAME_BYTES:
        raise NameSizeLimitError(kind, size, MAX_NAME_BYTES)


def compatibility_refusal(
    installed_schema_version: int | None,
    client_protocol_version: int = PROTOCOL_VERSION,
    served_protocol_versions: Sequence[int] | None = None,
) -> CompatibilityCode | None:
    """Decide whether a client may talk to an installed schema.

    The client declares a floor and no ceiling. Inside a major line a migration only adds, so a
    schema newer than the one this build was compiled against still carries every function the
    client calls. The ceiling comes from ``served_protocol_versions``, which the installed schema
    declares in ``workhorse.protocol_version``; a major release drops the protocols it stops
    serving. An empty declaration enforces nothing, because the schema made no statement.
    """
    if installed_schema_version is None:
        return "schema-not-installed"
    if installed_schema_version < MINIMUM_SCHEMA_VERSION:
        return "schema-too-old"
    if client_protocol_version < MINIMUM_PROTOCOL_VERSION:
        return "client-protocol-too-old"
    if client_protocol_version > MAXIMUM_PROTOCOL_VERSION:
        return "client-protocol-too-new"
    if served_protocol_versions and client_protocol_version not in served_protocol_versions:
        if client_protocol_version < min(served_protocol_versions):
            return "schema-too-new"
        return "schema-too-old"
    return None


def assert_compatible(rows: Sequence[Mapping[str, object]]) -> None:
    schema_versions = [
        row["version"]
        for row in rows
        if row.get("kind") == "schema" and isinstance(row.get("version"), int)
    ]
    served = [
        row["version"]
        for row in rows
        if row.get("kind") == "protocol" and isinstance(row.get("version"), int)
    ]
    installed = schema_versions[0] if len(schema_versions) == 1 else None
    refusal = compatibility_refusal(
        cast(int | None, installed),
        PROTOCOL_VERSION,
        cast(Sequence[int], served),
    )
    if refusal is not None:
        raise ProtocolCompatibilityError(refusal)


def serialize_request_values(
    requests: Sequence[EnqueueRequest],
    default_queue: str,
    trace_context: Mapping[str, str] | None = None,
) -> list[dict[str, Json]]:
    """Return the batch as the values PostgreSQL receives, before JSON encoding."""
    if len(requests) > MAX_BATCH_SIZE:
        raise ValueError(f"enqueue_many accepts at most {MAX_BATCH_SIZE} requests")
    return [serialize_request(request, default_queue, trace_context) for request in requests]


def serialize_requests(
    requests: Sequence[EnqueueRequest],
    default_queue: str,
    trace_context: Mapping[str, str] | None = None,
) -> str:
    return encode_request_values(serialize_request_values(requests, default_queue, trace_context))


def encode_request_values(values: Sequence[Mapping[str, Json]]) -> str:
    # serialize_request already refused a non-finite number, so allow_nan=False only guards.
    return json.dumps(list(values), separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def _check_storable_request(value: Mapping[str, Json]) -> None:
    """Refuse an enqueue value that JSON cannot store as given, before any statement.

    ``json.dumps`` turns a key that is not a ``str`` into a string, so two keys can become one and
    ``jsonb`` keeps only the last. It writes a non-finite number as a bare token that PostgreSQL
    refuses, which aborts the transaction of the caller. Thus such a value raises ``ValueError``.
    """
    task_type = value.get("type")
    for field, nested in value.items():
        subject = (
            f"Payload of task type {task_type}"
            if field == "payload"
            else f"Enqueue field {field} of task type {task_type}"
        )
        _check_storable_json(nested, subject, "$")


def _check_storable_json(value: object, subject: str, path: str) -> None:
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError(f"{subject} must contain only finite numbers, but {path} is {value!r}")
    elif isinstance(value, Mapping):
        for key, nested in value.items():
            if not isinstance(key, str):
                raise ValueError(
                    f"{subject} must have only str keys, but {path} has the key {key!r}"
                    f" of type {type(key).__name__}"
                )
            _check_storable_json(nested, subject, f"{path}.{key}")
    elif isinstance(value, list | tuple):
        for index, nested in enumerate(value):
            _check_storable_json(nested, subject, f"{path}[{index}]")


def serialize_schedules(
    definitions: Sequence[ScheduleDefinition], default_queue: str
) -> list[dict[str, Json]]:
    values: list[dict[str, Json]] = []
    for definition in definitions:
        task = definition.task
        if getattr(task, "handler_version", None) is not None:
            raise ValueError("scheduled tasks cannot specify a handler version")
        check_task_type(task.type)
        check_queue_name(task.queue or default_queue)
        _validate_priority(task.priority)
        values.append(
            {
                "name": definition.name,
                "schedule": definition.schedule,
                "timezone": definition.timezone,
                "catchupPolicy": definition.catchup_policy,
                "enabled": definition.enabled,
                "queue": task.queue or default_queue,
                "priority": task.priority,
                "concurrencyKey": task.concurrency_key,
                "type": task.type,
                "payload": task.payload,
                "maxAttempts": _max_attempts(task.max_attempts),
                "retryPolicy": dict(task.retry_policy) if task.retry_policy is not None else None,
                "contractVersion": None,
                "payloadMaxBytes": DEFAULT_VALUE_MAX_BYTES,
                "resultMaxBytes": DEFAULT_VALUE_MAX_BYTES,
                "sensitivePayloadKeys": [],
                "sensitiveResultKeys": [],
            }
        )
        # A schedule stores its task the way an enqueue does, so the same values are refused.
        _check_storable_request(values[-1])
    return values


def serialize_request(
    request: EnqueueRequest,
    default_queue: str,
    trace_context: Mapping[str, str] | None = None,
) -> dict[str, Json]:
    options = request.options
    check_task_type(request.type)
    check_queue_name(options.queue or default_queue)
    _validate_options(options)
    if options.cancel_with_parent:
        raise ValueError("only child tasks can use cancel_with_parent")
    dependencies = _dependencies(options.dependencies)
    value: dict[str, Json] = {
        "queue": options.queue or default_queue,
        "type": request.type,
        "payload": request.payload,
        "priority": options.priority,
        "contractVersion": None,
        "payloadMaxBytes": DEFAULT_VALUE_MAX_BYTES,
        "resultMaxBytes": DEFAULT_VALUE_MAX_BYTES,
        "sensitivePayloadKeys": [],
        "sensitiveResultKeys": [],
        "deadline": _timestamp(options.deadline),
        "concurrencyKey": options.concurrency_key,
        "budget": options.budget,
        "executionTimeoutMs": _execution_timeout(options.execution_timeout_ms),
        "maxAttempts": _max_attempts(options.max_attempts),
        "retryPolicy": dict(options.retry_policy) if options.retry_policy is not None else None,
        "prerequisiteTaskId": None,
        "dependencies": dependencies,
        "tags": list(options.tags),
    }
    _add_budget_cost(value, options)
    if options.handler_version is not None:
        value["handlerVersion"] = check_handler_version(options.handler_version)
    keyed = options.idempotency or options.debounce or options.throttle
    if options.run_at is not None or keyed is None:
        value["runAt"] = _timestamp(options.run_at or datetime.now(UTC))
    if options.idempotency is not None:
        value["idempotency"] = _idempotency(options.idempotency)
    if options.debounce is not None:
        value["debounce"] = _debounce(options.debounce)
    if options.throttle is not None:
        value["throttle"] = _throttle(options.throttle)
    if trace_context is not None:
        value["traceContext"] = dict(trace_context)
    _check_storable_request(value)
    return value


def serialize_child_request(
    parent: ClaimedTask,
    type: str,
    payload: Json,
    options: EnqueueOptions,
    *,
    join_name: str | None = None,
) -> dict[str, Json]:
    # A child keeps the task type of its request without a check here: the replay of a parent that
    # an earlier release started must get its stored child, and PostgreSQL refuses a new child with
    # a longer type (ADR 0133).
    check_queue_name(options.queue)
    _validate_options(options)
    if join_name is None and options.handler_version is not None:
        raise ValueError("child tasks cannot specify a handler version")
    if any((options.idempotency, options.debounce, options.throttle, options.dependencies)):
        raise TypeError("Child tasks cannot use coalescing or dependency enqueue options")
    value: dict[str, Json] = {
        # A request with no queue goes to the queue of the parent task.
        "queue": options.queue or parent.queue,
        "type": type,
        "payload": payload,
        "priority": options.priority,
        "contractVersion": None,
        "payloadMaxBytes": DEFAULT_VALUE_MAX_BYTES,
        "resultMaxBytes": DEFAULT_VALUE_MAX_BYTES,
        "sensitivePayloadKeys": [],
        "sensitiveResultKeys": [],
        "deadline": _timestamp(options.deadline),
        "concurrencyKey": options.concurrency_key,
        "budget": options.budget,
        "executionTimeoutMs": _execution_timeout(options.execution_timeout_ms),
        "maxAttempts": _max_attempts(options.max_attempts),
        "retryPolicy": dict(options.retry_policy) if options.retry_policy is not None else None,
        "prerequisiteTaskId": None,
        "dependencies": None,
        "tags": list(options.tags),
    }
    _add_budget_cost(value, options)
    if options.cancel_with_parent:
        value["cancelWithParent"] = True
    if options.handler_version is not None:
        value["handlerVersion"] = check_handler_version(options.handler_version)
    if parent.trace_context is not None:
        value["traceContext"] = parent.trace_context
    if options.run_at is not None:
        value["runAt"] = _timestamp(options.run_at)
    _check_storable_request(value)
    return value


def _add_budget_cost(value: dict[str, Json], options: EnqueueOptions) -> None:
    cost = options.budget_cost
    if cost is None:
        return
    if not isinstance(options.budget, str) or not options.budget:
        raise ValueError("budget_cost requires a named budget")
    if isinstance(cost, bool) or not isinstance(cost, int) or not 1 <= cost <= 1_000_000:
        raise ValueError("budget_cost must be an integer between 1 and 1000000")
    if cost > 1:
        value["budgetCost"] = cost


def _validate_options(options: EnqueueOptions) -> None:
    if not isinstance(options.cancel_with_parent, bool):
        raise TypeError("cancel_with_parent must be a boolean")
    keyed_modes = (options.idempotency, options.debounce, options.throttle)
    modes = sum(mode is not None for mode in keyed_modes)
    if modes > 1:
        raise ValueError("enqueue options cannot combine idempotency, debounce, or throttle")
    if options.handler_version is not None and (
        options.debounce is not None or options.throttle is not None
    ):
        raise ValueError(
            "enqueue options cannot combine a handler version with debounce or throttle"
        )
    _validate_priority(options.priority)
    _max_attempts(options.max_attempts)
    if options.debounce is not None and options.run_at is not None:
        raise ValueError("debounced enqueue uses its PostgreSQL-owned window instead of run_at")
    if (options.debounce is not None or options.throttle is not None) and options.dependencies:
        raise ValueError("enqueue options cannot combine debounce or throttle with dependencies")


def _execution_timeout(value: int | None) -> int | None:
    """Return the protocol value of an execution timeout. Zero means no timeout, as ``None``."""
    return None if value is None or value == 0 else value


def _max_attempts(value: int) -> int:
    """Return the protocol value of an attempt limit. Zero means the default of 25."""
    if value == 0:
        return DEFAULT_MAX_ATTEMPTS
    if not 1 <= value <= 100:
        raise ValueError("max_attempts must be between 1 and 100, or 0 for the default")
    return value


def _validate_priority(priority: int) -> None:
    if isinstance(priority, bool) or not isinstance(priority, int):
        raise ValueError("priority must be an integer")
    if not -100 <= priority <= 100:
        raise ValueError("priority must be between -100 and 100")


def _timestamp(
    value: datetime | None, timespec: Literal["milliseconds", "microseconds"] = "milliseconds"
) -> str | None:
    """Return ``value`` as UTC protocol text that ends in ``Z``.

    PostgreSQL reads timestamp text without an offset in the session ``TimeZone``, so a naive
    ``datetime`` could name a different instant in each session. This function rejects it.
    """
    if value is None:
        return None
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("timestamps must include a timezone")
    return value.astimezone(UTC).isoformat(timespec=timespec).replace("+00:00", "Z")


def _idempotency(value: Idempotency) -> dict[str, Json]:
    # Zero means the default retention window, as it does in Go.
    ttl_ms = DEFAULT_IDEMPOTENCY_TTL_MS if value.ttl_ms == 0 else value.ttl_ms
    return {"key": value.key, "scope": value.scope, "ttlMs": ttl_ms}


def _debounce(value: Debounce) -> dict[str, Json]:
    return {
        "key": value.key,
        "scope": value.scope,
        "windowMs": value.window_ms,
        "schedule": value.schedule,
    }


def _throttle(value: Throttle) -> dict[str, Json]:
    return {"key": value.key, "scope": value.scope, "windowMs": value.window_ms}


def _dependencies(value: Dependencies | None) -> dict[str, Json] | None:
    if value is None:
        return None
    ids = sorted(value.prerequisite_task_ids)
    if not ids or len(ids) != len(set(ids)):
        raise ValueError("dependencies must contain unique prerequisite_task_ids")
    if len(ids) > MAX_TASK_DEPENDENCIES:
        raise ValueError(
            f"dependencies accepts at most {MAX_TASK_DEPENDENCIES} prerequisite task IDs"
        )
    return {
        "prerequisiteTaskIds": cast(list[Json], ids),
        "onSuccess": value.on_success,
        "onFailure": value.on_failure,
        "onCancellation": value.on_cancellation,
    }
