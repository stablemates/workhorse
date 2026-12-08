"""The dashboard host gets a new connection after it loses one."""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import re
import time
from collections.abc import Callable, Iterable, Iterator
from threading import Barrier, Event, Thread
from typing import Any, cast
from urllib.parse import urlsplit, urlunsplit

import conftest
import psycopg
import pytest
from psycopg_pool import ConnectionPool

from workhorse import Queue
from workhorse._statements import DriverStatement
from workhorse.dashboard import DashboardHost, DashboardPrincipal

_ORIGIN = "https://example.test"
_AUDIT = {"actor": "ignored", "reason": "Reconnect test", "requestId": "reconnect-test"}


def _call(host: DashboardHost, procedure: str, value: object = None) -> tuple[int, Any]:
    payload = json.dumps({"json": value}).encode()
    environ: dict[str, object] = {
        "REQUEST_METHOD": "POST",
        "PATH_INFO": f"/workhorse/rpc/dashboard/{procedure}",
        "wsgi.url_scheme": "https",
        "HTTP_HOST": "example.test",
        "HTTP_ORIGIN": _ORIGIN,
        "CONTENT_LENGTH": str(len(payload)),
        "CONTENT_TYPE": "application/json",
        "wsgi.input": io.BytesIO(payload),
    }
    captured: dict[str, str] = {}

    def start_response(status: str, _headers: list[tuple[str, str]]) -> None:
        captured["status"] = status

    body = b"".join(cast(Iterable[bytes], host(environ, start_response)))
    return int(captured["status"].split()[0]), json.loads(body)


def _get(host: DashboardHost, path: str) -> tuple[int, bytes]:
    environ: dict[str, object] = {
        "REQUEST_METHOD": "GET",
        "PATH_INFO": path,
        "wsgi.url_scheme": "https",
        "HTTP_HOST": "example.test",
        "wsgi.input": io.BytesIO(b""),
    }
    captured: dict[str, str] = {}

    def start_response(status: str, _headers: list[tuple[str, str]]) -> None:
        captured["status"] = status

    body = b"".join(cast(Iterable[bytes], host(environ, start_response)))
    return int(captured["status"].split()[0]), body


def _in_thread(call: Callable[[], object]) -> tuple[Thread, list[object]]:
    """Start `call` in a daemon thread. The list gets its result."""
    results: list[object] = []
    thread = Thread(target=lambda: results.append(call()), daemon=True)
    thread.start()
    return thread, results


def _host(connection: object, **options: Any) -> DashboardHost:
    return DashboardHost(
        connection,
        authorize=lambda _: DashboardPrincipal("operator@example.test"),
        environment="test",
        **options,
    )


class _Factory:
    """A connection factory that records each connection it opens."""

    def __init__(self, database_url: str) -> None:
        self._database_url = database_url
        self.opened: list[psycopg.Connection[Any]] = []

    def __call__(self) -> psycopg.Connection[Any]:
        # A factory bounds its connect time, because the host calls it while other requests wait.
        connection = psycopg.connect(self._database_url, autocommit=True, connect_timeout=5)
        self.opened.append(connection)
        return connection

    def close(self) -> None:
        for connection in self.opened:
            connection.close()


def _terminate(database_url: str, pid: int) -> None:
    """End the backend `pid` and wait until PostgreSQL no longer lists it."""
    with psycopg.connect(database_url, autocommit=True) as admin:
        admin.execute("SELECT pg_terminate_backend(%s)", (pid,))
        deadline = time.monotonic() + 10
        while admin.execute(
            "SELECT count(*) FROM pg_stat_activity WHERE pid = %s", (pid,)
        ).fetchone() != (0,):
            assert time.monotonic() < deadline, f"backend {pid} did not end"
            time.sleep(0.05)


def _queue_controls(database_url: str, queue: str) -> int:
    with psycopg.connect(database_url, autocommit=True) as admin:
        row = admin.execute(
            "SELECT count(*) FROM workhorse.queue_control WHERE queue_name = %s", (queue,)
        ).fetchone()
    assert row is not None
    return int(row[0])


