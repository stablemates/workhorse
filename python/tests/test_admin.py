from __future__ import annotations
# ruff: noqa


from collections.abc import Callable
from dataclasses import dataclass
from uuid import uuid4

import asyncpg
import psycopg
import pytest

from workhorse import (
    Admin,
    AdminAudit,
    AsyncAdmin,
    BulkRedriveOptions,
    DeadLetterFilter,
    DeadLetterQuery,
    EnqueueOptions,
    HandlerContext,
    Queue,
    TaskListQuery,
    TaskPayloadProjection,
    Worker,
    checkpoint_input_fingerprint,
)

worker_pool: Any

pytestmark = pytest.mark.integration


@dataclass(frozen=True)
class AdminFixture:
    listed_task_id: str
    purge_task_id: str
    failed_task_ids: tuple[str, str]
    durable_task_id: str
    human_task_id: str
    worker_id: str


def _raise_failure(_payload: object, _context: HandlerContext) -> object:
    raise RuntimeError("operator fixture failure")


def _durable_wait(_payload: object, context: HandlerContext) -> object:
    context.checkpoint("prepared", lambda: {"ready": True}, input={"step": 1})
    context.set_progress({"step": "waiting"})
    context.sleep("backoff", 60_000)
    raise AssertionError("sleep should suspend the handler")


def _human_wait(_payload: object, context: HandlerContext) -> object:
    context.wait_for_human("approval", {"question": "Ship it?"})
    raise AssertionError("human wait should suspend the handler")


def _prepare_admin_fixture(database_url: str) -> AdminFixture:
    with psycopg.connect(database_url, autocommit=True) as connection:
        queue = Queue(connection)
        listed_task_id = queue.enqueue("admin.listed", {"secret": "hidden", "safe": True})
        purge_task_id = queue.enqueue("admin.purge", {}, EnqueueOptions(queue="admin-purge"))
        failed_task_ids = (
            queue.enqueue(
                "admin.failure",
                {"number": 1},
                EnqueueOptions(queue="admin-failure", max_attempts=1),
            ),
            queue.enqueue(
                "admin.failure",
                {"number": 2},
                EnqueueOptions(queue="admin-failure", max_attempts=1),
            ),
        )
        durable_task_id = queue.enqueue("admin.durable", {}, EnqueueOptions(queue="admin-durable"))
        human_task_id = queue.enqueue("admin.human", {}, EnqueueOptions(queue="admin-human"))

    worker_id = "python-admin-worker"
    with psycopg.connect(database_url, autocommit=True) as connection:
        assert (
            Worker(worker_pool, queue="admin-failure", worker_name=worker_id)
            .handle("admin.failure", _raise_failure)
            .run_once()
            is True
        )
        connection.execute(
            """SELECT workhorse.register_worker_v1(
                 %s::text, %s::uuid, %s::text, %s::integer, %s::text[], %s::text[], %s::integer,
                 %s::integer, %s::integer, %s::integer, %s::integer, %s::integer,
                 %s::integer, %s::integer, %s::boolean,
                 NULL::integer, NULL::text, NULL::text)""",
            (
                worker_id,
                uuid4(),
                "admin-test-host",
                42,
                ["admin-failure"],
                [],
                1,
                30_000,
                10_000,
                250,
                1_000,
                60_000,
                5_000,
                0,
                False,
            ),
        )
        assert (
            Worker(worker_pool, queue="admin-durable", worker_name="python-admin-durable")
            .handle("admin.durable", _durable_wait)
            .run_once()
            is True
        )
        assert (
            Worker(worker_pool, queue="admin-human", worker_name="python-admin-human")
            .handle("admin.human", _human_wait)
            .run_once()
            is True
        )

    return AdminFixture(
        listed_task_id,
        purge_task_id,
        failed_task_ids,
        durable_task_id,
        human_task_id,
        worker_id,
    )


def _assert_read_results(
    fixture: AdminFixture,
    *,
    get_task: Callable[[str], object],
    list_tasks: Callable[[], object],
) -> None:
    assert get_task(fixture.listed_task_id) is not None
    assert list_tasks() is not None


