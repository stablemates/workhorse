"""The Django Tasks backend of ``workhorse.django``. It needs Django 6.1.

``workhorse.django`` imports this module only when a caller asks for ``WorkhorseTaskBackend``.
Thus the enqueue helpers of ``workhorse.django`` do not import ``django.tasks``, and they work on
Django 5.2.
"""

from __future__ import annotations

import inspect
import json
from collections.abc import Mapping, Sequence
from typing import Any, cast

from django.core.exceptions import ImproperlyConfigured
from django.db import connections
from django.tasks import Task, TaskResult, TaskResultStatus
from django.tasks.backends.base import BaseTaskBackend
from django.tasks.exceptions import InvalidTask
from django.utils import timezone
from django.utils.json import normalize_json
from django.utils.module_loading import import_string

from ._telemetry import task_span_attributes as _task_span_attributes
from .django import enqueue as _enqueue, enqueue_in_atomic as _enqueue_in_atomic
from .types import EnqueueOptions, HandlerContext, Json
from .worker import Worker


def _validate_json_keys(value: Any) -> None:
    if isinstance(value, dict):
        if any(not isinstance(key, str) for key in value):
            raise TypeError("Task JSON objects must have string keys")
        for child in value.values():
            _validate_json_keys(child)
    elif isinstance(value, list):
        for child in value:
            _validate_json_keys(child)