@pytest.mark.integration
def test_a_factory_host_opens_a_new_connection_after_a_drop(database_url: str) -> None:
    factory = _Factory(database_url)
    try:
        host = _host(factory)
        assert factory.opened == []

        assert _call(host, "taskCounts")[0] == 200
        assert len(factory.opened) == 1
        _terminate(database_url, factory.opened[0].info.backend_pid)

        # The request that finds the lost connection fails with the existing answer.
        status, body = _call(host, "taskCounts")
        assert status == 500
        assert body["json"]["code"] == "INTERNAL_SERVER_ERROR"
        assert factory.opened[0].closed

        # The next request gets a new connection from the factory.
        assert _call(host, "taskCounts")[0] == 200
        assert len(factory.opened) == 2
        assert not factory.opened[1].closed
    finally:
        factory.close()


@pytest.mark.integration
def test_a_factory_host_never_sends_a_mutation_again(database_url: str) -> None:
    factory = _Factory(database_url)
    try:
        host = _host(factory)
        assert _call(host, "taskCounts")[0] == 200
        _terminate(database_url, factory.opened[0].info.backend_pid)

        status, body = _call(
            host, "setQueuePaused", {"queue": "reconnect", "paused": True, "audit": _AUDIT}
        )
        assert status == 500
        assert body["json"]["code"] == "INTERNAL_SERVER_ERROR"
        # The host did not open a new connection to send the mutation again.
        assert len(factory.opened) == 1
        assert _queue_controls(database_url, "reconnect") == 0

        assert _call(host, "taskCounts")[0] == 200
        assert len(factory.opened) == 2
        assert _queue_controls(database_url, "reconnect") == 0

        # A mutation on the new connection applies one time.
        status, body = _call(
            host, "setQueuePaused", {"queue": "reconnect", "paused": True, "audit": _AUDIT}
        )
        assert (status, body) == (200, {"json": {"paused": True}})
        assert _queue_controls(database_url, "reconnect") == 1
    finally:
        factory.close()


def _leave_without_autocommit(connection: psycopg.Connection[Any]) -> None:
    connection.autocommit = False


def _leave_inside_a_transaction(connection: psycopg.Connection[Any]) -> None:
    connection.execute("BEGIN")


@pytest.mark.integration
@pytest.mark.parametrize("skip_check", [False, True], ids=["checked", "unchecked"])
@pytest.mark.parametrize(
    "change",
    [_leave_without_autocommit, _leave_inside_a_transaction],
    ids=["autocommit-off", "inside-a-transaction"],
)
def test_a_factory_host_refuses_a_kept_connection_that_changed(
    database_url: str,
    change: Callable[[psycopg.Connection[Any]], None],
    skip_check: bool,
) -> None:
    """The host checks a kept factory connection again on each request, not only a new one."""
    factory = _Factory(database_url)
    try:
        host = _host(factory, _skip_compatibility_check=skip_check)
        assert _call(host, "taskCounts")[0] == 200
        assert len(factory.opened) == 1
        # The application changes the kept connection between two requests.
        change(factory.opened[0])

        status, body = _call(
            host, "setQueuePaused", {"queue": "changed", "paused": True, "audit": _AUDIT}
        )
        if skip_check:
            assert (status, body["json"]["code"]) == (500, "INTERNAL_SERVER_ERROR")
        else:
            assert status == 503
            assert "Unable to verify" in body["error"]
        assert factory.opened[0].closed
        assert len(factory.opened) == 1
        assert _queue_controls(database_url, "changed") == 0

        # The next request gets a new connection, and the mutation applies one time.
        status, body = _call(
            host, "setQueuePaused", {"queue": "changed", "paused": True, "audit": _AUDIT}
        )
        assert (status, body) == (200, {"json": {"paused": True}})
        assert len(factory.opened) == 2
        assert _queue_controls(database_url, "changed") == 1
    finally:
        factory.close()


