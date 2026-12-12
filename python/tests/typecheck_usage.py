from __future__ import annotations

from collections.abc import Sequence
from typing import Any

import asyncpg  # type: ignore[import-untyped]
import psycopg
from psycopg_pool import AsyncConnectionPool, ConnectionPool

from workhorse import (
    Admin,
    AdminAudit,
    AsyncAdmin,
    AsyncBatchHandlerItem,
    AsyncHandlerContext,
    AsyncQueue,
    AsyncWorker,
    BatchHandlerItem,
    BatchHandlerOutcome,
    BudgetDefinition,
    CheckpointPermit,
    ChildTaskRequest,
    ConcurrencyPolicyDefinition,
    DeadLetterQuery,
    Dependencies,
    DependencyTerminalPolicy,
    EnqueueNonReplaceableReason,
    EnqueueOptions,
    EnqueueRequest,
    EnqueueResult,
    HandlerContext,
    Idempotency,
    Json,
    Queue,
    RateLimit,
    RateLimitPolicyDefinition,
    TaskGroup,
    TaskGroupLink,
    Worker,
    assert_schema_compatible,
    assert_schema_compatible_asyncpg,
    assert_schema_compatible_psycopg,
    run_worker_process,
)
from workhorse.types import NonReplaceableReason, TerminalPolicy


def sync_startup_check(connection: psycopg.Connection[Any]) -> None:
    assert_schema_compatible(connection)


def sync_enqueue(connection: psycopg.Connection[Any]) -> str:
    return Queue(connection).enqueue(
        "email.send",
        {"message": "hello"},
        EnqueueOptions(idempotency=Idempotency("message")),
    )


def sync_policies(connection: psycopg.Connection[Any]) -> None:
    queue = Queue(connection)
    queue.sync_concurrency_policies(
        "application",
        [ConcurrencyPolicyDefinition("mail", max_active=8, max_active_per_key=2)],
    )
    queue.list_concurrency_policies(["mail"])
    queue.sync_rate_limit_policies(
        "application",
        [RateLimitPolicyDefinition("mail", RateLimit(limit=10, interval_ms=1_000, burst=20))],
        prune=False,
    )
    queue.list_rate_limit_policies()
    queue.sync_budgets(
        "application",
        [BudgetDefinition("vendor-api", max_active=3, rate=RateLimit(10, 1_000, 20))],
    )
    queue.list_budgets(["vendor-api"])


def sync_task_groups(connection: psycopg.Connection[Any]) -> TaskGroup | None:
    queue = Queue(connection)
    report = EnqueueRequest("import.report", {"importId": 7})
    with queue.task_group(on_finish=report) as builder:
        builder.add([EnqueueRequest("import.row", {"row": 1})])
    group = builder.result.group
    page = queue.list_task_group_members(group.id, limit=100)
    assert page.next_after is None or page.next_after > 0
    admin = Admin(connection)
    admin.repair_task_group_drift(AdminAudit("operator", "recount", "incident-43"))
    return admin.cancel_task_group(group.id, AdminAudit("operator", "stop", "incident-44"))


async def async_task_groups(queue: AsyncQueue) -> TaskGroup:
    async with queue.task_group(on_failure=EnqueueRequest("import.failed", None)) as builder:
        builder.add([EnqueueRequest("import.row", {"row": 1})])
    open_group = await queue.create_task_group()
    await queue.add_to_task_group(open_group.id, [EnqueueRequest("import.row", {"row": 2})])
    return await queue.seal_task_group(builder.result.group.id)


def task_group_handler(payload: Json, context: HandlerContext) -> Json:
    link: TaskGroupLink | None = context.task_group.get()
    if link is not None and link.role == "member":
        context.task_group.add([EnqueueRequest("import.row", payload)])
    return None if link is None else link.group.counts.total


async def async_task_group_handler(payload: Json, context: AsyncHandlerContext) -> Json:
    link = await context.task_group.get()
    if link is not None and link.role == "member":
        added: list[EnqueueResult] = await context.task_group.add(
            [EnqueueRequest("import.row", payload)]
        )
        return len(added)
    return None