def test_admin_exposes_each_operator_operation_over_psycopg(database_url: str, worker_pool) -> None:
    fixture = _prepare_admin_fixture(database_url)
    audit = AdminAudit("python-test", "exercise operator operation", "sync-admin-request")

    with psycopg.connect(database_url, autocommit=True) as connection:
        admin = Admin(connection)
        snapshot = admin.get_task(fixture.listed_task_id)
        assert snapshot is not None and snapshot.state == "ready"
        listed = admin.list_tasks(
            TaskListQuery(payload=TaskPayloadProjection(include=True, redact_keys=("secret",)))
        )
        assert fixture.listed_task_id in {task.id for task in listed.items}
        assert next(task for task in listed.items if task.id == fixture.listed_task_id).payload == {
            "safe": True
        }
        assert admin.get_task_timeline(fixture.listed_task_id).items

        dead_letters = admin.list_dead_letters(DeadLetterQuery(queue="admin-failure"))
        assert {letter.task_id for letter in dead_letters.items} == set(fixture.failed_task_ids)
        single = admin.redrive(fixture.failed_task_ids[0], audit)
        assert single.status == "redriven" and single.target_task_id is not None
        bulk = admin.redrive_many(
            DeadLetterFilter(queue="admin-failure"),
            AdminAudit("python-test", "preview remaining failures", "sync-admin-bulk"),
            BulkRedriveOptions(dry_run=True),
        )
        assert fixture.failed_task_ids[1] in {result.source_task_id for result in bulk.results}
        assert {result.status for result in bulk.results} == {"eligible"}

        checkpoint = admin.get_checkpoint(fixture.durable_task_id, "prepared")
        assert checkpoint is not None
        assert checkpoint.input_fingerprint == checkpoint_input_fingerprint({"step": 1})
        assert len(admin.list_checkpoints(fixture.durable_task_id)) == 1
        assert admin.get_progress(fixture.durable_task_id) is not None
        assert admin.get_wait(fixture.durable_task_id, "backoff") is not None
        assert len(admin.list_waits(fixture.durable_task_id)) == 1
        human_waits = admin.list_human_waits()
        assert fixture.human_task_id in {wait.task_id for wait in human_waits.items}
        assert admin.list_signal_waits().items == ()

        workers = admin.list_workers()
        assert fixture.worker_id in {worker.worker_id for worker in workers}
        paused = admin.set_worker_paused(fixture.worker_id, True, audit)
        assert paused is not None and paused.paused is True
        assert admin.set_worker_paused("missing-worker", True, audit) is None

        admin.pause_queue("admin-listed", audit)
        assert connection.execute(
            "SELECT paused FROM workhorse.queue_control WHERE queue_name = 'admin-listed'"
        ).fetchone() == (True,)
        admin.resume_queue("admin-listed", audit)
        assert connection.execute(
            "SELECT paused FROM workhorse.queue_control WHERE queue_name = 'admin-listed'"
        ).fetchone() == (False,)
        assert admin.purge_queue("admin-purge", audit) == 1
        assert admin.purge_queue("admin-purge", audit) == 1
        assert admin.get_task(fixture.purge_task_id) is None


async def _assert_async_admin_operations(
    admin: AsyncAdmin, fixture: AdminFixture, driver: str
) -> None:
    audit = AdminAudit(
        "python-test", "exercise async operator operation", f"{driver}-admin-request"
    )
    snapshot = await admin.get_task(fixture.listed_task_id)
    assert snapshot is not None and snapshot.state == "ready"
    listed = await admin.list_tasks(TaskListQuery(states=("ready",)))
    assert fixture.listed_task_id in {task.id for task in listed.items}
    assert (await admin.get_task_timeline(fixture.listed_task_id)).items

    dead_letters = await admin.list_dead_letters(DeadLetterQuery(queue="admin-failure"))
    assert {letter.task_id for letter in dead_letters.items} == set(fixture.failed_task_ids)
    single = await admin.redrive(fixture.failed_task_ids[0], audit)
    assert single.status == "redriven"
    bulk = await admin.redrive_many(
        DeadLetterFilter(queue="admin-failure"),
        AdminAudit("python-test", "preview remaining failures", f"{driver}-admin-bulk"),
        BulkRedriveOptions(dry_run=True),
    )
    assert bulk.results[0].status == "eligible"

    checkpoint = await admin.get_checkpoint(fixture.durable_task_id, "prepared")
    assert checkpoint is not None
    assert checkpoint.input_fingerprint == checkpoint_input_fingerprint({"step": 1})
    assert len(await admin.list_checkpoints(fixture.durable_task_id)) == 1
    assert await admin.get_progress(fixture.durable_task_id) is not None
    assert await admin.get_wait(fixture.durable_task_id, "backoff") is not None
    assert len(await admin.list_waits(fixture.durable_task_id)) == 1
    assert fixture.human_task_id in {
        wait.task_id for wait in (await admin.list_human_waits()).items
    }
    assert (await admin.list_signal_waits()).items == ()

    assert fixture.worker_id in {worker.worker_id for worker in await admin.list_workers()}
    paused = await admin.set_worker_paused(fixture.worker_id, True, audit)
    assert paused is not None and paused.paused is True
    await admin.pause_queue("admin-listed", audit)
    await admin.resume_queue("admin-listed", audit)
    assert await admin.purge_queue("admin-purge", audit) == 1
    assert await admin.purge_queue("admin-purge", audit) == 1
    assert await admin.get_task(fixture.purge_task_id) is None