@contextlib.contextmanager
def _second_database(database_url: str) -> Iterator[str]:
    """Copy the schema into one more scratch database, held and dropped as the fixture does."""
    parsed = urlsplit(database_url)
    name = parsed.path.removeprefix("/")
    second = f"{name[:50]}_{hashlib.sha256(name.encode()).hexdigest()[:8]}"
    with psycopg.connect(urlunsplit(parsed._replace(path="/postgres")), autocommit=True) as admin:
        admin.execute(conftest.SCRATCH_LEASE, (second,))
        conftest.copy_schema_template(admin, parsed, second)
        try:
            yield urlunsplit(parsed._replace(path=f"/{second}"))
        finally:
            conftest.drop_scratch_database(admin, second)


@pytest.mark.integration
def test_a_factory_host_reads_health_again_on_a_new_connection(database_url: str) -> None:
    """A health document from the previous connection must not answer for the new connection."""
    with _second_database(database_url) as second_url:
        with psycopg.connect(second_url, autocommit=True) as seed:
            seed.execute(
                """INSERT INTO workhorse.concurrency_policy(
                       queue_name, namespace, max_active, max_active_per_key)
                     VALUES ('second-database', 'reconnect-test', 7, 2)"""
            )
        first = _Factory(database_url)
        second = _Factory(second_url)

        def first_then_second() -> psycopg.Connection[Any]:
            return second() if first.opened else first()

        try:
            host = _host(first_then_second, _skip_compatibility_check=True)
            status, body = _call(host, "queues")
            assert status == 200
            assert body["json"]["queues"] == []

            _terminate(database_url, first.opened[0].info.backend_pid)
            assert _call(host, "queues")[0] == 500
            assert len(second.opened) == 0

            # The health cache lasts some seconds, so a stale document would leave the policy out.
            status, body = _call(host, "queues")
            assert status == 200
            assert len(second.opened) == 1
            [queue] = body["json"]["queues"]
            assert queue["queue"] == "second-database"
            assert queue["concurrencyPolicy"]["maxActive"] == 7
        finally:
            first.close()
            second.close()


@pytest.mark.integration
def test_a_factory_host_checks_compatibility_on_a_new_connection(database_url: str) -> None:
    factory = _Factory(database_url)
    try:
        lost = factory()
        _terminate(database_url, lost.info.backend_pid)
        pending = [lost]

        def lost_then_new() -> psycopg.Connection[Any]:
            return pending.pop() if pending else factory()

        host = _host(lost_then_new)
        status, body = _call(host, "taskCounts")
        assert status == 503
        assert "Unable to verify" in body["error"]
        assert lost.closed

        assert _call(host, "taskCounts")[0] == 200
        assert len(factory.opened) == 2
    finally:
        factory.close()


@pytest.mark.integration
def test_a_factory_connection_inside_a_transaction_fails_its_mutation(
    database_url: str,
) -> None:
    """A mutation must not answer 200 inside a transaction that the host then rolls back."""
    opened: list[psycopg.Connection[Any]] = []

    def inside_a_transaction() -> psycopg.Connection[Any]:
        connection = psycopg.connect(database_url, autocommit=True, connect_timeout=5)
        connection.execute("BEGIN")
        opened.append(connection)
        return connection

    try:
        host = _host(inside_a_transaction, _skip_compatibility_check=True)
        status, body = _call(
            host, "setQueuePaused", {"queue": "in-transaction", "paused": True, "audit": _AUDIT}
        )
        assert (status, body["json"]["code"]) == (500, "INTERNAL_SERVER_ERROR")
        assert len(opened) == 1
        assert opened[0].closed
        assert _queue_controls(database_url, "in-transaction") == 0
    finally:
        for connection in opened:
            connection.close()


