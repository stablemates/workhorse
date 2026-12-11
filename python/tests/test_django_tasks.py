from __future__ import annotations

import copy
import importlib
import os
import pickle
import subprocess
import sys
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, cast

import psycopg
import pytest
import test_django_enqueue as transaction_fixture
from asgiref.sync import async_to_sync, sync_to_async
from django.core.exceptions import ImproperlyConfigured
from django.db import connections, transaction
from django.db.transaction import TransactionManagementError
from django.tasks import Task, TaskResult, TaskResultStatus, task_backends
from django.tasks.exceptions import InvalidTask
from django.test import override_settings
from psycopg_pool import ConnectionPool

from workhorse import EnqueueOptions, Worker, _django_tasks as backend_module
from workhorse.django import WorkhorseTaskBackend, enqueue_in_atomic

pytestmark = pytest.mark.integration
PATH = "django_tasks.greet"
business_model = transaction_fixture.business_model
django_database = transaction_fixture.django_database
visible_counts = transaction_fixture.visible_counts


@contextmanager
def configured_backend(django_database: str, **options: Any) -> Iterator[WorkhorseTaskBackend]:
    configured = {
        "default": {
            "BACKEND": "workhorse.django.WorkhorseTaskBackend",
            "QUEUES": ["default", "urgent"],
            "OPTIONS": {
                "DATABASE_ALIAS": django_database,
                "TASK_PATHS": [PATH],
                "MAX_ATTEMPTS": 2,
                **options,
            },
        }
    }
    sys.path.insert(0, str(Path(__file__).parents[1] / "examples"))
    try:
        with override_settings(TASKS=configured):
            sys.modules.pop("django_tasks", None)
            importlib.import_module("django_tasks")
            yield task_backends["default"]
    finally:
        sys.modules.pop("django_tasks", None)
        sys.path.pop(0)


@pytest.fixture
def backend(django_database: str) -> Iterator[WorkhorseTaskBackend]:
    with configured_backend(django_database) as selected:
        yield selected


@pytest.fixture
def adaptive_backend(django_database: str) -> Iterator[WorkhorseTaskBackend]:
    with configured_backend(django_database, REQUIRE_ATOMIC=False) as selected:
        yield selected


def decorated() -> Any:
    return importlib.import_module("django_tasks").greet


@pytest.mark.parametrize("rollback", [False, True])
def test_joint_outcomes(backend: WorkhorseTaskBackend, database_url: str, rollback: bool) -> None:
    with transaction.atomic(using=backend.database_alias):
        with connections[backend.database_alias].cursor() as cursor:
            cursor.execute("INSERT INTO django_orders VALUES (1, 'accepted')")
        result = decorated().using(queue_name="urgent").enqueue(("world",), punctuation=b"?")
        assert isinstance(result, TaskResult)
        assert result.status == TaskResultStatus.READY
        assert result.args == [["world"]]
        assert result.kwargs == {"punctuation": "?"}
        assert result.worker_ids == [] and result.attempts == 0 and not result.is_finished
        assert visible_counts(database_url) == (0, 0)
        transaction.set_rollback(rollback, using=backend.database_alias)
    assert visible_counts(database_url) == ((0, 0) if rollback else (1, 1))
    with psycopg.connect(database_url, autocommit=True) as observer:
        row = observer.execute(
            "SELECT id::text, queue_name, max_attempts, payload FROM workhorse.task"
        ).fetchone()
        if not rollback:
            assert row is not None and row[:3] == (result.id, "urgent", 2)
            assert row[3]["args"] == [["world"]]


def test_savepoint_and_outside_atomic(backend: WorkhorseTaskBackend, database_url: str) -> None:
    with pytest.raises(TransactionManagementError):
        decorated().enqueue("outside")
    with transaction.atomic(using=backend.database_alias):
        decorated().enqueue("outer")
        with transaction.atomic(using=backend.database_alias):
            decorated().enqueue("inner")
            transaction.set_rollback(True, using=backend.database_alias)
        assert visible_counts(database_url) == (0, 0)
    assert visible_counts(database_url) == (0, 1)