@pytest.mark.asyncio
async def test_async_admin_exposes_each_operator_operation_over_asyncpg(
    database_url: str,
    worker_pool,
    async_psycopg_pool,
    asyncpg_pool,
) -> None:
    fixture = _prepare_admin_fixture(database_url)
    connection = await asyncpg.connect(database_url)
    try:
        await _assert_async_admin_operations(
            AsyncAdmin.from_asyncpg(connection), fixture, "asyncpg"
        )
    finally:
        await connection.close()


@pytest.mark.asyncio
async def test_async_admin_exposes_each_operator_operation_over_psycopg(
    database_url: str,
    worker_pool,
    async_psycopg_pool,
    asyncpg_pool,
) -> None:
    fixture = _prepare_admin_fixture(database_url)
    connection = await psycopg.AsyncConnection.connect(database_url, autocommit=True)
    async with connection:
        await _assert_async_admin_operations(
            AsyncAdmin.from_psycopg(connection), fixture, "async-psycopg"
        )


@pytest.mark.asyncio
async def test_async_admin_reads_every_cursor_page_over_asyncpg(
    database_url: str,
    worker_pool,
    async_psycopg_pool,
    asyncpg_pool,
) -> None:
    # A cursor holds the PostgreSQL text of its timestamp. asyncpg accepts only a datetime for a
    # timestamptz parameter, so each page after the first must send the cursor as a datetime.
    first = _prepare_admin_fixture(database_url)
    _prepare_admin_fixture(database_url)
    connection = await asyncpg.connect(database_url)
    try:
        admin = AsyncAdmin.from_asyncpg(connection)

        tasks = await admin.list_tasks(TaskListQuery(limit=1))
        assert tasks.next_cursor is not None
        following = await admin.list_tasks(TaskListQuery(limit=1, cursor=tasks.next_cursor))
        assert following.items and following.items[0].id != tasks.items[0].id

        timeline = await admin.get_task_timeline(first.failed_task_ids[0], limit=1)
        assert timeline.next_cursor is not None
        later = await admin.get_task_timeline(
            first.failed_task_ids[0], limit=1, cursor=timeline.next_cursor
        )
        assert later.items

        letters = await admin.list_dead_letters(DeadLetterQuery(queue="admin-failure", limit=1))
        assert letters.next_cursor is not None
        more = await admin.list_dead_letters(
            DeadLetterQuery(queue="admin-failure", limit=1, cursor=letters.next_cursor)
        )
        assert more.items and more.items[0].task_id != letters.items[0].task_id

        audit = AdminAudit("python-test", "preview a second page", "asyncpg-cursor-page")
        preview = await admin.redrive_many(
            DeadLetterFilter(queue="admin-failure"),
            audit,
            BulkRedriveOptions(dry_run=True, limit=1),
        )
        assert preview.next_cursor is not None
        next_preview = await admin.redrive_many(
            DeadLetterFilter(queue="admin-failure"),
            audit,
            BulkRedriveOptions(dry_run=True, limit=1, cursor=preview.next_cursor),
        )
        assert next_preview.results

        waits = await admin.list_human_waits(limit=1)
        assert waits.next_cursor is not None
        next_waits = await admin.list_human_waits(limit=1, cursor=waits.next_cursor)
        assert next_waits.items
        assert (await admin.list_signal_waits(limit=1, cursor=waits.next_cursor)).items == ()
    finally:
        await connection.close()


def test_a_cursor_timestamp_parses_to_an_aware_datetime() -> None:
    from datetime import UTC, datetime, timedelta, timezone

    from workhorse.admin import _cursor_time

    assert _cursor_time("2026-12-03 10:11:12.123456+00") == datetime(
        2026, 12, 3, 10, 11, 12, 123_456, tzinfo=UTC
    )
    assert _cursor_time("2026-12-03 10:11:12.5+05:30").utcoffset() == timedelta(hours=5, minutes=30)
    assert _cursor_time("2026-12-03T10:11:12Z").tzinfo is not None
    assert timezone.utc == UTC
    with pytest.raises(ValueError):
        _cursor_time("2026-12-03 10:11:12")
    with pytest.raises(ValueError):
        _cursor_time("not a time")
