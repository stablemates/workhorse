from __future__ import annotations
# ruff: noqa


import psycopg
import pytest

from workhorse import (
    ChildConflictError,
    ChildLeaseLostError,
    ChildLimitExceededError,
    ChildResultLimitExceededError,
    ChildTaskRequest,
    EnqueueOptions,
    HandlerContext,
    Queue,
    Worker,
)


def test_child_task_suspends_the_parent_and_replays_its_retained_result(
    database_url: str,
) -> None:
    activations = 0

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as parent_connection,
        psycopg.connect(database_url, autocommit=True) as child_connection,
    ):
        parent_id = Queue(enqueue_connection).enqueue(
            "checkout",
            {"orderId": "order-2"},
            EnqueueOptions(queue="child-parents"),
        )
        enqueue_connection.commit()

        def handle_parent(_payload: object, context: HandlerContext) -> dict[str, object]:
            nonlocal activations
            activations += 1
            charge = context.run_child(
                "charge",
                "charge-card",
                {"amount": 42},
                EnqueueOptions(queue="child-workers"),
            )
            return {"receiptId": charge["receiptId"]}  # type: ignore[index]

        parent_worker = Worker(
            worker_pool,
            queue="child-parents",
            worker_name="python-child-parent-worker",
        ).handle("checkout", handle_parent)
        child_worker = Worker(
            worker_pool,
            queue="child-workers",
            worker_name="python-child-worker",
        ).handle("charge-card", lambda _payload, _context: {"receiptId": "receipt-1"})

        assert parent_worker.run_once() is True
        assert parent_connection.execute(
            "SELECT state, worker_id FROM workhorse.task_runtime WHERE task_id = %s",
            (parent_id,),
        ).fetchone() == ("blocked", None)

        assert child_worker.run_once() is True
        assert parent_worker.run_once() is True
        assert activations == 2
        assert parent_connection.execute(
            "SELECT state, result FROM workhorse.task_outcome WHERE task_id = %s",
            (parent_id,),
        ).fetchone() == ("succeeded", {"receiptId": "receipt-1"})


def test_child_fan_out_joins_results_by_stable_name(database_url: str) -> None:
    activations = 0

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as parent_connection,
        psycopg.connect(database_url, autocommit=True) as child_connection,
    ):
        parent_id = Queue(enqueue_connection).enqueue(
            "fan-out-parent",
            None,
            EnqueueOptions(queue="fan-out-parents"),
        )
        enqueue_connection.commit()

        def handle_parent(_payload: object, context: HandlerContext) -> dict[str, object]:
            nonlocal activations
            activations += 1
            return context.run_children(
                (
                    ChildTaskRequest(
                        "first",
                        "fan-out-child",
                        {"value": 1},
                        EnqueueOptions(queue="fan-out-children", cancel_with_parent=True),
                    ),
                    ChildTaskRequest(
                        "second",
                        "fan-out-child",
                        {"value": 2},
                        EnqueueOptions(queue="fan-out-children"),
                    ),
                )
            )

        parent_worker = Worker(
            worker_pool,
            queue="fan-out-parents",
            worker_name="python-fan-out-parent-worker",
        ).handle("fan-out-parent", handle_parent)
        child_worker = Worker(
            worker_pool,
            queue="fan-out-children",
            worker_name="python-fan-out-child-worker",
        ).handle(
            "fan-out-child",
            lambda payload, _context: {"value": payload["value"] * 10},  # type: ignore[index]
        )

        assert parent_worker.run_once() is True
        policies = parent_connection.execute(
            "SELECT child_name, cancel_with_parent, request_fingerprint FROM workhorse.task_child "
            "WHERE parent_task_id = %s ORDER BY child_name",
            (parent_id,),
        ).fetchall()
        assert [row[:2] for row in policies] == [("first", True), ("second", False)]
        assert policies[0][2]["cancelWithParent"] is True
        assert "cancelWithParent" not in policies[1][2]
        assert child_worker.run_once() is True
        assert parent_worker.run_once() is True
        assert activations == 2
        assert parent_connection.execute(
            "SELECT state, result FROM workhorse.task_outcome WHERE task_id = %s",
            (parent_id,),
        ).fetchone() == (
            "succeeded",
            {
                "first": {"status": "succeeded", "result": {"value": 10}},
                "second": {"status": "succeeded", "result": {"value": 20}},
            },
        )