def test_require_atomic_true_keeps_the_strict_acceptance(
    django_database: str, database_url: str
) -> None:
    with configured_backend(django_database, REQUIRE_ATOMIC=True) as strict:
        assert strict.require_atomic
        with pytest.raises(TransactionManagementError, match=r"requires transaction\.atomic"):
            decorated().enqueue("outside")
    assert visible_counts(database_url) == (0, 0)


def test_a_backend_pickled_without_require_atomic_keeps_the_strict_acceptance(
    backend: WorkhorseTaskBackend, database_url: str
) -> None:
    # A backend that an earlier release pickled has no require_atomic attribute.
    earlier = copy.copy(backend)
    del earlier.require_atomic
    restored = pickle.loads(pickle.dumps(earlier))
    assert "require_atomic" not in vars(restored)
    task = decorated()
    with pytest.raises(TransactionManagementError, match=r"requires transaction\.atomic"):
        restored.enqueue(task, ["outside"], {})
    assert visible_counts(database_url) == (0, 0)
    with transaction.atomic(using=restored.database_alias):
        result = restored.enqueue(task, ["inside"], {})
        assert visible_counts(database_url) == (0, 0)
    assert result.status == TaskResultStatus.READY
    assert visible_counts(database_url) == (0, 1)


def test_require_atomic_false_commits_a_task_outside_atomic_at_once(
    adaptive_backend: WorkhorseTaskBackend, database_url: str
) -> None:
    assert not adaptive_backend.require_atomic
    result = decorated().using(queue_name="urgent").enqueue("outside")
    assert result.status == TaskResultStatus.READY
    assert visible_counts(database_url) == (0, 1)
    with psycopg.connect(database_url, autocommit=True) as observer:
        assert observer.execute(
            "SELECT id::text, queue_name, max_attempts FROM workhorse.task"
        ).fetchone() == (result.id, "urgent", 2)
    async_to_sync(decorated().aenqueue)("outside, async")
    assert visible_counts(database_url) == (0, 2)


@pytest.mark.parametrize("rollback", [False, True])
def test_require_atomic_false_joins_an_atomic_block(
    adaptive_backend: WorkhorseTaskBackend, database_url: str, rollback: bool
) -> None:
    with transaction.atomic(using=adaptive_backend.database_alias):
        with connections[adaptive_backend.database_alias].cursor() as cursor:
            cursor.execute("INSERT INTO django_orders VALUES (1, 'accepted')")
        decorated().enqueue("inside")
        assert visible_counts(database_url) == (0, 0)
        transaction.set_rollback(rollback, using=adaptive_backend.database_alias)
    assert visible_counts(database_url) == ((0, 0) if rollback else (1, 1))


@pytest.mark.parametrize("rollback", [False, True])
def test_inherited_async_transaction(
    backend: WorkhorseTaskBackend, database_url: str, rollback: bool
) -> None:
    def whole_transaction() -> TaskResult[Any, Any]:
        try:
            with transaction.atomic(using=backend.database_alias):
                with connections[backend.database_alias].cursor() as cursor:
                    cursor.execute("INSERT INTO django_orders VALUES (1, 'async')")
                result = async_to_sync(decorated().aenqueue)("async")
                assert visible_counts(database_url) == (0, 0)
                transaction.set_rollback(rollback, using=backend.database_alias)
                return result
        finally:
            connections[backend.database_alias].close()
            del connections[backend.database_alias]

    async def caller() -> TaskResult[Any, Any]:
        return await sync_to_async(whole_transaction, thread_sensitive=True)()

    result = async_to_sync(caller)()
    assert result.status == TaskResultStatus.READY
    assert visible_counts(database_url) == ((0, 0) if rollback else (1, 1))
    with pytest.raises(TransactionManagementError):
        async_to_sync(decorated().aenqueue)("outside")


