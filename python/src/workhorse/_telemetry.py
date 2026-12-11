from __future__ import annotations

import json
import os
import re
import threading
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager, suppress
from functools import cache
from typing import Final, Literal, Protocol, cast

import psycopg

from ._heartbeat_round import HeartbeatRoundExpired

AttributeValue = (
    str | bool | int | float | Sequence[str] | Sequence[bool] | Sequence[int] | Sequence[float]
)
Attributes = Mapping[str, AttributeValue]
TaskExecutionOutcome = Literal[
    "canceled",
    "deadline_exceeded",
    "failed",
    "lease_lost",
    "released",
    "retry",
    "succeeded",
    "suspended",
    "timeout",
    "unknown",
]
WorkhorseLogEvent = Literal[
    "workhorse.handler.batch_dispatched",
    "workhorse.handler.batch_evidence_failed",
    "workhorse.handler.finished",
    "workhorse.handler.missing",
    "workhorse.handler.registered",
    "workhorse.handler.signal_swallowed",
    "workhorse.handler.started",
    "workhorse.task.cancellation_acknowledged",
    "workhorse.task.cancellation_processed",
    "workhorse.task.checkpoint_saved",
    "workhorse.task.child_processed",
    "workhorse.task.claimed",
    "workhorse.task.completed",
    "workhorse.task.completion_rejected",
    "workhorse.task.debounce_rejected",
    "workhorse.task.debounced",
    "workhorse.task.enqueue_replayed",
    "workhorse.task.enqueued",
    "workhorse.task.execution_finished",
    "workhorse.task.failure_processed",
    "workhorse.task.heartbeat_accepted",
    "workhorse.task.heartbeat_rejected",
    "workhorse.task.human_wait_processed",
    "workhorse.task.ownership_expired",
    "workhorse.task.progress_updated",
    "workhorse.task.redrive_processed",
    "workhorse.task.release_processed",
    "workhorse.task.signal_processed",
    "workhorse.task.throttled",
    "workhorse.task.wait_processed",
    "workhorse.tasks.redrive_processed",
    "workhorse.leases.recovered",
    "workhorse.maintenance.completed",
    "workhorse.queue.paused",
    "workhorse.queue.purged",
    "workhorse.queue.resumed",
    "workhorse.queue.tier_set",
    "workhorse.schedule.fire_replayed",
    "workhorse.schedule.fired",
    "workhorse.schedules.synchronized",
    "workhorse.worker.deregistered",
    "workhorse.worker.expiration_request_failed",
    "workhorse.worker.heartbeat_late",
    "workhorse.worker.heartbeat_round_failed",
    "workhorse.worker.paused",
    "workhorse.worker.polling_only",
    "workhorse.worker.registered",
    "workhorse.worker.registration_failed",
    "workhorse.worker.reporter_failed",
    "workhorse.worker.resumed",
    "workhorse.worker.shutdown_settlement_failed",
    "workhorse.worker.started",
    "workhorse.worker.statement_slow",
    "workhorse.worker.stop_requested",
    "workhorse.worker.stopped",
    # Only the Django Tasks backend writes this event. No other SDK has a Django integration.
    "workhorse.django.connection_close_failed",
]

INSTRUMENTATION_NAME = "workhorse"
TRACE_ATTRIBUTE_COUNT_LIMIT = 8
METRIC_ATTRIBUTE_CARDINALITY_LIMIT = 2_000
MAX_TRACE_CONTEXT_BYTES = 1_024


class Span(Protocol):
    def set_attribute(self, key: str, value: AttributeValue) -> None: ...

    def set_status(self, status: object, description: str | None = None) -> None: ...

    def add_event(self, name: str, attributes: Attributes | None = None) -> None: ...


class TaskRecord(Protocol):
    @property
    def id(self) -> str: ...

    @property
    def queue(self) -> str: ...

    @property
    def type(self) -> str: ...

    @property
    def attempt(self) -> int: ...


class _Counter(Protocol):
    def add(self, amount: int | float, attributes: Attributes | None = None) -> None: ...


class _Histogram(Protocol):
    def record(self, amount: int | float, attributes: Attributes | None = None) -> None: ...


class _NoOpSpan:
    def set_attribute(self, key: str, value: AttributeValue) -> None:
        pass

    def set_status(self, status: object, description: str | None = None) -> None:
        pass

    def add_event(self, name: str, attributes: Attributes | None = None) -> None:
        pass