def batch_task_group_handler(items: Sequence[BatchHandlerItem]) -> list[BatchHandlerOutcome]:
    outcomes: list[BatchHandlerOutcome] = []
    for item in items:
        link: TaskGroupLink | None = item.context.task_group.get()
        if link is not None and link.role == "member":
            item.context.task_group.add([EnqueueRequest("import.row", item.payload)])
        outcomes.append({"status": "succeeded", "result": None})
    return outcomes


async def async_batch_task_group_handler(
    items: Sequence[AsyncBatchHandlerItem],
) -> list[BatchHandlerOutcome]:
    outcomes: list[BatchHandlerOutcome] = []
    for item in items:
        link = await item.context.task_group.get()
        added: list[EnqueueResult] = []
        if link is not None and link.role == "member":
            added = await item.context.task_group.add([EnqueueRequest("import.row", item.payload)])
        outcomes.append({"status": "succeeded", "result": len(added)})
    return outcomes


def sync_admin(connection: psycopg.Connection[Any]) -> str | None:
    admin = Admin(connection)
    failures = admin.list_dead_letters(DeadLetterQuery(queue="billing"))
    if not failures.items:
        return None
    result = admin.redrive(
        failures.items[0].task_id,
        AdminAudit("operator", "provider recovered", "incident-42"),
    )
    return result.target_task_id


def sync_worker(pool: ConnectionPool[Any]) -> bool:
    def handle(payload: Json, context: HandlerContext) -> Json:
        context.cancellation.raise_if_cancelled()
        progress = context.set_progress({"phase": "working"})
        assert context.get_progress() == progress
        prepared = context.checkpoint("prepare", lambda: {"payload": payload})
        charged = context.checkpoint("charge", lambda: 1, input={"amountCents": 1000})
        context.checkpoint("notify", lambda: None, None, permit=CheckpointPermit("provider"))
        assert charged == 1
        signal = context.wait_for_signal("approval", timeout_ms=60_000)
        decision = context.wait_for_human("review", {"signal": signal})
        child = context.run_child("audit", "audit.write", {"decision": decision})
        children = context.run_children_all(
            (ChildTaskRequest("notify", "notify.send", {"child": child}),)
        )
        return {
            "taskId": context.task.id,
            "prepared": prepared,
            "decision": decision,
            "children": children,
        }

    return (
        Worker(
            pool,
            heartbeat_ms=1_000,
            on_notification_error=print,
        )
        .handle("email.send", handle)
        .run_once()
    )


def sync_worker_process(pool: ConnectionPool[Any]) -> None:
    run_worker_process(Worker(pool), shutdown_timeout_ms=20_000)


def sync_batch_worker(pool: ConnectionPool[Any]) -> bool:
    def handle(items: Sequence[BatchHandlerItem]) -> list[BatchHandlerOutcome]:
        return [
            {"status": "succeeded", "result": {"taskId": item.context.task.id}} for item in items
        ]

    return (
        Worker(pool, concurrency=2)
        .handle_batch("email.batch", handle, max_size=2, linger_ms=50)
        .run_once()
    )


async def async_psycopg_enqueue(connection: psycopg.AsyncConnection[Any]) -> str:
    queue = AsyncQueue.from_psycopg(connection)
    task_id = await queue.enqueue("email.send", {"message": "hello"})
    await queue.send_signal(
        task_id,
        "approval",
        {"approved": True},
        idempotency_key="approval",
        requested_by="service",
    )
    return task_id


async def async_startup_checks(
    psycopg_connection: psycopg.AsyncConnection[Any],
    asyncpg_connection: asyncpg.Connection,
) -> None:
    await assert_schema_compatible_psycopg(psycopg_connection)
    await assert_schema_compatible_asyncpg(asyncpg_connection)


async def asyncpg_enqueue(connection: asyncpg.Connection) -> str:
    queue = AsyncQueue.from_asyncpg(connection)
    task_id = await queue.enqueue("email.send", {"message": "hello"})
    await queue.complete_human_wait(
        task_id,
        "review",
        {"approved": True},
        idempotency_key="review",
        requested_by="reviewer",
    )
    await queue.cancel(task_id, requested_by="service", reason="request ended")
    return task_id