@pytest.mark.integration
def test_a_factory_connection_inside_a_transaction_fails_the_compatibility_check(
    database_url: str,
) -> None:
    opened: list[psycopg.Connection[Any]] = []

    def inside_a_transaction() -> psycopg.Connection[Any]:
        connection = psycopg.connect(database_url, autocommit=True, connect_timeout=5)
        connection.execute("BEGIN")
        opened.append(connection)
        return connection

    try:
        host = _host(inside_a_transaction)
        status, body = _call(
            host, "setQueuePaused", {"queue": "in-transaction", "paused": True, "audit": _AUDIT}
        )
        assert status == 503
        assert "Unable to verify" in body["error"]
        assert [connection.closed for connection in opened] == [True]
        assert _queue_controls(database_url, "in-transaction") == 0
    finally:
        for connection in opened:
            connection.close()


@pytest.mark.integration
def test_a_factory_host_checks_compatibility_on_each_new_connection(database_url: str) -> None:
    """A passing check on one factory connection does not hold for the next connection."""
    factory = _Factory(database_url)
    try:
        host = _host(factory, _procedures={"meta": lambda _input, _actor: {"environment": "test"}})
        assert _call(host, "taskCounts")[0] == 200
        _terminate(database_url, factory.opened[0].info.backend_pid)
        assert _call(host, "taskCounts")[0] == 500
        assert factory.opened[0].closed

        # The next connection reaches a database where the check refuses.
        with psycopg.connect(database_url, autocommit=True) as admin:
            admin.execute("ALTER SCHEMA workhorse RENAME TO workhorse_moved")
        status, body = _call(host, "meta")
        assert status == 503
        assert body["error"].endswith("schema-not-installed")
        assert len(factory.opened) == 2

        # A refused check keeps a usable connection and checks it again on the next request.
        with psycopg.connect(database_url, autocommit=True) as admin:
            admin.execute("ALTER SCHEMA workhorse_moved RENAME TO workhorse")
        assert _call(host, "meta")[0] == 200
        assert len(factory.opened) == 2
    finally:
        factory.close()


def _tasks(database_url: str, task_id: object) -> int:
    with psycopg.connect(database_url, autocommit=True) as admin:
        row = admin.execute(
            "SELECT count(*) FROM workhorse.task WHERE id = %s::uuid", (task_id,)
        ).fetchone()
    assert row is not None
    return int(row[0])


_ENQUEUE_TEST = {"kind": "success", "audit": _AUDIT}


@pytest.mark.integration
def test_a_factory_procedure_that_leaves_a_transaction_fails_its_request(
    database_url: str,
) -> None:
    """A procedure that starts a transaction must not answer 200 for a change that rolls back."""
    factory = _Factory(database_url)
    task_ids: list[str] = []

    def enqueue_test(_input: object, _actor: str) -> object:
        connection = factory.opened[-1]
        connection.execute("BEGIN")
        task_ids.append(Queue(connection).enqueue("review.post-procedure", {}))
        return {"taskId": task_ids[-1]}

    try:
        host = _host(factory, _procedures={"enqueueTest": enqueue_test})
        status, body = _call(host, "enqueueTest", _ENQUEUE_TEST)
        assert (status, body["json"]["code"]) == (500, "INTERNAL_SERVER_ERROR")
        assert len(task_ids) == 1
        assert factory.opened[0].closed
        assert _tasks(database_url, task_ids[0]) == 0

        # The host did not send the procedure again, and the next request gets a new connection.
        assert len(task_ids) == 1
        assert _call(host, "taskCounts")[0] == 200
        assert len(factory.opened) == 2
    finally:
        factory.close()


@pytest.mark.integration
def test_a_factory_procedure_error_stays_when_it_leaves_a_transaction(
    database_url: str, caplog: pytest.LogCaptureFixture
) -> None:
    factory = _Factory(database_url)

    def enqueue_test(_input: object, _actor: str) -> object:
        factory.opened[-1].execute("BEGIN")
        raise RuntimeError("procedure marker")

    try:
        host = _host(factory, _procedures={"enqueueTest": enqueue_test})
        with caplog.at_level("ERROR", logger="workhorse.dashboard"):
            status, body = _call(host, "enqueueTest", _ENQUEUE_TEST)
        assert (status, body["json"]["code"]) == (500, "INTERNAL_SERVER_ERROR")
        assert factory.opened[0].closed
        assert any("procedure marker" in (record.exc_text or "") for record in caplog.records)
    finally:
        factory.close()


