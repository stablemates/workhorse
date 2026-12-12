from __future__ import annotations

import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from threading import Event
from unittest.mock import Mock

import pytest
from test_batch_option_order import task

from workhorse import (
    CancellationToken,
    ChildConflictError,
    ChildLimitExceededError,
    ChildResultLimitExceededError,
    ChildTaskRequest,
    EnqueueOptions,
    FastTierUnsupportedError,
    HandlerContext,
)
from workhorse._statements import STATEMENTS
from workhorse.async_worker import _AsyncContextAdapter, _BridgeThreads
from workhorse.worker import _AttemptOutcomeArbiter, _HandlerDurability


def context(executor: Mock, *, fast_tier: bool = False) -> HandlerContext:
    return _HandlerDurability(
        executor, task(), "worker", CancellationToken(), _AttemptOutcomeArbiter(), fast_tier
    ).context()


def test_named_joins_reject_invalid_requests_before_sql() -> None:
    executor = Mock()
    handler = context(executor)
    child = ChildTaskRequest("calculate", "tool", {})
    for name in ("", "é" * 201, None, "a\0b", "\ud800"):
        with pytest.raises(ValueError, match="Join name"):
            handler.run_child_in(name, "calculate", "tool", {})
        with pytest.raises(ValueError, match="Join name"):
            handler.run_children_in(name, [child])
        with pytest.raises(ValueError, match="Join name"):
            handler.run_children_all_in(name, [child])
    for join in (handler.run_children_in, handler.run_children_all_in):
        with pytest.raises(ValueError, match="at least one child"):
            join("first", [])
        with pytest.raises(ValueError, match="unique"):
            join("first", [child, child])
        with pytest.raises(ChildLimitExceededError):
            join("first", [child] * 101)
    with pytest.raises(FastTierUnsupportedError, match="child tasks"):
        context(executor, fast_tier=True).run_child_in("first", "calculate", "tool", {})
    executor.rows.assert_not_called()


def test_child_handler_versions_are_valid_only_in_named_joins() -> None:
    executor = Mock()
    handler = context(executor)
    child = ChildTaskRequest("calculate", "tool", {}, EnqueueOptions(handler_version="green"))
    with pytest.raises(ValueError, match="handler version"):
        handler.run_child(child.name, child.type, child.payload, child.options)
    for legacy in (handler.run_children, handler.run_children_all):
        with pytest.raises(ValueError, match="handler version"):
            legacy([child])
    for version in ("", "é" * 128 + "x", "v\0a", "\ud800", False):
        options = EnqueueOptions(handler_version=version)
        with pytest.raises(ValueError, match="handler version"):
            handler.run_child_in("first", "calculate", "tool", {}, options)
        for join in (handler.run_children_in, handler.run_children_all_in):
            with pytest.raises(ValueError, match="handler version"):
                join("first", [child, ChildTaskRequest("next", "tool", {}, options)])
    executor.rows.assert_not_called()


def test_overlapping_named_calls_only_share_an_identical_join() -> None:
    executor = Mock()
    started = Event()
    release = Event()

    def rows(statement: object, _parameters: object) -> list[dict[str, object]]:
        if statement != STATEMENTS.create_child_in:
            return []
        started.set()
        assert release.wait(5)
        return [{"status": "completed", "result": 42}]

    executor.rows.side_effect = rows
    handler = context(executor)
    options = EnqueueOptions(budget="named-join-budget", budget_cost=2, handler_version="green")
    with ThreadPoolExecutor(max_workers=2) as threads:
        first = threads.submit(handler.run_child_in, " ", "calculate", "tool", {}, options)
        try:
            assert started.wait(5)
            with pytest.raises(ChildConflictError):
                handler.run_child_in("next", "calculate", "tool", {}, options)
            for changed in (
                replace(options, budget_cost=3),
                replace(options, cancel_with_parent=True),
                replace(options, handler_version="blue"),
                replace(options, handler_version=None),
            ):
                with pytest.raises(ChildConflictError):
                    handler.run_child_in(" ", "calculate", "tool", {}, changed)
            with pytest.raises(ChildConflictError):
                handler.run_children_in(" ", [ChildTaskRequest("calculate", "tool", {}, options)])
            second = threads.submit(handler.run_child_in, " ", "calculate", "tool", {}, options)
            with pytest.raises(TimeoutError):
                second.result(timeout=0.05)
        finally:
            release.set()
        assert first.result(timeout=5) == second.result(timeout=5) == 42
    assert executor.rows.call_count == 2