@pytest.mark.parametrize(
    "override", [{"priority": 1}, {"run_after": "later"}, {"queue_name": "unregistered"}]
)
def test_unsupported_overrides(backend: WorkhorseTaskBackend, override: dict[str, Any]) -> None:
    assert not any(
        (
            backend.supports_defer,
            backend.supports_priority,
            backend.supports_async_task,
            backend.supports_get_result,
        )
    )
    with pytest.raises(InvalidTask):
        decorated().using(**override)


@pytest.mark.parametrize("value", [object(), float("nan"), float("inf"), {1: "bad key"}])
def test_invalid_json(backend: WorkhorseTaskBackend, value: Any) -> None:
    with transaction.atomic(using=backend.database_alias), pytest.raises((TypeError, ValueError)):
        decorated().enqueue("json", punctuation=value)


def test_invalid_definitions_and_arguments(backend: WorkhorseTaskBackend) -> None:
    def local() -> None:
        pass

    with pytest.raises(InvalidTask):
        Task(func=local)
    with pytest.raises(TypeError):
        decorated().enqueue()
    with pytest.raises(TypeError):
        decorated().enqueue("name", unknown=True)
    with pytest.raises(InvalidTask):
        backend._resolve("os.system")
    original = backend.task_paths
    backend.task_paths = ("os.system",)
    try:
        with pytest.raises(InvalidTask, match="decorated"):
            backend._resolve("os.system")
    finally:
        backend.task_paths = original


@pytest.mark.parametrize(
    "options",
    [
        {},
        {"DATABASE_ALIAS": "business", "TASK_PATHS": []},
        {"DATABASE_ALIAS": "business", "TASK_PATHS": [PATH], "MAX_ATTEMPTS": False},
        {"DATABASE_ALIAS": "business", "TASK_PATHS": [PATH], "REQUIRE_ATOMIC": 0},
        {"DATABASE_ALIAS": "business", "TASK_PATHS": [PATH], "REQUIRE_ATOMIC": "false"},
        {"DATABASE_ALIAS": "business", "TASK_PATHS": [PATH], "REQUIRE_ATOMIC": None},
    ],
)
def test_invalid_configuration(backend: WorkhorseTaskBackend, options: dict[str, Any]) -> None:
    assert backend.alias == "default"
    with pytest.raises(ImproperlyConfigured):
        WorkhorseTaskBackend("default", {"OPTIONS": options})