class _NoOpInstrument:
    def add(self, amount: int | float, attributes: Attributes | None = None) -> None:
        pass

    def record(self, amount: int | float, attributes: Attributes | None = None) -> None:
        pass


try:
    from opentelemetry import context as otel_context, metrics, trace
    from opentelemetry._logs import SeverityNumber, get_logger, get_logger_provider
    from opentelemetry.context import Context
    from opentelemetry.trace import SpanKind, StatusCode
    from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator
except ModuleNotFoundError as error:
    if error.name is None or not error.name.startswith("opentelemetry"):
        raise
    _OTEL_AVAILABLE = False
else:
    _OTEL_AVAILABLE = True
    _PROPAGATOR = TraceContextTextMapPropagator()
    # The API returns a proxy tracer that follows a provider installed later, so resolving it once
    # at import time is safe and saves a lookup per span.
    _TRACER = trace.get_tracer(INSTRUMENTATION_NAME)
    _SEVERITY_NUMBERS = {
        "DEBUG": SeverityNumber.DEBUG,
        "INFO": SeverityNumber.INFO,
        "WARN": SeverityNumber.WARN,
    }

# The class of the object that get_logger_provider() gives when no provider is set. It is not in
# the public API of opentelemetry-api, so a missing name falls back to a compare of the class name.
_PROXY_LOGGER_PROVIDER_TYPE: type | None
try:
    from opentelemetry._logs._internal import ProxyLoggerProvider as _ProxyLoggerProvider
except ImportError:
    _PROXY_LOGGER_PROVIDER_TYPE = None
else:
    _PROXY_LOGGER_PROVIDER_TYPE = _ProxyLoggerProvider


class _OtelLogger(Protocol):
    def emit(self, *args: object, **kwargs: object) -> None: ...

    def enabled(self, *args: object, **kwargs: object) -> bool: ...


# The lookup of the application logger provider (ADR 0131 section 3.1).
#
# get_logger_provider() can load the provider that OTEL_PYTHON_LOGGER_PROVIDER names, and the
# get_logger() call of the provider can run a logger configurator. Both run application code,
# which can raise or write a worker record, and the SDK holds its logger cache lock while the
# configurator runs. Thus the lookup keeps a state:
#
# - not started: no lookup runs, and no provider was found yet. The next record looks up.
# - loading: one thread calls get_logger_provider() and then get_logger() of the provider. Each
#   other record goes to standard output, or for a Queue or Admin record, to no destination. It
#   never waits.
# - done: an application provider is set, and the logger of Workhorse is kept. A lookup takes no
#   lock and loads nothing. A forked child keeps this state and the logger.
# - failed: the lookup raised. The state is final for the process that made it, and each record
#   goes to standard output, or to no destination. A forked child looks up again.
#
# The lock of the lookup guards only the change of the state. No thread holds it while application
# code runs, and the lookup of a record takes it only with acquire(blocking=False). A signal handler
# that writes a record while its thread holds the lock thus never waits for it.
LOOKUP_NOT_STARTED: Final = 0
LOOKUP_LOADING: Final = 1
LOOKUP_DONE: Final = 2
LOOKUP_FAILED: Final = 3
# The lock was not free. Only a lookup result: the state never has this value.
LOOKUP_BUSY: Final = 4


class _ProviderLookup:
    """The lookup state of this process, its lock, and the OpenTelemetry logger."""

    def __init__(self) -> None:
        self.lock: threading.Lock = threading.Lock()
        self.state = LOOKUP_NOT_STARTED
        # The OpenTelemetry logger. The lookup sets it before it sets the done state, so a record
        # that reads done always finds it. A test can set it with the done state.
        self.logger: _OtelLogger | None = None

    def reset_after_fork(self) -> None:
        """Give the child of a fork its own lock. Keep a done lookup, and reset each other state.

        A thread of the parent can hold the lock or run the lookup at the fork, and that thread
        does not exist in the child. Thus the child always gets a new lock.

        In the done state, the child keeps the state and the logger of the parent. OpenTelemetry
        sets one global logger provider for each process, so the child has no other provider to
        find. The child also does not call ``get_logger()`` again. That call can wait for the
        logger cache lock of the SDK, which a thread of the parent can hold at the fork. The SDK
        gives the child a new cache lock only in its own at-fork hook, and another at-fork hook
        can write a worker record before that hook runs.

        In each other state, the child gets a not started state and no logger. A failed attempt is
        final only in the process that made it: the child can register a provider of its own. The
        reset sets the loading state first and the not started state last. A signal handler that
        writes a record during the reset thus finds the loading state, and its record goes to
        standard output. It never reads the lock or the logger of the parent.

        Only ``os.register_at_fork`` calls this method. A fork that skips the hooks of Python, such
        as a call to ``fork`` of the C library, is not supported (ADR 0131 section 5.8).
        """
        if self.state == LOOKUP_DONE:
            # The record of a signal handler reads only the state and the logger, which stay.
            self.lock = threading.Lock()
            return
        self.state = LOOKUP_LOADING
        self.lock = threading.Lock()
        self.logger = None
        self.state = LOOKUP_NOT_STARTED