@pytest.mark.integration
def test_a_pool_procedure_that_leaves_a_transaction_fails_its_request(database_url: str) -> None:
    """The pool commits a transaction that is open on a normal return, so the host must stop it."""
    with ConnectionPool(
        database_url, min_size=1, max_size=1, timeout=2, kwargs={"autocommit": True}, open=True
    ) as pool:
        task_ids: list[str] = []
        pids: list[int] = []
        host: DashboardHost

        def enqueue_test(_input: object, _actor: str) -> object:
            connection = host._executor.connection
            pids.append(connection.info.backend_pid)
            connection.execute("BEGIN")
            task_ids.append(Queue(connection).enqueue("review.post-procedure", {}))
            return {"taskId": task_ids[-1]}

        host = _host(pool, _procedures={"enqueueTest": enqueue_test})
        status, body = _call(host, "enqueueTest", _ENQUEUE_TEST)
        assert (status, body["json"]["code"]) == (500, "INTERNAL_SERVER_ERROR")
        assert len(task_ids) == 1
        assert _tasks(database_url, task_ids[0]) == 0

        # The pool gets the connection back and replaces it.
        pool.wait(timeout=5)
        assert pool.get_stats()["pool_available"] == 1
        with pool.connection() as connection:
            assert connection.info.backend_pid != pids[0]
        assert _call(host, "taskCounts")[0] == 200


@pytest.mark.integration
def test_a_pool_host_returns_each_connection(database_url: str) -> None:
    with ConnectionPool(
        database_url, min_size=1, max_size=1, timeout=2, kwargs={"autocommit": True}, open=True
    ) as pool:
        host = _host(pool)

        def assert_returned() -> None:
            pool.wait(timeout=5)
            assert pool.get_stats()["pool_available"] == 1

        assert _call(host, "taskCounts")[0] == 200
        assert_returned()

        # A procedure error returns the connection.
        status, body = _call(host, "taskDetail", {"id": "00000000-0000-4000-8000-000000000000"})
        assert (status, body["json"]["code"]) == (404, "NOT_FOUND")
        assert_returned()

        # A lost connection goes back to the pool, which replaces it.
        with pool.connection() as connection:
            pid = connection.info.backend_pid
        _terminate(database_url, pid)
        status, body = _call(host, "taskCounts")
        assert (status, body["json"]["code"]) == (500, "INTERNAL_SERVER_ERROR")
        assert_returned()

        assert _call(host, "taskCounts")[0] == 200
        assert_returned()


@pytest.mark.integration
def test_a_pool_host_refuses_a_connection_without_autocommit(database_url: str) -> None:
    with ConnectionPool(database_url, min_size=1, max_size=1, timeout=2, open=True) as pool:
        host = _host(pool)
        status, body = _call(host, "taskCounts")
        assert status == 503
        assert "Unable to verify" in body["error"]
        pool.wait(timeout=5)
        assert pool.get_stats()["pool_available"] == 1


_BACKEND_PID = DriverStatement(
    psycopg="SELECT pg_backend_pid() AS pid", asyncpg="SELECT pg_backend_pid() AS pid"
)