def test_worker_retry_and_final_failure(
    backend: WorkhorseTaskBackend,
    database_url: str,
    worker_pool: ConnectionPool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with transaction.atomic(using=backend.database_alias):
        successful = decorated().enqueue("success")
        transient = decorated().enqueue("transient")
        failing = decorated().enqueue("failure")
    original = decorated().func
    calls: list[str] = []

    def fails(name: str, *, punctuation: str = "!") -> Any:
        calls.append(name)
        if name == "failure" or (name == "transient" and calls.count(name) == 1):
            raise RuntimeError("handler failed")
        return original(name, punctuation=punctuation)

    fails.__module__ = "django_tasks"
    fails.__qualname__ = "greet"
    monkeypatch.setattr(importlib.import_module("django_tasks"), "greet", Task(func=fails))
    for _attempt in range(5):
        worker = Worker(worker_pool, retry_delay_ms=0)
        backend.bind_worker(worker)
        worker.run_once()
    with psycopg.connect(database_url, autocommit=True) as observer:
        rows = observer.execute(
            "SELECT task_id::text, state, current_attempt, result FROM workhorse.task_outcome"
        ).fetchall()
    outcomes = {row[0]: row[1:] for row in rows}
    assert outcomes[successful.id] == ("succeeded", 1, None)
    assert outcomes[transient.id] == ("succeeded", 2, None)
    assert outcomes[failing.id] == ("failed", 2, None)
    assert calls.count("failure") == 2
    assert successful.status == TaskResultStatus.READY
    for operation in (
        successful.refresh,
        lambda: backend.get_result(successful.id),
        lambda: async_to_sync(backend.aget_result)(successful.id),
    ):
        with pytest.raises(NotImplementedError):
            operation()


@pytest.mark.parametrize("outcome", ["success", "failure"])
def test_worker_closes_django_connections_of_each_task(
    backend: WorkhorseTaskBackend,
    database_url: str,
    worker_pool: ConnectionPool,
    monkeypatch: pytest.MonkeyPatch,
    outcome: str,
) -> None:
    # A handler thread ends with its task, so a persistent connection that the task opened is
    # never reused. The worker must close it, not leave it to the garbage collector.
    monkeypatch.setitem(connections[backend.database_alias].settings_dict, "CONN_MAX_AGE", None)
    with transaction.atomic(using=backend.database_alias):
        decorated().enqueue(outcome)
    backend_pids: list[int] = []

    def queries(name: str) -> Any:
        with connections[backend.database_alias].cursor() as cursor:
            cursor.execute("SELECT pg_backend_pid()")
            backend_pids.append(cursor.fetchone()[0])
        if name == "failure":
            raise RuntimeError("handler failed")
        return None

    queries.__module__ = "django_tasks"
    queries.__qualname__ = "greet"
    monkeypatch.setattr(importlib.import_module("django_tasks"), "greet", Task(func=queries))
    worker = Worker(worker_pool, retry_delay_ms=0)
    backend.bind_worker(worker)
    assert worker.run_once()
    # The failing task runs both of its attempts, each on its own thread.
    assert len(backend_pids) == (1 if outcome == "success" else 2)
    with psycopg.connect(database_url, autocommit=True) as observer:
        row = observer.execute(
            "SELECT count(*) FROM pg_stat_activity WHERE pid = ANY(%s)", (backend_pids,)
        ).fetchone()
    assert row == (0,)


@pytest.fixture
def second_alias(backend: WorkhorseTaskBackend) -> Iterator[str]:
    alias = f"{backend.database_alias}_second"
    configuration = dict(connections.databases[backend.database_alias])
    connections.databases[alias] = connections.configure_settings(
        {"default": {}, alias: configuration}
    )[alias]
    try:
        yield alias
    finally:
        connections[alias].close()
        del connections[alias]
        del connections.databases[alias]


@pytest.mark.parametrize("outcome", ["success", "failure"])
def test_a_failed_connection_close_keeps_the_task_outcome(
    backend: WorkhorseTaskBackend,
    second_alias: str,
    database_url: str,
    worker_pool: ConnectionPool,
    monkeypatch: pytest.MonkeyPatch,
    outcome: str,
) -> None:
    # The first close after each task raises. The outcome of the task must not change, the other
    # alias must still close, and the worker must log the failure.
    aliases = (backend.database_alias, second_alias)
    for alias in aliases:
        monkeypatch.setitem(connections[alias].settings_dict, "CONN_MAX_AGE", None)
    with transaction.atomic(using=backend.database_alias):
        result = decorated().enqueue(outcome)
    backend_pids: list[int] = []
    task_threads: set[threading.Thread] = set()
    failed_threads: set[threading.Thread] = set()
    failed_aliases: list[str] = []
    wrapper = type(connections[backend.database_alias])
    close = wrapper.close

    def failing_close(self: Any) -> None:
        close(self)
        thread = threading.current_thread()
        if thread in task_threads and thread not in failed_threads:
            failed_threads.add(thread)
            failed_aliases.append(self.alias)
            raise ConnectionError("close failed")

    def queries(name: str) -> Any:
        task_threads.add(threading.current_thread())
        for alias in aliases:
            with connections[alias].cursor() as cursor:
                cursor.execute("SELECT pg_backend_pid()")
                backend_pids.append(cursor.fetchone()[0])
        if name == "failure":
            raise RuntimeError("handler failed")
        return None

    records: list[tuple[str, str, str, dict[str, Any]]] = []
    monkeypatch.setattr(wrapper, "close", failing_close)
    queries.__module__ = "django_tasks"
    queries.__qualname__ = "greet"
    monkeypatch.setattr(importlib.import_module("django_tasks"), "greet", Task(func=queries))
    worker = Worker(worker_pool, retry_delay_ms=0)
    # The record is a worker record, so it goes to the log sink of the worker (ADR 0131).
    emit = worker._log_sink.emit

    def record_close_failure(*record: Any) -> None:
        if record[1] == "workhorse.django.connection_close_failed":
            records.append(cast(Any, record))
        emit(*record)

    monkeypatch.setattr(worker._log_sink, "emit", record_close_failure)
    backend.bind_worker(worker)
    assert worker.run_once()
    attempts = 1 if outcome == "success" else 2
    assert len(backend_pids) == 2 * attempts
    with psycopg.connect(database_url, autocommit=True) as observer:
        open_connections = observer.execute(
            "SELECT count(*) FROM pg_stat_activity WHERE pid = ANY(%s)", (backend_pids,)
        ).fetchone()
        row = observer.execute(
            "SELECT state, current_attempt, error->>'message' "
            "FROM workhorse.task_outcome WHERE task_id = %s",
            (result.id,),
        ).fetchone()
    assert open_connections == (0,)
    if outcome == "success":
        assert row == ("succeeded", 1, None)
    else:
        assert row == ("failed", 2, "handler failed")
    assert len(failed_aliases) == attempts
    assert [record[:3] for record in records] == [
        (
            "WARN",
            "workhorse.django.connection_close_failed",
            "Django connection could not be closed after a task",
        )
    ] * attempts
    for record, alias, attempt in zip(records, failed_aliases, range(1, attempts + 1), strict=True):
        assert record[3] == {
            "workhorse.task.id": result.id,
            "workhorse.task.type": backend.task_type,
            "workhorse.task.attempt": attempt,
            "workhorse.queue.name": "default",
            "workhorse.worker.id": worker.worker_id,
            "workhorse.django.database_alias": alias,
            "error.type": "ConnectionError",
        }


def test_cross_process_worker_and_results(
    backend: WorkhorseTaskBackend, database_url: str, tmp_path: Path
) -> None:
    with transaction.atomic(using=backend.database_alias):
        result = decorated().using(queue_name="urgent").enqueue("other process")
    configuration = {
        "default": {
            "BACKEND": "workhorse.django.WorkhorseTaskBackend",
            "QUEUES": ["default", "urgent"],
            "OPTIONS": {"DATABASE_ALIAS": "business", "TASK_PATHS": [PATH]},
        }
    }
    (tmp_path / "tasks_settings.py").write_text(
        f"TASKS = {configuration!r}\nDATABASES = {{'default': {{}}}}\n"
        "INSTALLED_APPS = []\nUSE_TZ = True\n"
    )
    examples = Path(__file__).parents[1] / "examples"
    environment = {
        **os.environ,
        "DJANGO_SETTINGS_MODULE": "tasks_settings",
        "PYTHONPATH": os.pathsep.join((str(tmp_path), str(examples))),
    }
    completed = subprocess.run(
        [
            sys.executable,
            "-c",
            "import django; django.setup(); import django_tasks; django_tasks.main()",
            "--database-url",
            database_url,
            "--once",
        ],
        env=environment,
        check=False,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert completed.returncode == 0, completed.stderr
    with psycopg.connect(database_url, autocommit=True) as observer:
        assert observer.execute(
            "SELECT state, result FROM workhorse.task_outcome WHERE task_id = %s", (result.id,)
        ).fetchone() == ("succeeded", None)
    lookup = subprocess.run(
        [
            sys.executable,
            "-c",
            "import django; django.setup(); "
            "from django.tasks import task_backends; "
            f"task_backends['default'].get_result({result.id!r})",
        ],
        env=environment,
        check=False,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert lookup.returncode != 0 and "NotImplementedError" in lookup.stderr


@pytest.mark.parametrize("distribution", ["wheel", "sdist"])
def test_optional_installed_module(
    distribution: str, installed_distribution_interpreters: dict[str, Path]
) -> None:
    bare = subprocess.run(
        [
            str(installed_distribution_interpreters[distribution]),
            "-c",
            "import importlib.util; import workhorse; "
            "assert importlib.util.find_spec('django') is None",
        ],
        check=False,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert bare.returncode == 0, bare.stderr
    optional = subprocess.run(
        [
            str(installed_distribution_interpreters[f"{distribution}-django"]),
            "-c",
            "from workhorse.django import WorkhorseTaskBackend, enqueue, enqueue_in_atomic; "
            "from django.tasks.backends.base import BaseTaskBackend; "
            "assert issubclass(WorkhorseTaskBackend, BaseTaskBackend)",
        ],
        check=False,
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert optional.returncode == 0, optional.stderr


async def coroutine_handler(name: str) -> str:
    return name


def context_handler(context: Any) -> None:
    assert context is not None


@pytest.mark.parametrize("kind", ["coroutine", "context"])
def test_rejected_handler_kinds(backend: WorkhorseTaskBackend, kind: str) -> None:
    function = coroutine_handler if kind == "coroutine" else context_handler
    backend.task_paths = (*backend.task_paths, f"{function.__module__}.{function.__qualname__}")
    with pytest.raises(InvalidTask, match=r"async|TaskContext"):
        Task(func=function, takes_context=kind == "context")


def test_backend_override_maps_explicit_database(
    backend: WorkhorseTaskBackend, database_url: str
) -> None:
    options = {"DATABASE_ALIAS": backend.database_alias, "TASK_PATHS": [PATH]}
    configured = {
        "default": {"BACKEND": "workhorse.django.WorkhorseTaskBackend", "OPTIONS": options},
        "alternate": {
            "BACKEND": "workhorse.django.WorkhorseTaskBackend",
            "QUEUES": ["urgent"],
            "OPTIONS": options,
        },
    }
    with override_settings(TASKS=configured), transaction.atomic(using=backend.database_alias):
        selected = decorated().using(backend="alternate", queue_name="urgent")
        result = selected.enqueue("override")
        assert result.task is selected and result.backend == "alternate"
        assert task_backends["alternate"].database_alias == backend.database_alias
        assert visible_counts(database_url) == (0, 0)
    with psycopg.connect(database_url, autocommit=True) as observer:
        assert observer.execute(
            "SELECT task_type, queue_name, payload->>'backend' FROM workhorse.task"
        ).fetchone() == ("django.tasks.alternate", "urgent", "alternate")


@pytest.mark.parametrize("alteration", ["path", "backend", "queue", "version", "args"])
def test_worker_rejects_envelope_without_importing_payload(
    backend: WorkhorseTaskBackend,
    database_url: str,
    worker_pool: ConnectionPool,
    monkeypatch: pytest.MonkeyPatch,
    alteration: str,
) -> None:
    worker = Worker(worker_pool)
    backend.bind_worker(worker)
    payload: dict[str, Any] = {
        "version": 1,
        "backend": "default",
        "path": PATH,
        "queue": "default",
        "args": ["valid"],
        "kwargs": {},
    }
    payload[alteration] = {
        "path": "os.system",
        "backend": "other",
        "queue": "urgent",
        "version": True,
        "args": {"wrong": "shape"},
    }[alteration]
    with transaction.atomic(using=backend.database_alias):
        result = enqueue_in_atomic(
            backend.task_type,
            payload,
            using=backend.database_alias,
            options=EnqueueOptions(max_attempts=1),
        )

    def forbidden_import(_path: str) -> None:
        pytest.fail("Execution imported a path instead of using its startup registry")

    monkeypatch.setattr(backend_module, "import_string", forbidden_import)
    assert worker.run_once()
    with psycopg.connect(database_url, autocommit=True) as observer:
        assert observer.execute(
            "SELECT state, error->>'message' FROM workhorse.task_outcome WHERE task_id = %s",
            (result.task_id,),
        ).fetchone() == ("failed", "Invalid or unregistered Workhorse Django task envelope")


def test_callable_identity_cannot_spoof_registered_path(backend: WorkhorseTaskBackend) -> None:
    assert backend.alias == "default"

    def spoof(name: str) -> str:
        return name

    spoof.__module__ = "django_tasks"
    spoof.__qualname__ = "greet"
    impostor = Task(func=spoof)
    with pytest.raises(InvalidTask, match="differs"):
        impostor.enqueue("not registered")