@pytest.mark.parametrize("kind", ["single", "set"])
def test_overlapping_named_joins_without_a_budget_share_the_default_policy(kind: str) -> None:
    executor = Mock()
    started = Event()
    release = Event()

    def rows(statement: object, _parameters: object) -> list[dict[str, object]]:
        if statement not in (STATEMENTS.create_child_in, STATEMENTS.create_children_in):
            return []
        started.set()
        assert release.wait(5)
        if kind == "single":
            return [{"status": "completed", "result": 42}]
        return [{"status": "completed", "children": [{"name": "calculate", "result": 42}]}]

    executor.rows.side_effect = rows
    handler = context(executor)

    def join(*options: EnqueueOptions) -> object:
        if kind == "single":
            return handler.run_child_in("first", "calculate", "tool", {}, *options)
        child = ChildTaskRequest("calculate", "tool", {}, *options)
        return handler.run_children_all_in("first", [child])["calculate"]

    with ThreadPoolExecutor(max_workers=3) as threads:
        first = threads.submit(join)
        try:
            assert started.wait(5)
            with pytest.raises(ChildConflictError):
                join(EnqueueOptions(cancel_with_parent=True))
            empty = threads.submit(join, EnqueueOptions())
            independent = threads.submit(join, EnqueueOptions(cancel_with_parent=False))
            for pending in (empty, independent):
                with pytest.raises(TimeoutError):
                    pending.result(timeout=0.05)
        finally:
            release.set()
        assert first.result(5) == empty.result(5) == independent.result(5) == 42
    assert executor.rows.call_count == 2


def test_named_single_child_reports_the_joined_result_limit() -> None:
    executor = Mock()
    executor.rows.side_effect = [
        [],
        [{"status": "result_too_large", "result_bytes": 15, "result_limit_bytes": 10}],
    ]
    handler = context(executor)
    with pytest.raises(ChildResultLimitExceededError) as error:
        handler.run_child_in("é" * 200, "calculate", "tool", {})
    assert (error.value.result_bytes, error.value.result_limit_bytes) == (15, 10)
    statement, parameters = executor.rows.call_args.args
    assert statement == STATEMENTS.create_child_in
    assert parameters[:4] == (handler.task.id, "worker", handler.task.fence_token, "calculate")
    assert parameters[5] == "é" * 200


async def test_async_named_joins_keep_the_join_name_and_mode() -> None:
    executor = Mock()
    outcome = {"status": "succeeded", "result": 2}
    executor.rows.side_effect = [
        [],
        [{"status": "completed", "result": 1}],
        [],
        [{"status": "completed", "children": [{"name": "calculate", "outcome": outcome}]}],
        [],
        [{"status": "completed", "children": [{"name": "calculate", "result": 3}]}],
    ]
    threads = _BridgeThreads()
    try:
        handler = _AsyncContextAdapter(
            context(executor), asyncio.get_running_loop(), threads
        ).context()
        options = EnqueueOptions(handler_version="é" * 128, cancel_with_parent=True)
        independent = EnqueueOptions(cancel_with_parent=False)
        children = [ChildTaskRequest("calculate", "tool", {}, independent)]
        assert await handler.run_child_in("first", "calculate", "tool", {}, options) == 1
        assert await handler.run_children_in("second", children) == {"calculate": outcome}
        children = [ChildTaskRequest("calculate", "tool", {}, options)]
        assert await handler.run_children_all_in("third", children) == {"calculate": 3}
    finally:
        threads.close()
    writes = [call.args for call in executor.rows.call_args_list[1::2]]
    assert writes[0][0] == STATEMENTS.create_child_in
    assert writes[0][1][-1] == "first"
    single = json.loads(writes[0][1][4])
    settled = json.loads(writes[1][1][3])[0]["request"]
    all_success = json.loads(writes[2][1][3])[0]["request"]
    for selected in (single, all_success):
        assert selected["handlerVersion"] == "é" * 128
        assert selected["cancelWithParent"] is True
    assert "handlerVersion" not in settled
    assert "cancelWithParent" not in settled
    assert [(statement, params[4:]) for statement, params in writes[1:]] == [
        (STATEMENTS.create_children_in, ("settled", "second")),
        (STATEMENTS.create_children_in, ("all_success", "third")),
    ]
