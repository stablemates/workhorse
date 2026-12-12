"""Walks one order through retry, checkpoint, durable timer, child tasks, a signal wait, and a
human decision.

Documentation: https://workhorse.run/docs/examples
"""

from __future__ import annotations

import sys
from collections.abc import Callable
from time import monotonic, sleep
from typing import Any, TypedDict
from uuid import uuid4

import psycopg
from psycopg_pool import ConnectionPool

from workhorse import ChildTaskRequest, EnqueueOptions, HandlerContext, Json, Queue, Worker


class Order(TypedDict):
    orderId: str


def run_until(condition: Callable[[], bool], *workers: Worker, timeout: float = 10.0) -> None:
    deadline = monotonic() + timeout
    while monotonic() < deadline:
        if condition():
            return
        if not any(worker.run_once() for worker in workers):
            sleep(0.02)
    if not condition():
        raise TimeoutError("workers did not reach the expected durable state before the timeout")


def run(database_url: str) -> None:
    suffix = uuid4().hex
    parent_queue = f"python-example-parent-{suffix}"
    child_queue = f"python-example-child-{suffix}"
    task_type = f"order.process-{suffix}"
    child_type = f"order.step-{suffix}"

    with psycopg.connect(database_url) as enqueue_connection, enqueue_connection.transaction():
        queue = Queue(enqueue_connection, default_queue=parent_queue)
        task_id = queue.enqueue(
            task_type,
            {"orderId": "order-42"},
            EnqueueOptions(
                max_attempts=2,
                retry_policy={"type": "fixed", "delayMs": 0},
            ),
        )

    def process_order(payload: Order, context: HandlerContext) -> dict[str, Json]:
        prepared: dict[str, Json] = context.checkpoint(
            "prepare",
            lambda: {"orderId": payload["orderId"], "prepared": True},
        )
        if context.task.attempt == 1:
            raise RuntimeError("demonstrate a PostgreSQL-owned retry")
        context.sleep("provider-backoff", 20)
        children = context.run_children_all(
            (
                ChildTaskRequest(
                    "invoice",
                    child_type,
                    {"step": "invoice"},
                    EnqueueOptions(queue=child_queue),
                ),
                ChildTaskRequest(
                    "receipt",
                    child_type,
                    {"step": "receipt"},
                    EnqueueOptions(queue=child_queue),
                ),
            )
        )
        approval = context.wait_for_signal("approval")
        decision = context.wait_for_human(
            "review",
            {"orderId": payload["orderId"], "approval": approval},
        )
        return {
            "prepared": prepared,
            "children": children,
            "approval": approval,
            "decision": decision,
        }

    with (
        ConnectionPool(
            database_url, min_size=3, max_size=3, kwargs={"autocommit": True}
        ) as parent_pool,
        ConnectionPool(
            database_url, min_size=5, max_size=5, kwargs={"autocommit": True}
        ) as child_pool,
    ):
        parent_worker = Worker(
            parent_pool,
            queue=parent_queue,
            worker_name=f"python-example-parent-{suffix}",
        ).handle(task_type, process_order)
        child_worker = Worker(
            child_pool,
            queue=child_queue,
            worker_name=f"python-example-child-{suffix}",
            concurrency=2,
        ).handle(
            child_type,
            lambda payload, _context: {"completed": payload["step"]},
        )

        def signal_waiting() -> bool:
            with parent_pool.connection() as connection:
                return (
                    connection.execute(
                        "SELECT 1 FROM workhorse.task_signal_wait "
                        "WHERE task_id = %s AND signal_name = 'approval' AND payload IS NULL",
                        (task_id,),
                    ).fetchone()
                    is not None
                )

        run_until(signal_waiting, parent_worker, child_worker)

        with psycopg.connect(database_url) as delivery_connection:
            delivery = Queue(delivery_connection)
            signal = delivery.send_signal(
                task_id,
                "approval",
                {"approved": True},
                idempotency_key=f"approval-{suffix}",
                requested_by="python-example",
            )
            delivery_connection.commit()
            assert signal.status == "delivered"

            def human_waiting() -> bool:
                with parent_pool.connection() as connection:
                    return (
                        connection.execute(
                            "SELECT 1 FROM workhorse.task_human_wait "
                            "WHERE task_id = %s AND token_name = 'review' AND completed_at IS NULL",
                            (task_id,),
                        ).fetchone()
                        is not None
                    )

            run_until(human_waiting, parent_worker)
            decision = delivery.complete_human_wait(
                task_id,
                "review",
                {"approved": True, "reviewer": "operator-42"},
                idempotency_key=f"review-{suffix}",
                requested_by="operator-42",
            )
            delivery_connection.commit()
            assert decision.status == "completed"

        run_until(
            lambda: outcome_for(parent_pool, task_id) is not None,
            parent_worker,
        )
        outcome = outcome_for(parent_pool, task_id)
        assert outcome is not None
        assert outcome[0:2] == ("succeeded", 2)
        assert outcome[2]["approval"] == {"approved": True}
        assert outcome[2]["children"] == {
            "invoice": {"completed": "invoice"},
            "receipt": {"completed": "receipt"},
        }


def outcome_for(pool: ConnectionPool, task_id: str) -> Any:
    with pool.connection() as connection:
        return connection.execute(
            "SELECT state, current_attempt, result FROM workhorse.task_outcome WHERE task_id = %s",
            (task_id,),
        ).fetchone()


if __name__ == "__main__":
    run(sys.argv[1])
    print("Python lifecycle example completed")