_LOOKUP = _ProviderLookup()

if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_LOOKUP.reset_after_fork)


def _is_proxy(provider: object) -> bool:
    if _PROXY_LOGGER_PROVIDER_TYPE is not None:
        return isinstance(provider, _PROXY_LOGGER_PROVIDER_TYPE)
    return type(provider).__name__ == "ProxyLoggerProvider"


def lookup_logger_provider() -> int:
    """Whether the application has an OpenTelemetry logger provider, with the rules of ADR 3.1.

    The result is ``LOOKUP_DONE`` when an application provider is set. Each other result means
    that no application logger gets the record: ``LOOKUP_NOT_STARTED`` (no provider, or the
    OpenTelemetry API is not installed), ``LOOKUP_LOADING``, ``LOOKUP_FAILED``, or ``LOOKUP_BUSY``.
    """
    if not _OTEL_AVAILABLE:
        return LOOKUP_NOT_STARTED
    lookup = _LOOKUP
    state = lookup.state
    if state != LOOKUP_NOT_STARTED:
        return state
    lock = lookup.lock
    if not lock.acquire(blocking=False):
        return LOOKUP_BUSY
    try:
        state = lookup.state
        if state != LOOKUP_NOT_STARTED:
            return state
        lookup.state = LOOKUP_LOADING
    finally:
        lock.release()
    next_state = LOOKUP_FAILED
    logger: _OtelLogger | None = None
    try:
        try:
            provider = get_logger_provider()
            # The proxy is not a provider of the application. A later call can still load one, so
            # the next record looks up again.
            if not _is_proxy(provider):
                # The logger is made in the loading state too. The SDK can run a logger
                # configurator of the application while it holds its logger cache lock. A record
                # that the configurator or a signal handler writes then goes to standard output,
                # and does not wait for that lock.
                logger = cast(
                    _OtelLogger, get_logger(INSTRUMENTATION_NAME, logger_provider=provider)
                )
        except Exception:
            # One failed load is final: each new call loads again and logs an exception.
            next_state = LOOKUP_FAILED
        else:
            next_state = LOOKUP_NOT_STARTED if logger is None else LOOKUP_DONE
    except BaseException:
        # An interrupt is not a result of the lookup, so the next record tries again.
        next_state = LOOKUP_NOT_STARTED
        raise
    finally:
        # This thread holds no lock while it waits. Another holder only changes the state.
        with lookup.lock:
            # The logger comes before the done state, so a record that reads done finds it.
            lookup.logger = logger if next_state == LOOKUP_DONE else None
            lookup.state = next_state
    return next_state


def _otel_logger() -> _OtelLogger | None:
    """The OpenTelemetry logger of Workhorse, or None when no application provider is set.

    The lookup makes the logger at the first record, not at import, so a provider that fails to
    load cannot stop ``import workhorse``.
    """
    if lookup_logger_provider() != LOOKUP_DONE:
        return None
    return _LOOKUP.logger


def _counter(name: str, description: str, unit: str) -> _Counter:
    if not _OTEL_AVAILABLE:
        return _NoOpInstrument()
    return cast(
        _Counter,
        metrics.get_meter(INSTRUMENTATION_NAME).create_counter(
            name,
            description=description,
            unit=unit,
        ),
    )


def _histogram(name: str, description: str, unit: str) -> _Histogram:
    if not _OTEL_AVAILABLE:
        return _NoOpInstrument()
    return cast(
        _Histogram,
        metrics.get_meter(INSTRUMENTATION_NAME).create_histogram(
            name,
            description=description,
            unit=unit,
        ),
    )