def test_empty_child_fan_out_completes_without_replay(database_url: str) -> None:
    activations = 0

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
    ):
        parent_id = Queue(enqueue_connection).enqueue("empty-fan-out", None)
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> dict[str, object]:
            nonlocal activations
            activations += 1
            return context.run_children(())

        assert Worker(worker_pool).handle("empty-fan-out", handle).run_once() is True
        assert activations == 1
        assert worker_connection.execute(
            "SELECT state, result FROM workhorse.task_outcome WHERE task_id = %s",
            (parent_id,),
        ).fetchone() == ("succeeded", {})


def test_child_fan_out_returns_mixed_settled_outcomes(database_url: str) -> None:
    joined_names: list[str] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as parent_connection,
        psycopg.connect(database_url, autocommit=True) as child_connection,
    ):
        parent_id = Queue(enqueue_connection).enqueue(
            "settled-parent", None, EnqueueOptions(queue="python-settled-parents")
        )
        enqueue_connection.commit()

        def handle_parent(_payload: object, context: HandlerContext) -> object:
            outcomes = context.run_children(
                (
                    ChildTaskRequest(
                        "accepted",
                        "settled-child",
                        {"kind": "success"},
                        EnqueueOptions(queue="python-settled-children", max_attempts=1),
                    ),
                    ChildTaskRequest(
                        "rejected",
                        "settled-child",
                        {"kind": "failure"},
                        EnqueueOptions(queue="python-settled-children", max_attempts=1),
                    ),
                    ChildTaskRequest(
                        "skipped",
                        "settled-child",
                        {"kind": "canceled"},
                        EnqueueOptions(queue="python-settled-children", max_attempts=1),
                    ),
                )
            )
            joined_names[:] = outcomes.keys()
            return outcomes

        def handle_child(payload: object, _context: HandlerContext) -> object:
            if isinstance(payload, dict) and payload.get("kind") == "failure":
                raise RuntimeError("rejected")
            return {"value": 1}

        parent_worker = Worker(
            worker_pool,
            queue="python-settled-parents",
            worker_name="python-settled-parent-worker",
        ).handle("settled-parent", handle_parent)
        child_worker = Worker(
            worker_pool,
            queue="python-settled-children",
            worker_name="python-settled-child-worker",
        ).handle("settled-child", handle_child)

        assert parent_worker.run_once() is True
        canceled_id = child_connection.execute(
            "SELECT child_task_id FROM workhorse.task_child "
            "WHERE parent_task_id = %s AND child_name = 'skipped'",
            (parent_id,),
        ).fetchone()[0]
        assert Queue(child_connection).cancel(str(canceled_id)).status == "canceled"
        assert child_worker.run_once() is True
        assert parent_worker.run_once() is True
        assert joined_names == ["accepted", "rejected", "skipped"]
        state, result = parent_connection.execute(
            "SELECT state, result FROM workhorse.task_outcome WHERE task_id = %s", (parent_id,)
        ).fetchone()
        assert state == "succeeded"
        assert result["accepted"] == {"status": "succeeded", "result": {"value": 1}}
        assert result["rejected"]["status"] == "failed"
        assert result["skipped"]["status"] == "canceled"