async def asyncpg_admin(connection: asyncpg.Connection) -> int:
    admin = AsyncAdmin.from_asyncpg(connection)
    return len((await admin.list_tasks()).items)


async def asyncpg_policies(connection: asyncpg.Connection) -> None:
    queue = AsyncQueue.from_asyncpg(connection)
    await queue.sync_concurrency_policies(
        "application", [ConcurrencyPolicyDefinition("mail", max_active=8)]
    )
    await queue.list_concurrency_policies()
    await queue.sync_rate_limit_policies(
        "application",
        [RateLimitPolicyDefinition("mail", RateLimit(limit=10, interval_ms=1_000, burst=20))],
    )
    await queue.list_rate_limit_policies(["mail"])
    await queue.sync_budgets("application", [BudgetDefinition("vendor-api", max_active=3)])
    await queue.list_budgets()


async def async_psycopg_worker(pool: AsyncConnectionPool[Any]) -> bool:
    async def handle(payload: Json, context: AsyncHandlerContext) -> Json:
        progress = await context.set_progress({"phase": "working"})
        assert await context.get_progress() == progress
        prepared = await context.checkpoint("prepare", lambda: async_value(payload))
        await context.checkpoint("charge", lambda: async_value(1), input={"amountCents": 1000})
        await context.checkpoint(
            "notify", lambda: async_value(None), permit=CheckpointPermit("provider", 2)
        )
        await context.sleep("delay", 1)
        return {"prepared": prepared}

    return await AsyncWorker.from_psycopg(pool).handle("email.send", handle).run_once()


async def asyncpg_batch_worker(pool: asyncpg.Pool) -> bool:
    async def handle(items: Sequence[AsyncBatchHandlerItem]) -> list[BatchHandlerOutcome]:
        return [
            {"status": "succeeded", "result": {"taskId": item.context.task.id}} for item in items
        ]

    return await (
        AsyncWorker.from_asyncpg(pool, concurrency=2)
        .handle_batch("email.batch", handle, max_size=2, linger_ms=50)
        .run_once()
    )


async def async_value(value: Json) -> Json:
    return value


def unsupported_connections_are_rejected() -> None:
    Queue(object())  # type: ignore[arg-type]
    Admin(object())  # type: ignore[arg-type]
    AsyncQueue.from_psycopg(object())  # type: ignore[arg-type]
    AsyncQueue.from_asyncpg(object())  # type: ignore[arg-type]
    AsyncAdmin.from_psycopg(object())  # type: ignore[arg-type]
    AsyncAdmin.from_asyncpg(object())  # type: ignore[arg-type]
    AsyncWorker.from_psycopg(object())  # type: ignore[arg-type]
    AsyncWorker.from_asyncpg(object())  # type: ignore[arg-type]


def unknown_worker_keywords_are_rejected(
    pool: ConnectionPool, async_pool: AsyncConnectionPool, asyncpg_pool: asyncpg.Pool
) -> None:
    # strict mypy fails an unused ignore, so each line proves that the checker refuses the keyword.
    Worker(pool, capacty=3)  # type: ignore[arg-type]
    Worker(pool, shared_heartbeats=True)  # type: ignore[arg-type]
    AsyncWorker.from_psycopg(async_pool, capacty=3)  # type: ignore[arg-type]
    AsyncWorker.from_psycopg(async_pool, shared_heartbeats=True)  # type: ignore[arg-type]
    AsyncWorker.from_asyncpg(asyncpg_pool, capacty=3)  # type: ignore[arg-type]
    AsyncWorker.from_asyncpg(asyncpg_pool, shared_heartbeats=True)  # type: ignore[arg-type]


def renamed_types_keep_their_deprecated_aliases() -> None:
    policy: DependencyTerminalPolicy = "release"
    deprecated_policy: TerminalPolicy = policy
    reason: EnqueueNonReplaceableReason = "not_pending"
    deprecated_reason: NonReplaceableReason = reason
    EnqueueOptions(
        dependencies=Dependencies(
            prerequisite_task_ids=("import",),
            on_success=deprecated_policy,
            on_failure="fail",
            on_cancellation="cancel",
        )
    )
    EnqueueResult(task_id="one", outcome="non_replaceable", reason=deprecated_reason)