_claimed = _counter("workhorse.tasks.claimed", "Tasks claimed for handler execution", "{task}")
_completed = _counter("workhorse.tasks.completed", "Tasks completed under a valid lease", "{task}")
_failed = _counter("workhorse.tasks.failed", "Handler failures submitted to PostgreSQL", "{task}")
_retried = _counter(
    "workhorse.tasks.retried", "Failed or expired tasks returned to live work", "{task}"
)
_expired_leases = _counter(
    "workhorse.leases.expired", "Expired leases recovered by maintenance", "{lease}"
)
_handler_runtime = _counter("workhorse.handler.runtime", "Cumulative handler execution time", "ms")
_handler_executions = _counter(
    "workhorse.handler.executions", "Worker handler activations by outcome", "{execution}"
)
_heartbeat_failures = _counter(
    "workhorse.worker.heartbeat.failure",
    "Worker heartbeats rejected by PostgreSQL ownership or timing checks",
    "{heartbeat}",
)
_heartbeat_round_failures = _counter(
    "workhorse.worker.heartbeat.round_failure",
    "Worker heartbeat rounds that failed before PostgreSQL gave a verdict",
    "{round}",
)
_heartbeat_late_renewals = _counter(
    "workhorse.worker.heartbeat.late_renewal",
    "Accepted lease renewals that found less than one heartbeat interval left",
    "{renewal}",
)
# The cancellation counter is created on its first count, inside the guard of
# record_cancellation, so a meter that rejects it cannot stop the import of the SDK. A test can set
# _cancellations to replace it.
_cancellations: _Counter | None = None


@cache
def _cancellation_counter() -> _Counter:
    return _counter(
        "workhorse.tasks.cancellation", "Task cancellation requests by durable result", "{request}"
    )


# The redrive counter follows the cancellation counter: it is created on its first count, inside
# the guard of record_redrive. A test can set _redrives to replace it.
_redrives: _Counter | None = None


@cache
def _redrive_counter() -> _Counter:
    return _counter(
        "workhorse.tasks.redrive", "Task redrive requests by durable result", "{request}"
    )


# The enqueue counters follow the cancellation counter: each is created on its first count, inside
# the guard of record_enqueue. A test can set _enqueue_outcomes or _enqueued to replace them.
_enqueue_outcomes: _Counter | None = None
_enqueued: _Counter | None = None


@cache
def _enqueue_outcome_counter() -> _Counter:
    return _counter(
        "workhorse.tasks.enqueue.outcomes",
        "Enqueue requests by PostgreSQL acceptance outcome",
        "{request}",
    )


@cache
def _enqueued_counter() -> _Counter:
    return _counter("workhorse.tasks.enqueued", "Tasks accepted for durable execution", "{task}")


_schedules_fired = _counter(
    "workhorse.schedule.fired", "Recurring schedule occurrences durably fired", "{occurrence}"
)
_maintenance_runs = _counter(
    "workhorse.maintenance.runs", "Workhorse maintenance phase executions", "{run}"
)
_maintenance_rows = _counter(
    "workhorse.maintenance.rows", "Rows affected by Workhorse maintenance phases", "{row}"
)
_maintenance_errors = _counter(
    "workhorse.maintenance.errors", "Workhorse maintenance phase failures", "{error}"
)
_claim_duration = _histogram("workhorse.claim.duration", "PostgreSQL claim operation latency", "ms")
_handler_duration = _histogram("workhorse.handler.duration", "Handler execution latency", "ms")
_handler_batch_size = _histogram(
    "workhorse.handler.batch.size", "Tasks delivered in one batch handler invocation", "{task}"
)
_handler_batch_linger = _histogram(
    "workhorse.handler.batch.linger",
    "Time from the first batch member arriving until dispatch",
    "ms",
)
_schedule_lag = _histogram(
    "workhorse.schedule.lag", "Delay between a scheduled occurrence and its durable firing", "s"
)
_maintenance_duration = _histogram(
    "workhorse.maintenance.duration", "Workhorse maintenance phase duration", "ms"
)
# The drift histogram follows the cancellation counter: it is created on its first value, inside
# the guard of record_maintenance_drift. A test can set _maintenance_drift to replace it.
_maintenance_drift: _Histogram | None = None


@cache
def _maintenance_drift_histogram() -> _Histogram:
    return _histogram(
        "workhorse.maintenance.drift",
        "Delay beyond a worker maintenance loop's configured cadence",
        "ms",
    )


def task_span_attributes(task: TaskRecord) -> dict[str, AttributeValue]:
    return {
        "workhorse.task.id": task.id,
        "workhorse.task.type": task.type,
        "workhorse.task.attempt": task.attempt,
    }


def task_metric_attributes(task: TaskRecord) -> dict[str, AttributeValue]:
    return {
        "workhorse.queue.name": task.queue,
        "workhorse.task.type": task.type,
    }