def test_a_child_request_without_a_queue_goes_to_the_queue_of_the_parent(
    database_url: str,
) -> None:
    with psycopg.connect(database_url, autocommit=True) as connection:
        parent_id = Queue(connection).enqueue(
            "default-child-parent", None, EnqueueOptions(queue="python-default-child-parents")
        )

        def handle_parent(_payload: object, context: HandlerContext) -> object:
            return context.run_children(
                (
                    # The request names no queue, so the child goes to the queue of the parent.
                    ChildTaskRequest(
                        "unnamed", "default-child", None, EnqueueOptions(max_attempts=1)
                    ),
                    ChildTaskRequest(
                        "named",
                        "default-child",
                        None,
                        EnqueueOptions(queue="python-default-child-named", max_attempts=1),
                    ),
                )
            )

        worker = Worker(
            worker_pool,
            queue="python-default-child-parents",
            worker_name="python-default-child-worker",
        ).handle("default-child-parent", handle_parent)
        assert worker.run_once() is True
        rows = connection.execute(
            "SELECT edge.child_name, task.queue_name FROM workhorse.task_child edge "
            "JOIN workhorse.task task ON task.id = edge.child_task_id "
            "WHERE edge.parent_task_id = %s ORDER BY edge.child_name",
            (parent_id,),
        ).fetchall()
        assert rows == [
            ("named", "python-default-child-named"),
            ("unnamed", "python-default-child-parents"),
        ]


@pytest.mark.parametrize("child_set", [False, True])
def test_a_replay_without_a_queue_keeps_the_queue_of_the_stored_child(
    database_url: str, child_set: bool
) -> None:
    parent_queue = f"python-legacy-child-parents-{child_set}"
    activations = 0
    with psycopg.connect(database_url, autocommit=True) as connection:
        parent_id = Queue(connection).enqueue(
            "legacy-child-parent", None, EnqueueOptions(queue=parent_queue)
        )

        def handle_parent(_payload: object, context: HandlerContext) -> object:
            nonlocal activations
            activations += 1
            # The first activation acts as an earlier SDK, which put a child with no queue on
            # `default`. The replay names no queue, so it keeps the queue of the stored child.
            options = EnqueueOptions(queue="default" if activations == 1 else None, max_attempts=1)
            if child_set:
                return context.run_children_all(
                    (ChildTaskRequest("charge", "legacy-child", None, options),)
                )
            return context.run_child("charge", "legacy-child", None, options)

        parent = Worker(
            worker_pool, queue=parent_queue, worker_name="python-legacy-parent-worker"
        ).handle("legacy-child-parent", handle_parent)
        child = Worker(
            worker_pool, queue="default", worker_name="python-legacy-child-worker"
        ).handle("legacy-child", lambda _payload, _context: {"receipt": 1})

        assert parent.run_once() is True
        assert child.run_once() is True
        assert parent.run_once() is True
        assert activations == 2
        row = connection.execute(
            "SELECT state, result FROM workhorse.task_outcome WHERE task_id = %s", (parent_id,)
        ).fetchone()
        assert row == ("succeeded", {"charge": {"receipt": 1}} if child_set else {"receipt": 1})


def test_child_fan_out_all_success_propagates_failure(database_url: str) -> None:
    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as parent_connection,
        psycopg.connect(database_url, autocommit=True) as child_connection,
    ):
        parent_id = Queue(enqueue_connection).enqueue(
            "all-success-parent", None, EnqueueOptions(queue="python-all-success-parents")
        )
        enqueue_connection.commit()

        def handle_parent(_payload: object, context: HandlerContext) -> object:
            return context.run_children_all(
                (
                    ChildTaskRequest(
                        "rejected",
                        "all-success-child",
                        None,
                        EnqueueOptions(queue="python-all-success-children", max_attempts=1),
                    ),
                )
            )

        def reject_child(_payload: object, _context: HandlerContext) -> object:
            raise RuntimeError("rejected")

        parent_worker = Worker(
            worker_pool,
            queue="python-all-success-parents",
            worker_name="python-all-success-parent-worker",
        ).handle("all-success-parent", handle_parent)
        child_worker = Worker(
            worker_pool,
            queue="python-all-success-children",
            worker_name="python-all-success-child-worker",
        ).handle("all-success-child", reject_child)

        assert parent_worker.run_once() is True
        assert child_worker.run_once() is True
        assert parent_connection.execute(
            "SELECT state FROM workhorse.task_outcome WHERE task_id = %s", (parent_id,)
        ).fetchone() == ("failed",)