@pytest.mark.integration
def test_a_pool_host_runs_procedures_on_separate_connections(database_url: str) -> None:
    with ConnectionPool(
        database_url, min_size=2, max_size=2, timeout=2, kwargs={"autocommit": True}, open=True
    ) as pool:
        barrier = Barrier(2, timeout=5)
        host: DashboardHost

        def backend_pids(_input: object, _actor: str) -> object:
            # Each statement goes through the executor that lends the connection of this procedure.
            executor = host._executor
            before = executor.rows(_BACKEND_PID)[0]["pid"]
            # Both procedures hold their connections here, so the second statements overlap.
            barrier.wait()
            after = executor.rows(_BACKEND_PID)[0]["pid"]
            barrier.wait()
            return {"pids": [before, after]}

        host = _host(pool, _procedures={"meta": backend_pids}, _skip_compatibility_check=True)
        results: list[tuple[int, Any]] = []
        threads = [Thread(target=lambda: results.append(_call(host, "meta"))) for _ in range(2)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=10)
        assert [status for status, _body in results] == [200, 200]
        pids = [body["json"]["pids"] for _status, body in results]
        # Each procedure keeps one connection, and the two procedures use different connections.
        assert all(before == after for before, after in pids)
        assert pids[0][0] != pids[1][0]


class _FakeConnection:
    def __init__(self, *, autocommit: bool) -> None:
        self.autocommit = autocommit
        self.closed = False

    def close(self) -> None:
        self.closed = True


def test_a_factory_host_opens_no_connection_before_a_request() -> None:
    def factory() -> object:
        raise AssertionError("the host must not connect before a request")

    _host(factory, _skip_compatibility_check=True)


def test_a_factory_connection_without_autocommit_answers_500_and_closes() -> None:
    opened: list[_FakeConnection] = []

    def factory() -> _FakeConnection:
        opened.append(_FakeConnection(autocommit=False))
        return opened[-1]

    host = _host(
        cast(Callable[[], object], factory),
        _procedures={"meta": lambda _input, _actor: {"environment": "test"}},
        _skip_compatibility_check=True,
    )
    status, body = _call(host, "meta")
    assert (status, body["json"]["code"]) == (500, "INTERNAL_SERVER_ERROR")
    assert [connection.closed for connection in opened] == [True]
    # The next request asks the factory again.
    _call(host, "meta")
    assert len(opened) == 2


@pytest.mark.integration
def test_a_request_waits_a_bounded_time_while_the_factory_blocks(database_url: str) -> None:
    """A factory with no connect time limit must not hold the other requests of the host."""
    factory = _Factory(database_url)
    entered = Event()
    release = Event()
    calls: list[int] = []

    def blocking_factory() -> psycopg.Connection[Any]:
        calls.append(1)
        entered.set()
        # The timeout only bounds the test if the host does not bound its wait.
        release.wait(timeout=10)
        return factory()

    try:
        # The host waits for the factory connection at most statement_timeout_ms.
        host = _host(blocking_factory, statement_timeout_ms=250)
        blocked, blocked_result = _in_thread(lambda: _call(host, "taskCounts"))
        assert entered.wait(timeout=5)

        started = time.monotonic()
        waiting, waiting_result = _in_thread(lambda: _call(host, "taskCounts"))
        waiting.join(timeout=3)
        assert not waiting.is_alive(), "a request waited for the factory without a bound"
        assert time.monotonic() - started < 3
        status, body = cast(tuple[int, Any], waiting_result[0])
        assert status == 503
        assert "Unable to verify" in body["error"]

        # The page and its assets need no connection, so they do not wait for the factory.
        status, page = _get(host, "/workhorse/tasks")
        assert status == 200
        asset = re.search(rb"\./assets/[^\"]+\.js", page)
        assert asset is not None
        assert _get(host, "/workhorse" + asset.group().decode()[1:])[0] == 200
        assert calls == [1]

        release.set()
        blocked.join(timeout=10)
        assert not blocked.is_alive()
        assert cast(tuple[int, Any], blocked_result[0])[0] == 200
        assert _call(host, "taskCounts")[0] == 200
        # Only the blocked request called the factory.
        assert calls == [1]
        assert len(factory.opened) == 1
    finally:
        release.set()
        factory.close()