@contextmanager
def start_span(
    name: str,
    attributes: Attributes,
    *,
    trace_context: object | None = None,
    parent_context: object | None = None,
    consumer: bool = False,
    marks_errors: bool = True,
    signals: tuple[type[BaseException], ...] = (),
) -> Iterator[Span]:
    """Start a span that is current while the block runs.

    OpenTelemetry would record the message and the stack of an error, so the span records no error
    by itself. If ``marks_errors`` is true, an error that leaves the block sets the error status
    and adds one ``exception`` event with only the type, as the TypeScript ``withSpan`` does. An
    error of a type in ``signals`` is not a failure, so the span keeps its status. The handler span
    sets ``marks_errors`` to false, because its own rule marks it.
    """
    if not _OTEL_AVAILABLE:
        yield _NoOpSpan()
        return
    parent = cast(Context | None, parent_context)
    # A consumer span runs a claimed task, which descends only from the trace its enqueue stored.
    # A span active where the worker runs is unrelated to the task, so both start from an empty
    # context, and a task without a stored context starts a new trace.
    if consumer:
        parent = Context()
    if isinstance(trace_context, Mapping):
        carrier = {
            key.lower(): value
            for key, value in trace_context.items()
            if isinstance(key, str) and isinstance(value, str)
        }
        parent = _PROPAGATOR.extract(carrier=carrier, context=Context())
    with _TRACER.start_as_current_span(
        name,
        context=parent,
        kind=SpanKind.CONSUMER if consumer else SpanKind.INTERNAL,
        attributes=attributes,
        record_exception=False,
        set_status_on_exception=False,
    ) as active_span:
        span = cast(Span, active_span)
        if not marks_errors:
            yield span
            return
        try:
            yield span
        except signals:
            raise
        except BaseException as error:
            # A failed mark must not replace the error of the block. type() reads the runtime type,
            # which the error cannot override as it can override __class__.
            with suppress(Exception):
                record_span_error(span, type(error).__name__)
            raise


def current_context() -> object | None:
    return otel_context.get_current() if _OTEL_AVAILABLE else None


def inject_trace_context() -> dict[str, str] | None:
    if not _OTEL_AVAILABLE:
        return None
    carrier: dict[str, str] = {}
    _PROPAGATOR.inject(carrier)
    if "traceparent" not in carrier:
        return None
    encoded = json.dumps(carrier, separators=(",", ":"), ensure_ascii=False).encode()
    return carrier if len(encoded) <= MAX_TRACE_CONTEXT_BYTES else None


def record_span_error(span: Span, error_type: str) -> None:
    if not _OTEL_AVAILABLE:
        return
    span.set_status(StatusCode.ERROR)
    span.add_event("exception", {"exception.type": error_type, "exception.escaped": False})


def emit_log(
    severity: Literal["DEBUG", "INFO", "WARN"],
    event_name: WorkhorseLogEvent,
    body: str,
    attributes: Attributes | None = None,
) -> None:
    if not _OTEL_AVAILABLE:
        return
    # A log record observes an operation. If the logger raises, the operation result must not
    # change, so the failure stops here and the record is lost. Without an application provider,
    # the record goes to no destination.
    with suppress(Exception):
        logger = _otel_logger()
        if logger is None:
            return
        logger.emit(
            severity_number=_SEVERITY_NUMBERS[severity],
            severity_text=severity,
            event_name=event_name,
            body=body,
            attributes=attributes,
        )


def log_enabled(severity: Literal["DEBUG", "INFO", "WARN"]) -> bool:
    """Whether a record of ``severity`` can reach a logger.

    A caller checks this before it builds the attributes of a record, so a disabled logger costs
    no work.
    """
    if not _OTEL_AVAILABLE:
        return False
    try:
        logger = _otel_logger()
        if logger is None:
            return False
        return bool(logger.enabled(severity_number=_SEVERITY_NUMBERS[severity]))
    except AttributeError:
        # An OpenTelemetry API without Logger.enabled. The record goes to emit.
        return True
    except Exception:
        # A logger that fails is a disabled logger.
        return False


def _guarded_add(
    counter: _Counter, amount: int | float, attributes: Attributes | None = None
) -> None:
    """Add one value of the worker, its heartbeat, or its maintenance loop.

    A value observes a step that already happened. An error of the meter loses only this value, and
    the step, the loop, and the other instruments continue, as in Ruby, the JVM, and Go
    (SM-2110).
    """
    with suppress(Exception):
        counter.add(amount, attributes)