class WorkhorseTaskBackend(BaseTaskBackend):
    """Transactional submission and allowlisted synchronous execution, without result lookup.

    By default, ``enqueue()`` requires ``transaction.atomic(using=DATABASE_ALIAS)``. With
    ``REQUIRE_ATOMIC`` set to ``False``, a submission outside an atomic block commits at once.
    """

    # An instance that an earlier release pickled has no require_atomic attribute. This class
    # default keeps the strict acceptance for that instance.
    require_atomic: bool = True

    def __init__(self, alias: str, params: dict[str, Any]) -> None:
        queues = params.get("QUEUES", ["default"])
        if (
            not isinstance(queues, (list, tuple))
            or not queues
            or any(not isinstance(queue, str) or not queue for queue in queues)
        ):
            raise ImproperlyConfigured("QUEUES must be a nonempty list of queue names")
        super().__init__(alias, params)
        database_alias = self.options.get("DATABASE_ALIAS")
        paths = self.options.get("TASK_PATHS")
        attempts = self.options.get("MAX_ATTEMPTS", 25)
        require_atomic = self.options.get("REQUIRE_ATOMIC", True)
        if not isinstance(database_alias, str) or not database_alias:
            raise ImproperlyConfigured("Workhorse requires an explicit DATABASE_ALIAS")
        if (
            not isinstance(paths, (list, tuple))
            or not paths
            or any(not isinstance(path, str) or "." not in path for path in paths)
            or len(set(paths)) != len(paths)
        ):
            raise ImproperlyConfigured("TASK_PATHS must be a nonempty list of unique task paths")
        if isinstance(attempts, bool) or not isinstance(attempts, int) or not 1 <= attempts <= 100:
            raise ImproperlyConfigured("MAX_ATTEMPTS must be an integer between 1 and 100")
        if not isinstance(require_atomic, bool):
            raise ImproperlyConfigured("REQUIRE_ATOMIC must be True or False")
        self.database_alias = database_alias
        self.task_paths = tuple(paths)
        self.max_attempts = attempts
        self.require_atomic = require_atomic
        self.task_type = f"django.tasks.{alias}"

    def validate_task(self, task: Task[Any, Any]) -> None:
        super().validate_task(task)
        if task.backend != self.alias:
            raise InvalidTask("Task backend does not match this Workhorse backend")
        if task.takes_context:
            raise InvalidTask("Workhorse does not supply Django TaskContext")
        if task.module_path not in self.task_paths:
            raise InvalidTask("Task path is not registered in TASK_PATHS")

    def _resolve(self, path: str) -> Task[Any, Any]:
        if path not in self.task_paths:
            raise InvalidTask("Task path is not registered in TASK_PATHS")
        registered = import_string(path)
        if not isinstance(registered, Task) or registered.module_path != path:
            raise InvalidTask("TASK_PATHS must resolve to decorated module-level Tasks")
        self.validate_task(registered.using(backend=self.alias, queue_name=sorted(self.queues)[0]))
        return registered

    def enqueue(
        self, task: Task[Any, Any], args: Sequence[Any], kwargs: Mapping[str, Any]
    ) -> TaskResult[Any, Any]:
        self.validate_task(task)
        registered = self._resolve(task.module_path)
        if registered.func is not task.func:
            raise InvalidTask("Task function differs from its registered decorated Task")
        normalized_args = cast(list[Any], normalize_json(list(args)))
        normalized_kwargs = cast(dict[str, Any], normalize_json(dict(kwargs)))
        if any(not isinstance(key, str) for key in normalized_kwargs):
            raise TypeError("Task keyword arguments must have string keys")
        inspect.signature(task.func).bind(*normalized_args, **normalized_kwargs)
        payload = {
            "version": 1,
            "backend": self.alias,
            "path": task.module_path,
            "queue": task.queue_name,
            "args": normalized_args,
            "kwargs": normalized_kwargs,
        }
        _validate_json_keys(payload)
        json.dumps(payload, allow_nan=False)
        submit = _enqueue_in_atomic if self.require_atomic else _enqueue
        accepted = submit(
            self.task_type,
            cast(Json, payload),
            using=self.database_alias,
            options=EnqueueOptions(queue=task.queue_name, max_attempts=self.max_attempts),
        )
        return TaskResult(
            task=task,
            id=accepted.task_id,
            status=TaskResultStatus.READY,
            enqueued_at=timezone.now(),
            started_at=None,
            finished_at=None,
            last_attempted_at=None,
            args=normalized_args,
            kwargs=normalized_kwargs,
            backend=self.alias,
            errors=[],
            worker_ids=[],
        )

    def bind_worker(self, worker: Worker) -> None:
        """Resolve trusted configuration at startup, never an import supplied by a payload."""
        registry = {path: self._resolve(path) for path in self.task_paths}

        def execute(payload: Any, context: HandlerContext) -> Json:
            # Each task runs on its own handler thread, which ends with the task. Thus a Django
            # connection that the task opened is never reused. Close it here, so that a persistent
            # connection does not stay open until garbage collection. A Django pool gets the
            # connection back.
            try:
                return run_task(payload, context)
            finally:
                close_connections(context)

        def close_connections(context: HandlerContext) -> None:
            # A failed close must not change the outcome of the task or replace its error, and
            # the other aliases must still close. Thus each alias closes on its own, and the
            # worker only logs a failure.
            for connection in connections.all(initialized_only=True):
                try:
                    connection.close()
                except Exception as error:
                    # A worker record: it goes to the log sink of the worker (ADR 0131).
                    worker._log_sink.emit(
                        "WARN",
                        "workhorse.django.connection_close_failed",
                        "Django connection could not be closed after a task",
                        {
                            **_task_span_attributes(context.task),
                            "workhorse.queue.name": context.task.queue,
                            "workhorse.worker.id": worker.worker_id,
                            "workhorse.django.database_alias": connection.alias,
                            "error.type": error.__class__.__name__,
                        },
                    )

        def run_task(payload: Any, context: HandlerContext) -> Json:
            if (
                not isinstance(payload, dict)
                or set(payload) != {"version", "backend", "path", "queue", "args", "kwargs"}
                or type(payload["version"]) is not int
                or payload["version"] != 1
                or payload["backend"] != self.alias
                or not isinstance(payload["path"], str)
                or payload["path"] not in registry
                or not isinstance(payload["queue"], str)
                or payload["queue"] not in self.queues
                or payload["queue"] != context.task.queue
                or not isinstance(payload["args"], list)
                or not isinstance(payload["kwargs"], dict)
                or any(not isinstance(key, str) for key in payload["kwargs"])
            ):
                raise InvalidTask("Invalid or unregistered Workhorse Django task envelope")
            _validate_json_keys(payload)
            json.dumps(payload, allow_nan=False)
            registered = registry[payload["path"]]
            inspect.signature(registered.func).bind(*payload["args"], **payload["kwargs"])
            returned = registered.func(*payload["args"], **payload["kwargs"])
            if inspect.isawaitable(returned):
                if inspect.iscoroutine(returned):
                    returned.close()
                raise InvalidTask("Workhorse does not execute coroutine task results")
            return None

        worker.handle(self.task_type, execute)