@pytest.mark.parametrize("change", ["payload", "policy"])
def test_changed_child_request_replays_as_a_typed_conflict(database_url: str, change: str) -> None:
    version = 1
    cancel_with_parent = False
    conflicts: list[ChildConflictError] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as parent_connection,
        psycopg.connect(database_url, autocommit=True) as child_connection,
    ):
        parent_id = Queue(enqueue_connection).enqueue(
            "conflicting-parent",
            None,
            EnqueueOptions(queue="conflicting-parents"),
        )
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> dict[str, bool]:
            try:
                context.run_child(
                    "child",
                    "conflicting-child",
                    {"version": version},
                    EnqueueOptions(
                        queue="conflicting-children", cancel_with_parent=cancel_with_parent
                    ),
                )
            except ChildConflictError as error:
                conflicts.append(error)
            return {"conflict": bool(conflicts)}

        parent_worker = Worker(
            worker_pool,
            queue="conflicting-parents",
            worker_name="python-conflicting-parent-worker",
        ).handle("conflicting-parent", handle)
        child_worker = Worker(
            worker_pool,
            queue="conflicting-children",
            worker_name="python-conflicting-child-worker",
        ).handle("conflicting-child", lambda _payload, _context: None)

        assert parent_worker.run_once() is True
        assert child_worker.run_once() is True
        if change == "payload":
            version = 2
        else:
            cancel_with_parent = True
        assert parent_worker.run_once() is True
        assert len(conflicts) == 1
        assert conflicts[0].parent_task_id == parent_id


def test_child_calls_surface_stale_fences_and_local_limits_as_typed_errors(
    database_url: str,
) -> None:
    stale_errors: list[ChildLeaseLostError] = []
    limit_errors: list[ChildLimitExceededError] = []
    result_limit_errors: list[ChildResultLimitExceededError] = []

    with (
        psycopg.connect(database_url) as enqueue_connection,
        psycopg.connect(database_url, autocommit=True) as worker_connection,
        psycopg.connect(database_url, autocommit=True) as competing_connection,
    ):
        parent_id = Queue(enqueue_connection).enqueue("typed-child-errors", None)
        enqueue_connection.commit()

        def handle(_payload: object, context: HandlerContext) -> None:
            competing_connection.execute(
                "UPDATE workhorse.task SET result_max_bytes = 1 WHERE id = %s",
                (parent_id,),
            )
            try:
                context.run_children(())
            except ChildResultLimitExceededError as error:
                result_limit_errors.append(error)
            competing_connection.execute(
                "UPDATE workhorse.task SET result_max_bytes = 1048576 WHERE id = %s",
                (parent_id,),
            )
            try:
                context.run_children(
                    tuple(
                        ChildTaskRequest(f"child-{index}", "limited-child", None)
                        for index in range(101)
                    )
                )
            except ChildLimitExceededError as error:
                limit_errors.append(error)
            assert competing_connection.execute(
                "SELECT workhorse.complete_v1(%s, %s, %s, %s)",
                (parent_id, worker.worker_id, context.task.fence_token, "null"),
            ).fetchone() == (True,)
            try:
                context.run_child("too-late", "stale-child", None)
            except ChildLeaseLostError as error:
                stale_errors.append(error)

        worker = Worker(worker_pool, worker_name="python-typed-child-worker").handle(
            "typed-child-errors", handle
        )
        assert worker.run_once() is True
        assert len(limit_errors) == 1
        assert limit_errors[0].parent_task_id == parent_id
        assert len(result_limit_errors) == 1
        assert result_limit_errors[0].parent_task_id == parent_id
        assert result_limit_errors[0].result_bytes == 2
        assert result_limit_errors[0].result_limit_bytes == 1
        assert len(stale_errors) == 1
        assert stale_errors[0].parent_task_id == parent_id