def _guarded_record(
    histogram: _Histogram, amount: int | float, attributes: Attributes | None = None
) -> None:
    """Record one value, with the error rule of ``_guarded_add``."""
    with suppress(Exception):
        histogram.record(amount, attributes)


def record_claim(queue: str, duration_ms: float, tasks: Sequence[TaskRecord]) -> None:
    _guarded_record(
        _claim_duration,
        duration_ms,
        {
            "workhorse.queue.name": queue,
            "workhorse.claim.result": "empty" if not tasks else "claimed",
        },
    )
    # Every task in one claim shares the queue, so one add per task type is enough.
    counts: dict[str, int] = {}
    for task in tasks:
        counts[task.type] = counts.get(task.type, 0) + 1
    for task_type, count in counts.items():
        _guarded_add(
            _claimed, count, {"workhorse.queue.name": queue, "workhorse.task.type": task_type}
        )


def record_completion(task: TaskRecord) -> None:
    _guarded_add(_completed, 1, task_metric_attributes(task))


def record_failure(task: TaskRecord, outcome: str) -> None:
    attributes = {**task_metric_attributes(task), "workhorse.attempt.outcome": outcome}
    _guarded_add(_failed, 1, attributes)
    if outcome in {"ready", "scheduled"}:
        _guarded_add(_retried, 1, task_metric_attributes(task))


def record_retry(task: TaskRecord) -> None:
    _guarded_add(_retried, 1, task_metric_attributes(task))


def record_cancellation(status: str) -> None:
    """Count one ``cancel_v1`` result by its durable status.

    The count observes a cancellation that PostgreSQL already made durable. If the meter raises,
    the cancel result must not change, so the failure stops here and the count is lost.
    """
    with suppress(Exception):
        counter = _cancellations if _cancellations is not None else _cancellation_counter()
        counter.add(1, {"workhorse.cancellation.status": status})


def record_enqueue(queue: str, task_type: str, outcome: str) -> None:
    """Count one ``enqueue_many_v1`` result, as TypeScript and the JVM do.

    ``workhorse.tasks.enqueue.outcomes`` counts each result by queue and outcome.
    ``workhorse.tasks.enqueued`` counts an accepted result by queue and task type. An outer caller
    transaction can still roll back. If the meter raises, the enqueue result must not change, so
    the failure stops here and that value is lost. Each counter has its own guard.
    """
    with suppress(Exception):
        outcomes = (
            _enqueue_outcomes if _enqueue_outcomes is not None else _enqueue_outcome_counter()
        )
        outcomes.add(1, {"workhorse.queue.name": queue, "workhorse.enqueue.outcome": outcome})
    if outcome != "accepted":
        return
    with suppress(Exception):
        enqueued = _enqueued if _enqueued is not None else _enqueued_counter()
        enqueued.add(1, {"workhorse.queue.name": queue, "workhorse.task.type": task_type})


def record_redrive(status: str, count: int = 1) -> None:
    """Count ``count`` redrive results of one durable status.

    The count observes a redrive that PostgreSQL already made durable. If the meter raises, the
    redrive result must not change, so the failure stops here and the count is lost.
    """
    if count <= 0:
        return
    with suppress(Exception):
        counter = _redrives if _redrives is not None else _redrive_counter()
        counter.add(count, {"workhorse.redrive.status": status})


def record_heartbeat_failure(status: str) -> None:
    """Count one heartbeat that PostgreSQL rejected with ``status``.

    If the meter raises, the count is lost, and the status still settles the lease (SM-2110).
    """
    _guarded_add(_heartbeat_failures, 1, {"workhorse.heartbeat.status": status})


HeartbeatRoundFailureReason = Literal["timeout", "connection", "database", "other"]

# The SQLSTATE values that end a round on a server timeout: statement_timeout and
# idle_in_transaction_session_timeout.
_TIMEOUT_SQLSTATES = frozenset({"57014", "25P03"})
# The SQLSTATE values of a server shutdown. Class 08 is a connection exception too.
_SHUTDOWN_SQLSTATES = frozenset({"57P01", "57P02", "57P03"})
_SQLSTATE_PATTERN = re.compile(r"[0-9A-Z]{5}")
# The most errors that the classifier reads in one chain.
_ERROR_CHAIN_LIMIT = 16