def test_a_procedure_waits_a_bounded_time_for_the_factory_connection() -> None:
    entered = Event()
    release = Event()
    opened: list[_FakeConnection] = []

    def blocking_factory() -> _FakeConnection:
        entered.set()
        release.wait(timeout=10)
        opened.append(_FakeConnection(autocommit=True))
        return opened[-1]

    host = _host(
        cast(Callable[[], object], blocking_factory),
        _procedures={"meta": lambda _input, _actor: {"environment": "test"}},
        _skip_compatibility_check=True,
        statement_timeout_ms=100,
    )
    try:
        blocked, blocked_result = _in_thread(lambda: _call(host, "meta"))
        assert entered.wait(timeout=5)

        waiting, waiting_result = _in_thread(lambda: _call(host, "meta"))
        waiting.join(timeout=3)
        assert not waiting.is_alive(), "a procedure waited for the factory without a bound"
        status, body = cast(tuple[int, Any], waiting_result[0])
        assert (status, body["json"]["code"]) == (500, "INTERNAL_SERVER_ERROR")

        release.set()
        blocked.join(timeout=10)
        assert not blocked.is_alive()
        assert cast(tuple[int, Any], blocked_result[0])[0] == 200
        assert _call(host, "meta")[0] == 200
        assert len(opened) == 1
    finally:
        release.set()


def test_a_factory_host_serves_the_page_and_assets_with_no_connection() -> None:
    def factory() -> object:
        raise AssertionError("the page and its assets need no connection")

    host = _host(factory)
    assert _get(host, "/workhorse")[0] == 302
    status, page = _get(host, "/workhorse/tasks")
    assert status == 200
    asset = re.search(rb"\./assets/[^\"]+\.js", page)
    assert asset is not None
    assert _get(host, "/workhorse" + asset.group().decode()[1:])[0] == 200


@pytest.mark.integration
def test_a_callback_can_borrow_from_the_pool_of_its_own_request(database_url: str) -> None:
    with ConnectionPool(
        database_url, min_size=1, max_size=1, timeout=0.5, kwargs={"autocommit": True}, open=True
    ) as pool:

        def enqueue_test(_value: object, _actor: str) -> object:
            with pool.connection() as connection:
                return {"taskId": Queue(connection).enqueue("dashboard.callback-pool", {})}

        host = _host(pool, enqueue_test=enqueue_test)
        assert _call(host, "taskCounts")[0] == 200
        status, response = _call(host, "enqueueTest", _ENQUEUE_TEST)
        assert status == 200, response


@pytest.mark.integration
def test_a_schedule_callback_can_borrow_from_the_pool_of_its_own_request(database_url: str) -> None:
    with ConnectionPool(
        database_url, min_size=1, max_size=1, timeout=0.5, kwargs={"autocommit": True}, open=True
    ) as pool:

        def pause(value: Any, _actor: str) -> object:
            with pool.connection() as connection:
                connection.execute("SELECT 1")
            return {"paused": value["paused"]}

        host = _host(pool, set_schedule_paused=pause)
        value = {
            "kind": "user",
            "namespace": "default",
            "name": "check",
            "paused": True,
            "audit": _AUDIT,
        }
        assert _call(host, "setSchedulePaused", value) == (200, {"json": {"paused": True}})


@pytest.mark.integration
def test_factory_callbacks_still_run_one_at_a_time(database_url: str) -> None:
    first_entered, second_entered, release = Event(), Event(), Event()

    def enqueue(_value: object, _actor: str) -> object:
        if not first_entered.is_set():
            first_entered.set()
            release.wait(3)
        else:
            second_entered.set()
        return {"taskId": "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11"}

    factory = _Factory(database_url)
    host = _host(factory, enqueue_test=enqueue)
    try:
        first, first_results = _in_thread(lambda: _call(host, "enqueueTest", _ENQUEUE_TEST))
        assert first_entered.wait(3)
        second, second_results = _in_thread(lambda: _call(host, "enqueueTest", _ENQUEUE_TEST))
        overlapped = second_entered.wait(0.5)
    finally:
        release.set()
        first.join(4)
        second.join(4)
        factory.close()
    assert first_results[0][0] == second_results[0][0] == 200
    assert not overlapped