def test_single_child_rename_and_second_child(database_url: str) -> None:
    for second in (False, True):
        name = "a"
        refusals: list[Exception] = []
        suffix = str(second)
        with psycopg.connect(database_url, autocommit=True) as connection:
            parent_queue = "rename-parents-" + suffix
            child_queue = "rename-children-" + suffix
            parent_id = Queue(connection).enqueue(
                "rename-parent", None, EnqueueOptions(queue=parent_queue)
            )

            def handle(_payload: object, context: HandlerContext) -> None:
                try:
                    if second:
                        context.run_child(
                            "a", "rename-child", None, EnqueueOptions(queue=child_queue)
                        )
                    context.run_child(name, "rename-child", None, EnqueueOptions(queue=child_queue))
                except (ChildConflictError, ChildLimitExceededError) as error:
                    refusals.append(error)

            parent = Worker(worker_pool, queue=parent_queue).handle("rename-parent", handle)
            child = Worker(worker_pool, queue=child_queue).handle(
                "rename-child", lambda _payload, _context: None
            )
            assert parent.run_once() is True
            assert connection.execute(
                "SELECT state FROM workhorse.task_runtime WHERE task_id = %s", (parent_id,)
            ).fetchone() == ("blocked",)
            assert child.run_once() is True
            name = "b"
            assert parent.run_once() is True
            assert len(refusals) == 1
            assert isinstance(
                refusals[0], ChildLimitExceededError if second else ChildConflictError
            )
            if not second:
                assert 'stored child "a", requested child "b"' in str(refusals[0])
            assert connection.execute(
                "SELECT child_name FROM workhorse.task_child WHERE parent_task_id = %s",
                (parent_id,),
            ).fetchall() == [("a",)]


# A handler replays the same child calls on each attempt, so each child limit refusal ends the task
# with no retry (SM-2025).
@pytest.mark.parametrize(
    ("shape", "expected"),
    [
        ("second-set", ("failed", 1, "ChildLimitExceededError")),
        ("second-single", ("failed", 1, "ChildLimitExceededError")),
        ("large-set", ("failed", 1, "ChildLimitExceededError")),
        ("changed-set", ("failed", 1, "ChildConflictError")),
    ],
)
def test_child_limit_refusals_and_a_changed_set(
    database_url: str, shape: str, expected: tuple[str, int, str]
) -> None:
    parent_queue = f"{shape}-parents"
    child_queue = f"{shape}-children"
    value = 1
    with psycopg.connect(database_url, autocommit=True) as connection:
        parent_id = Queue(connection).enqueue(
            "agent-loop", None, EnqueueOptions(queue=parent_queue, max_attempts=5)
        )
        options = EnqueueOptions(queue=child_queue)

        def handle(_payload: object, context: HandlerContext) -> None:
            if shape == "large-set":
                context.run_children(
                    [ChildTaskRequest(f"t{index}", "tool", 1, options) for index in range(101)]
                )
            elif shape == "second-single":
                context.run_child("research", "tool", 1, options)
                context.run_child("calculate", "tool", 2, options)
            else:
                context.run_children([ChildTaskRequest("research", "tool", value, options)])
                if shape == "second-set":
                    context.run_children([ChildTaskRequest("calculate", "tool", 2, options)])

        parent = Worker(worker_pool, queue=parent_queue).handle("agent-loop", handle)
        child = Worker(worker_pool, queue=child_queue).handle("tool", lambda _payload, _context: 1)
        assert parent.run_once() is True
        if shape != "large-set":
            assert child.run_once() is True
            if shape == "changed-set":
                value = 2
            assert parent.run_once() is True
        assert (
            connection.execute(
                "SELECT COALESCE(outcome.state, runtime.state),"
                " COALESCE(outcome.current_attempt, runtime.current_attempt),"
                " COALESCE(outcome.error, runtime.error)->>'name'"
                " FROM workhorse.task task"
                " LEFT JOIN workhorse.task_runtime runtime ON runtime.task_id = task.id"
                " LEFT JOIN workhorse.task_outcome outcome ON outcome.task_id = task.id"
                " WHERE task.id = %s",
                (parent_id,),
            ).fetchone()
            == expected
        )