def _error_chain(error: BaseException) -> list[BaseException]:
    """The error, the members of an exception group, `__cause__`, and `__context__`.

    The outermost error comes first. Each error counts once, so a cycle ends the walk, and the walk
    stops after `_ERROR_CHAIN_LIMIT` errors.
    """
    chain: list[BaseException] = []
    seen: set[int] = set()
    pending: list[BaseException] = [error]
    while pending and len(chain) < _ERROR_CHAIN_LIMIT:
        entry = pending.pop(0)
        if id(entry) in seen:
            continue
        seen.add(id(entry))
        chain.append(entry)
        if isinstance(entry, BaseExceptionGroup):
            pending.extend(entry.exceptions)
        pending.extend(
            nested for nested in (entry.__cause__, entry.__context__) if nested is not None
        )
    return chain


def _sqlstate(error: BaseException) -> str | None:
    """The SQLSTATE of a server error: `sqlstate` of psycopg and asyncpg, else `code`."""
    for name in ("sqlstate", "code"):
        value = getattr(error, name, None)
        if isinstance(value, str) and _SQLSTATE_PATTERN.fullmatch(value):
            return value
    return None


def _is_connection_error(error: BaseException) -> bool:
    """True for a client error that shows the round did not reach PostgreSQL or lost it."""
    # OSError covers ConnectionError (ConnectionResetError, BrokenPipeError, and others),
    # socket.gaierror for DNS, and a socket TimeoutError.
    if isinstance(error, OSError):
        return True
    # psycopg raises OperationalError without a SQLSTATE when it cannot connect, when the
    # connection is closed or lost, and when psycopg_pool.PoolTimeout gives no connection.
    if isinstance(error, psycopg.OperationalError) and _sqlstate(error) is None:
        return True
    # asyncpg raises InterfaceError for an operation on a closed connection, and
    # ConnectionDoesNotExistError (SQLSTATE 08003) when it lost the connection during one. asyncpg
    # is an optional dependency, so the class is matched by its name and module.
    return "connection is closed" in str(error) and any(
        cls.__name__ == "InterfaceError" and cls.__module__.startswith("asyncpg")
        for cls in type(error).__mro__
    )


def heartbeat_round_failure_reason(error: BaseException) -> HeartbeatRoundFailureReason:
    """The category of a heartbeat round that failed before PostgreSQL gave a verdict.

    The classifier reads the error and its chain (`_error_chain`), in this order:

    1. `timeout`: the round deadline error `HeartbeatRoundExpired` (also when the round expired
       cleanly), or SQLSTATE `57014` (statement_timeout) or `25P03`
       (idle_in_transaction_session_timeout).
    2. `connection`: a built-in `OSError` (a socket, DNS, or socket timeout error), a psycopg
       `OperationalError` without a SQLSTATE (also `psycopg_pool.PoolTimeout`), an asyncpg
       `InterfaceError` for a closed connection, a SQLSTATE of class `08`, or `57P01` to `57P03`.
    3. `database`: any other SQLSTATE.
    4. `other`: everything else.
    """
    chain = _error_chain(error)
    if any(isinstance(entry, HeartbeatRoundExpired) for entry in chain):
        return "timeout"
    sqlstate = next(
        (state for state in (_sqlstate(entry) for entry in chain) if state is not None), None
    )
    if sqlstate in _TIMEOUT_SQLSTATES:
        return "timeout"
    if (
        sqlstate is not None and (sqlstate.startswith("08") or sqlstate in _SHUTDOWN_SQLSTATES)
    ) or any(_is_connection_error(entry) for entry in chain):
        return "connection"
    return "other" if sqlstate is None else "database"


def record_heartbeat_round_failure(error: BaseException) -> None:
    """Count one heartbeat round that failed before PostgreSQL returned a status for its leases.

    The round gives no ownership verdict, so `workhorse.worker.heartbeat.failure` does not count
    it. The worker records one value for each failed round, so the rate stays bounded by the
    heartbeat interval and its busy retries. If the meter or the classifier raises, the count is
    lost, and the heartbeat thread continues with the next round (SM-2110).
    """
    with suppress(Exception):
        reason = heartbeat_round_failure_reason(error)
        _heartbeat_round_failures.add(1, {"workhorse.heartbeat.failure_reason": reason})


def record_heartbeat_late_renewals(count: int) -> None:
    """Count the late renewals of one heartbeat round.

    A renewal is late when PostgreSQL accepted it and the local lease window before it had less
    than one heartbeat interval left when the answer arrived. The counter has no attributes.
    """
    # The signal observes renewals that already happened. A failed meter must not change them.
    _guarded_add(_heartbeat_late_renewals, count)


def record_handler_execution(
    task: TaskRecord,
    outcome: TaskExecutionOutcome,
    duration_ms: float,
) -> None:
    attributes = task_metric_attributes(task)
    _guarded_record(
        _handler_duration,
        duration_ms,
        {**attributes, "workhorse.handler.outcome": outcome},
    )
    _guarded_add(_handler_runtime, duration_ms, attributes)
    # An attempt whose settlement failed has no outcome. As in TypeScript, the duration records it
    # as unknown, and workhorse.handler.executions does not count it.
    if outcome != "unknown":
        _guarded_add(
            _handler_executions,
            1,
            {**attributes, "workhorse.handler.outcome": outcome},
        )


def record_batch(
    queue: str,
    task_type: str,
    size: int,
    linger_ms: float,
    full: bool,
) -> None:
    attributes: dict[str, AttributeValue] = {
        "workhorse.queue.name": queue,
        "workhorse.task.type": task_type,
        "workhorse.handler.batch.full": full,
    }
    _guarded_record(_handler_batch_size, size, attributes)
    _guarded_record(_handler_batch_linger, linger_ms, attributes)


def record_recovery(expired_leases: int, retried: int, retry_dimensions: object) -> None:
    """Record the leases and retries of one recovery. Each instrument call is guarded."""
    if expired_leases > 0:
        _guarded_add(_expired_leases, expired_leases)
    if not isinstance(retry_dimensions, Sequence) or isinstance(retry_dimensions, (str, bytes)):
        if retried > 0:
            _guarded_add(
                _retried,
                retried,
                {"workhorse.queue.name": "unknown", "workhorse.task.type": "unknown"},
            )
        return
    retries_by_task: dict[tuple[str, str], int] = {}
    for dimension in retry_dimensions:
        if not isinstance(dimension, Mapping):
            continue
        queue = dimension.get("queue")
        task_type = dimension.get("type")
        if isinstance(queue, str) and isinstance(task_type, str):
            key = (queue, task_type)
            retries_by_task[key] = retries_by_task.get(key, 0) + 1
    attributed_retries = 0
    for (queue, task_type), count in retries_by_task.items():
        attributed_retries += count
        _guarded_add(
            _retried,
            count,
            {"workhorse.queue.name": queue, "workhorse.task.type": task_type},
        )
    if attributed_retries < retried:
        _guarded_add(
            _retried,
            retried - attributed_retries,
            {"workhorse.queue.name": "unknown", "workhorse.task.type": "unknown"},
        )


def record_maintenance(
    loop: str,
    phase: str,
    rows_affected: int,
    duration_ms: float,
    skipped_lock: bool,
    has_error: bool,
) -> None:
    """Record one maintenance phase result of ``loop``.

    As in TypeScript, ``loop`` is ``tick`` for a phase of the tick. For a phase of the background
    routines it is ``background_routines``, or ``statistics_rollup`` for a ``stat_`` phase. Each
    instrument call is guarded, so an error of the meter loses only that value.
    """
    attributes: dict[str, AttributeValue] = {
        "workhorse.maintenance.loop": loop,
        "workhorse.maintenance.phase": phase,
        "workhorse.maintenance.skipped_lock": skipped_lock,
    }
    _guarded_add(_maintenance_runs, 1, attributes)
    _guarded_add(_maintenance_rows, rows_affected, attributes)
    _guarded_record(_maintenance_duration, duration_ms, attributes)
    if has_error:
        _guarded_add(_maintenance_errors, 1, attributes)


def record_maintenance_drift(loop: str, elapsed_seconds: float, cadence_ms: int) -> None:
    """Record how much later than its cadence a maintenance loop runs, as TypeScript does.

    ``elapsed_seconds`` is the time since the last run of ``loop``, which is ``tick`` or
    ``background_routines``. A run before its cadence records zero. The value observes the loop,
    so an error of the meter stops here and the loop continues.
    """
    with suppress(Exception):
        histogram = (
            _maintenance_drift if _maintenance_drift is not None else _maintenance_drift_histogram()
        )
        histogram.record(
            max(0.0, elapsed_seconds * 1000 - cadence_ms),
            {"workhorse.maintenance.loop": loop},
        )


def record_schedule_fired(namespace: str, name: str, lag_seconds: float) -> None:
    attributes = {
        "workhorse.schedule.namespace": namespace,
        "workhorse.schedule.name": name,
    }
    # The values observe a firing that PostgreSQL already made durable. Each instrument call is
    # guarded, so an error of the meter loses only that value.
    _guarded_add(_schedules_fired, 1, attributes)
    _guarded_record(_schedule_lag, max(0.0, lag_seconds), attributes)
