"""Control the ordering of admissions, callbacks, saves, and cancellation."""

from __future__ import annotations

import asyncio
from collections.abc import Callable, Iterator, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import replace
from datetime import UTC, datetime
from threading import Event, get_ident
from typing import Any
from unittest.mock import AsyncMock, Mock

import pytest
from durable_script import Counters, run_async_script, run_script
from log_capture import ProviderRecords, RecordingOutput, provider_records, stdout_records
from reservations import ScriptedPool
from test_batch_option_order import task

from workhorse import (
    AsyncHandlerContext,
    BatchHandlerItem,
    CancellationRequestedError,
    CancellationToken,
    CheckpointInputConflictError,
    CheckpointLeaseLostError,
    CheckpointPermit,
    CheckpointPermitConfigurationError,
    CheckpointPermitConflictError,
    CheckpointValueSizeLimitError,
    ExecutionTimeoutError,
    FastTierUnsupportedError,
    HandlerContext,
    StaleLeaseError,
    Worker,
    checkpoint_input_fingerprint,
)
from workhorse._statements import STATEMENTS
from workhorse.async_worker import _AsyncBatchContextAdapter, _AsyncContextAdapter, _BridgeThreads
from workhorse.worker import (
    _AttemptOutcomeArbiter,
    _DurableWaitSuspension,
    _HandlerDurability,
    _WorkerShutdownError,
)

__all__ = ["provider_records", "stdout_records"]

PERMIT = CheckpointPermit("provider")
EVENT = "workhorse.task.checkpoint_permit"


def decision(status: str) -> dict[str, Any]:
    return dict.fromkeys(
        (
            "checkpoint_value",
            "attempt",
            "fence_token",
            "worker_id",
            "created_at",
            "input_fingerprint",
        )
    ) | {"status": status}


def stored(value: Any = None, fingerprint: str | None = None) -> dict[str, Any]:
    return {
        "status": "saved",
        "checkpoint_value": value,
        "attempt": 1,
        "fence_token": "1",
        "worker_id": "worker",
        "created_at": datetime.now(UTC),
        "input_fingerprint": fingerprint,
    }


def durability(executor: Any, *, fast: bool = False) -> _HandlerDurability:
    return _HandlerDurability(
        executor,
        task(),
        "worker",
        CancellationToken(),
        _AttemptOutcomeArbiter(),
        fast,
        permit_executor=executor,
    )


@pytest.fixture
def threads() -> Iterator[_BridgeThreads]:
    pool = _BridgeThreads()
    try:
        yield pool
    finally:
        pool.close()


def adapt(core: _HandlerDurability, threads: _BridgeThreads) -> AsyncHandlerContext:
    return _AsyncContextAdapter(core.context(), asyncio.get_running_loop(), threads).context()


async def unused() -> None:
    pytest.fail("operation must not run")


async def test_legacy_context_callbacks_cannot_silently_ignore_a_permit(
    threads: _BridgeThreads,
) -> None:
    legacy = Mock(return_value="saved")
    context = replace(durability(Mock()).context(), _checkpoint=legacy)
    assert context.checkpoint("first", Mock()) == "saved"
    with pytest.raises(TypeError):
        context.checkpoint("second", Mock(), permit=PERMIT)
    handler = _AsyncContextAdapter(context, asyncio.get_running_loop(), threads).context()
    with pytest.raises(TypeError):
        await handler.checkpoint("third", unused, permit=PERMIT)
    legacy.assert_called_once()


@pytest.mark.parametrize("asynchronous", [False, True])
async def test_the_fixture_runner_counts_only_callback_entries(
    threads: _BridgeThreads,
    asynchronous: bool,
) -> None:
    executor = Mock()
    executor.rows.side_effect = [
        [decision("granted")],
        [stored(1)],
        [stored(1) | {"status": "existing"}],
        [decision("scheduled")],
    ]
    core = durability(executor)
    counters = Counters()
    step = {"op": "checkpoint", "name": "first", "value": 1, "permit": {"budget": "api"}}
    last = step | {"name": "last", "permit": {"budget": "api", "cost": 2}}
    fixture = {"script": [step, step, {"op": "catchSuspension", "key": "caught", "step": last}]}
    if asynchronous:
        result = await run_async_script(fixture, None, adapt(core, threads), counters)
    else:
        result = run_script(fixture, None, core.context(), counters)
    assert result == {"caught": True}
    assert counters.checkpoint_operations == counters.caught_suspensions == 1
    assert counters.returned_suspending_calls == 0
    assert executor.rows.call_args_list[0].args[1][-3:] == ("api", 1, True)
    assert executor.rows.call_args.args[1][-3:] == ("api", 2, True)


async def test_invalid_arguments_precede_cancellation_and_batch_and_fast_reject(
    threads: _BridgeThreads,
) -> None:
    executor = Mock()
    core = durability(executor)
    context = core.context()
    handler = adapt(core, threads)
    batch = context._as_batch_context()
    adapter = _AsyncBatchContextAdapter(
        BatchHandlerItem(None, batch), asyncio.get_running_loop(), threads
    )
    with pytest.raises(TypeError):
        batch.checkpoint("text", Mock(), permit=PERMIT)
    with pytest.raises(TypeError):
        await adapter.item.context.checkpoint("text", unused, permit=PERMIT)
    with pytest.raises(TypeError):
        await adapter.checkpoint("text", unused, permit=PERMIT)
    fast = durability(executor, fast=True)
    with pytest.raises(FastTierUnsupportedError):
        fast.context().checkpoint("text", Mock(), permit=PERMIT)
    with pytest.raises(FastTierUnsupportedError):
        await adapt(fast, threads).checkpoint("text", unused, permit=PERMIT)
    with pytest.raises(ValueError, match="cost"):
        fast.context().checkpoint("text", Mock(), permit=CheckpointPermit("api", 0))
    with pytest.raises(ValueError, match="cost"):
        await adapt(fast, threads).checkpoint("text", unused, permit=CheckpointPermit("api", 0))
    context.cancellation._cancel(StaleLeaseError(task().id))
    for cost in (True, False, None, -1, 0, 1_000_001, 1.2, 1.0, "1", float("nan"), float("inf")):
        with pytest.raises((ValueError, TypeError)):
            context.checkpoint("text", Mock(), permit=CheckpointPermit("account", cost))
    for name, budget in (
        ("", "a"),
        ("a" * 201, "a"),
        ("a", "é" * 129),
        ("a", ""),
        ("a\0", "a"),
        ("a", "a\0"),
        ("\ud800", "a"),
        ("a", "\ud800"),
    ):
        with pytest.raises(ValueError):
            await handler.checkpoint(name, unused, permit=CheckpointPermit(budget))
    with pytest.raises(ValueError):
        await handler.checkpoint("text", unused, input=float("nan"), permit=PERMIT)
    with pytest.raises(StaleLeaseError):
        await handler.checkpoint("text", unused, permit=PERMIT)
    executor.rows.assert_not_called()


@pytest.mark.parametrize("cancel", [False, True])
def test_ordinary_joiners_keep_the_ordinary_result(cancel: bool) -> None:
    executor = Mock()
    executor.rows.side_effect = [[], [stored(1)]]
    core = durability(executor)
    context = core.context()
    entered, release = Event(), Event()

    def effect() -> int:
        entered.set()
        assert release.wait(5)
        return 1

    with ThreadPoolExecutor(1) as pool:
        owner = pool.submit(context.checkpoint, "same", effect)
        try:
            assert entered.wait(5)
            join = core._prepare_checkpoint("same", Mock(), None, None, CancellationToken())
            if cancel:
                context.cancellation._cancel(CancellationRequestedError(task().id))
            else:
                core.permits.stop(OSError("unrelated permit failure"))
        finally:
            release.set()
        assert owner.result(timeout=5) == 1
        assert join.run() == 1


@pytest.mark.parametrize("first", [None, PERMIT])
async def test_preparation_runs_off_loop_in_initiator_order(
    first: CheckpointPermit | None, threads: _BridgeThreads, monkeypatch: pytest.MonkeyPatch
) -> None:
    executor = Mock()
    executor.rows.side_effect = [[decision("granted")] if first else [], [stored(1)]]
    core = durability(executor)
    handler = adapt(core, threads)
    loop_thread = get_ident()
    started, release, joined = Event(), Event(), Event()

    def fingerprint(value: Any) -> str:
        assert get_ident() != loop_thread
        started.set()
        assert release.wait(5)
        return checkpoint_input_fingerprint(value)

    def compare(*_args: object) -> None:
        joined.set()

    async def effect() -> int:
        assert await asyncio.to_thread(joined.wait, 5)
        return 1

    monkeypatch.setattr("workhorse.worker._checkpoint_input_fingerprint", fingerprint)
    monkeypatch.setattr(core, "_check_input", compare)
    async with asyncio.timeout(8):
        owner = asyncio.create_task(handler.checkpoint("same", effect, None, permit=first))
        await asyncio.sleep(0)
        if owner.done():
            await owner
        assert await asyncio.to_thread(started.wait, 5)
        other = None if first else PERMIT
        join = asyncio.create_task(handler.checkpoint("same", unused, permit=other))
        await asyncio.sleep(0)
        release.set()
        assert await asyncio.gather(owner, join) == [1, 1]
    assert executor.rows.call_count == 2


@pytest.mark.parametrize("first", [None, PERMIT])
@pytest.mark.parametrize("retry", [None, CheckpointPermit("other", 2)])
@pytest.mark.parametrize("delay", ["fingerprint", "dispatch"])
async def test_retry_does_not_wait_for_a_slow_joiner_of_the_failed_flight(
    first: CheckpointPermit | None,
    retry: CheckpointPermit | None,
    delay: str,
    threads: _BridgeThreads,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    retry_input = "new" if delay == "fingerprint" else "old"
    executor = Mock()
    rows = [[decision("granted")] if first else []]
    if retry:
        rows.append([decision("granted")])
    elif first:
        rows.append([])
    rows.append([stored(2, checkpoint_input_fingerprint(retry_input))])
    executor.rows.side_effect = rows
    core = durability(executor)
    handler = adapt(core, threads)
    entered, delayed, release = Event(), Event(), Event()
    fail_now = asyncio.Event()
    calls = []

    def hold_joiner() -> None:
        delayed.set()
        assert release.wait(6)

    def fingerprint(value: Any) -> str:
        if value == "old" and entered.is_set():
            hold_joiner()
        return checkpoint_input_fingerprint(value)

    dispatch = threads.run

    def defer(operation: Callable[[], Any]) -> Future[Any]:
        def run() -> Any:
            hold_joiner()
            return operation()

        return dispatch(run)

    async def fail() -> int:
        calls.append("initial")
        entered.set()
        await fail_now.wait()
        raise OSError("transient")

    async def succeed() -> int:
        calls.append("retry")
        return 2

    async def owner() -> int:
        try:
            return await handler.checkpoint("same", fail, "old", permit=first)
        except OSError:
            return await handler.checkpoint("same", succeed, retry_input, permit=retry)

    async with asyncio.timeout(10):
        initial = asyncio.create_task(owner())
        assert await asyncio.to_thread(entered.wait, 4)
        try:
            with monkeypatch.context() as patch:
                if delay == "fingerprint":
                    patch.setattr("workhorse.worker._checkpoint_input_fingerprint", fingerprint)
                else:
                    patch.setattr(threads, "run", defer)
                join = asyncio.create_task(handler.checkpoint("same", unused, "old", permit=first))
                assert await asyncio.to_thread(delayed.wait, 4)
            fail_now.set()
            done, _ = await asyncio.wait([initial], timeout=2)
        finally:
            release.set()
        results = await asyncio.gather(initial, join, return_exceptions=True)
    assert initial in done, "the retry waited for the old joiner"
    assert results[0] == 2
    assert isinstance(results[1], OSError) and str(results[1]) == "transient"
    assert calls == ["initial", "retry"]
    assert [
        call.args[1][-3:-1]
        for call in executor.rows.call_args_list
        if call.args[0] is STATEMENTS.checkpoint_permit
    ] == [(permit.budget, permit.cost) for permit in (first, retry) if permit]
    assert executor.rows.call_args.args[1][-1] == checkpoint_input_fingerprint(retry_input)
    assert core._checkpoint_calls == {}


async def test_failed_registration_leaves_the_next_call_free_to_initiate(
    threads: _BridgeThreads,
) -> None:
    executor = Mock()
    executor.rows.side_effect = [[decision("granted")], [stored(1)]]
    handler = adapt(durability(executor), threads)

    async def operation() -> int:
        return 1

    async with asyncio.timeout(5):
        invalid, valid = await asyncio.gather(
            handler.checkpoint("same", unused, permit=CheckpointPermit("api", 0)),
            handler.checkpoint("same", operation, permit=PERMIT),
            return_exceptions=True,
        )
    assert isinstance(invalid, ValueError)
    assert valid == 1
    assert executor.rows.call_count == 2


@pytest.mark.parametrize("first", [None, PERMIT])
@pytest.mark.parametrize("second", [None, PERMIT])
async def test_a_joiner_can_cancel_without_stopping_the_owner(
    first: CheckpointPermit | None,
    second: CheckpointPermit | None,
    threads: _BridgeThreads,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    executor = Mock()
    executor.rows.side_effect = [[decision("granted")] if first else [], [stored(1)]]
    core = durability(executor)
    handler = adapt(core, threads)
    entered, release = asyncio.Event(), asyncio.Event()
    joined = Event()
    monkeypatch.setattr(core, "_check_input", lambda *_args: joined.set())

    async def effect() -> int:
        entered.set()
        await release.wait()
        return 1

    async with asyncio.timeout(8):
        owner = asyncio.create_task(handler.checkpoint("same", effect, permit=first))
        try:
            await entered.wait()
            join = asyncio.create_task(handler.checkpoint("same", unused, permit=second))
            assert await asyncio.to_thread(joined.wait, 5)
            join.cancel()
            done, _ = await asyncio.wait([join], timeout=2)
            assert join in done and join.cancelled()
            assert not owner.done()
        finally:
            release.set()
        assert await owner == 1
    assert executor.rows.call_count == 2


def test_configuration_errors_skip_the_override_unless_a_terminal_error_wins() -> None:
    executor = Mock()
    executor.rows.return_value = [{"state": "scheduled"}]
    override = Mock(side_effect=AssertionError("must use the stored policy"))
    worker = Worker(ScriptedPool(), _executor=executor, retry_delay_ms=override)
    configuration = CheckpointPermitConfigurationError("text", "api", 1, "missing_budget")
    wrapped = RuntimeError("wrapper")
    wrapped.__context__ = configuration
    for error in (configuration, wrapped):
        worker._settle_failure(task(), error)
        assert executor.rows.call_args.args[1][-1] is None
    configuration.__cause__ = CheckpointPermitConflictError("text", "claim", 1)
    worker._settle_failure(task(), wrapped)
    assert executor.rows.call_args.args[1][-1] == -1
    override.assert_not_called()
    override.side_effect = None
    override.return_value = 123
    worker._settle_failure(task(), RuntimeError("CheckpointPermitConfigurationError"))
    assert executor.rows.call_args.args[1][-1] == 123


def test_activation_end_does_not_wait_for_a_detached_callback() -> None:
    executor = Mock()
    executor.rows.side_effect = [[decision("granted")], [stored(1)]]
    core = durability(executor)
    entered, release = Event(), Event()

    def effect() -> int:
        entered.set()
        assert release.wait(5)
        return 1

    with ThreadPoolExecutor(2) as pool:
        orphan = pool.submit(core.context().checkpoint, "text", effect, permit=PERMIT)
        try:
            assert entered.wait(5)
            close = pool.submit(core.permits.close)
            core._arbiter.submit("attempt_timeout")
            core._cancellation._cancel(ExecutionTimeoutError(task().id, 1))
            close.result(timeout=1)
            assert not orphan.done()
        finally:
            release.set()
        with pytest.raises((ExecutionTimeoutError, StaleLeaseError)):
            orphan.result(timeout=5)
    executor.rows.assert_called_once()
    assert core.permits._outstanding == 0


@pytest.mark.parametrize("saving", [False, True])
def test_close_waits_for_pending_sql_but_not_new_work(saving: bool) -> None:
    entered, release = Event(), Event()

    def rows(statement: object, _parameters: object) -> list[dict[str, Any]]:
        if saving and statement is STATEMENTS.checkpoint_permit:
            return [decision("granted")]
        entered.set()
        assert release.wait(5)
        return [stored(1) if saving else decision("scheduled")]

    executor = Mock()
    executor.rows.side_effect = rows
    core = durability(executor)
    with ThreadPoolExecutor(2) as pool:
        pending = pool.submit(core.context().checkpoint, "text", lambda: 1, permit=PERMIT)
        try:
            assert entered.wait(5)
            close = pool.submit(core.permits.close)
            with core.permits.condition:
                assert core.permits.condition.wait_for(lambda: core.permits._closed, 3)
            assert not close.done()
        finally:
            release.set()
        close.result(timeout=5)
        if saving:
            assert pending.result(timeout=5) == 1
        else:
            assert core._arbiter.outcome == "suspended_for_wait"
            with pytest.raises(_DurableWaitSuspension):
                pending.result(timeout=5)
    assert core.permits._outstanding == 0


async def test_shutdown_during_a_callback_still_saves_the_result(threads: _BridgeThreads) -> None:
    executor = Mock()
    executor.rows.side_effect = [[decision("granted")], [stored(1)]]
    core = durability(executor)

    async def effect() -> int:
        core._cancellation._cancel(_WorkerShutdownError(task().id))
        return 1

    assert await adapt(core, threads).checkpoint("text", effect, permit=PERMIT) == 1
    assert executor.rows.call_count == 2


@pytest.mark.parametrize("first", [None, PERMIT])
async def test_first_policy_wins_and_only_inputs_conflict(
    first: CheckpointPermit | None, threads: _BridgeThreads, provider_records: ProviderRecords
) -> None:
    executor = Mock()
    executor.rows.side_effect = [[decision("granted")] if first else [], [stored("result")]]
    core = durability(executor)
    handler = adapt(core, threads)
    entered = asyncio.Event()
    release = asyncio.Event()

    async def effect() -> str:
        entered.set()
        await release.wait()
        return "result"

    async with asyncio.timeout(5):
        initiator = asyncio.create_task(handler.checkpoint("same", effect, None, permit=first))
        await entered.wait()
        with pytest.raises(CheckpointInputConflictError):
            await handler.checkpoint("same", unused, 1, permit=PERMIT)
        with pytest.raises(TypeError):
            await handler.checkpoint("same", unused, permit=CheckpointPermit("bad", True))
        cancelled = asyncio.create_task(handler.checkpoint("same", unused, permit=PERMIT))
        await asyncio.sleep(0)
        cancelled.cancel()
        with pytest.raises(asyncio.CancelledError):
            await cancelled
        joiners = [
            asyncio.create_task(handler.checkpoint("same", unused, permit=policy))
            for policy in (None, CheckpointPermit("other", 3))
        ]
        await asyncio.sleep(0)
        release.set()
        assert await asyncio.gather(initiator, *joiners) == ["result"] * 3
    assert core._checkpoint_calls == {}
    assert executor.rows.call_count == 2
    assert provider_records.events().count(EVENT) == int(first is not None)


def test_a_cache_load_cannot_hide_a_permit_hit_or_override_its_provenance() -> None:
    loading = Event()
    release = Event()
    read = Event()

    def rows(statement: object, _parameters: Sequence[object]) -> list[dict[str, Any]]:
        if statement is STATEMENTS.list_checkpoints:
            loading.set()
            assert release.wait(5)
            return []
        assert statement is STATEMENTS.checkpoint_permit
        read.set()
        return [stored() | {"status": "existing", "worker_id": "previous"}]

    executor = Mock()
    executor.rows.side_effect = rows
    context = durability(executor).context()
    with ThreadPoolExecutor(max_workers=2) as pool:
        listing = pool.submit(context.get_checkpoint, "other")
        assert loading.wait(5)
        hit = pool.submit(context.checkpoint, "text", Mock(), permit=PERMIT)
        try:
            assert read.wait(5)
        finally:
            release.set()
        assert hit.result(5) is listing.result(5) is None
    assert context.get_checkpoint("text").worker_id == "previous"
    assert context.checkpoint("text", Mock(), permit=PERMIT) is None
    assert executor.rows.call_count == 3


@pytest.mark.parametrize(
    "reply",
    [
        [],
        [decision("granted")] * 2,
        [{"status": "granted"}],
        [decision("unknown")],
        [decision("granted") | {"attempt": 1}],
        [decision("existing")],
        [decision("denied")],
    ],
)
def test_malformed_decisions_close_admission(reply: Any) -> None:
    executor = Mock()
    executor.rows.return_value = reply
    context = durability(executor).context()
    operation = Mock()
    for name in ("one", "two"):
        with pytest.raises(RuntimeError):
            context.checkpoint(name, operation, permit=PERMIT)
    executor.rows.assert_called_once()
    operation.assert_not_called()


def test_only_known_rollback_retries_and_only_final_decisions_log(
    provider_records: ProviderRecords,
) -> None:
    class Deadlock(Exception):
        sqlstate = "40P01"

    executor = Mock()
    executor.rows.side_effect = [Deadlock(), [decision("granted")], [stored("secret")]]
    context = durability(executor).context()
    name = "🦉" * 200
    budget = "é" * 128
    assert (
        context.checkpoint(
            name, lambda: "secret", "input", permit=CheckpointPermit(budget, 1_000_000)
        )
        == "secret"
    )
    assert executor.rows.call_args_list[0] == executor.rows.call_args_list[1]
    assert provider_records.events() == [EVENT, "workhorse.task.checkpoint_saved"]
    assert provider_records.records[0] == (
        "DEBUG",
        EVENT,
        "Checkpoint permit decided",
        {
            "workhorse.task.id": context.task.id,
            "workhorse.task.type": context.task.type,
            "workhorse.task.attempt": 1,
            "workhorse.worker.id": "worker",
            "workhorse.queue.name": context.task.queue,
            "workhorse.checkpoint.name": name,
            "workhorse.budget.name": budget,
            "workhorse.checkpoint.permit.cost": 1_000_000,
            "workhorse.operation.status": "granted",
        },
    )


def test_default_log_route_and_no_duplicate_on_a_broken_sink(
    stdout_records: RecordingOutput,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("WORKHORSE_LOG_LEVEL", "debug")
    executor = Mock()
    executor.rows.return_value = [stored("secret") | {"status": "existing"}]
    core = durability(executor)
    assert core.context().checkpoint("text", Mock(), permit=PERMIT) == "secret"
    (record,) = stdout_records.records()
    assert (record["eventName"], record["severityText"]) == (EVENT, "DEBUG")
    assert "secret" not in str(record)
    core._log_sink.emit = Mock(side_effect=RuntimeError("logger"))
    assert core.context().checkpoint("text", Mock(), permit=PERMIT) == "secret"


@pytest.mark.parametrize("during_save", [False, True])
def test_stale_never_permits_another_admission(during_save: bool) -> None:
    executor = Mock()
    executor.rows.side_effect = ([[decision("granted")]] if during_save else []) + [
        [decision("stale")]
    ]
    context = durability(executor).context()
    operation = Mock(return_value=None)
    for name in ("first", "second"):
        with pytest.raises(CheckpointLeaseLostError):
            context.checkpoint(name, operation, permit=PERMIT)
    assert operation.call_count == int(during_save)
    assert executor.rows.call_count == 1 + int(during_save)


@pytest.mark.parametrize("asynchronous", [False, True])
@pytest.mark.parametrize("source", ["decision", "permitted_save", "ordinary_save", "ambiguous"])
async def test_only_a_stale_permit_or_permitted_save_blocks_an_ordinary_callback(
    asynchronous: bool, source: str, threads: _BridgeThreads
) -> None:
    executor = Mock()
    replies: dict[str, list[Any]] = {
        "decision": [[decision("stale")], []],
        "permitted_save": [[decision("granted")], [decision("stale")], []],
        "ordinary_save": [[], [decision("stale")]],
        "ambiguous": [ConnectionError("ambiguous"), []],
    }
    executor.rows.side_effect = [*replies[source], [stored(2)]]
    core = durability(executor)
    context = core.context()
    handler = adapt(core, threads)
    initial = (AsyncMock if asynchronous else Mock)(return_value=1)
    ordinary = (AsyncMock if asynchronous else Mock)(return_value=2)

    async def checkpoint(name: str, operation: Any, permit: CheckpointPermit | None) -> Any:
        if asynchronous:
            return await handler.checkpoint(name, operation, permit=permit)
        return context.checkpoint(name, operation, permit=permit)

    with pytest.raises(ConnectionError if source == "ambiguous" else CheckpointLeaseLostError):
        await checkpoint("first", initial, None if source == "ordinary_save" else PERMIT)
    assert initial.call_count == int(source.endswith("save"))
    if source in {"decision", "permitted_save"}:
        with pytest.raises(CheckpointLeaseLostError) as lost:
            await checkpoint("second", ordinary, None)
        assert lost.value.checkpoint_name == "second"
        ordinary.assert_not_called()
    else:
        assert await checkpoint("second", ordinary, None) == 2
        ordinary.assert_called_once()
    assert not context.cancellation.cancelled
    assert core._arbiter.outcome is None


async def test_an_earlier_ambiguous_reply_cannot_hide_a_stale_permitted_save(
    threads: _BridgeThreads,
) -> None:
    executor = Mock()
    ambiguous = ConnectionError("ambiguous")
    executor.rows.side_effect = [
        [decision("granted")],
        ambiguous,
        [],
        [decision("stale")],
        [stored(2)],
        [stored(3)],
    ]
    core = durability(executor)
    handler = adapt(core, threads)
    entered, save, started, finish = (asyncio.Event() for _ in range(4))

    async def permitted() -> int:
        entered.set()
        await save.wait()
        return 1

    async def ordinary() -> int:
        started.set()
        await finish.wait()
        return 2

    async with asyncio.timeout(5):
        first = asyncio.create_task(handler.checkpoint("first", permitted, permit=PERMIT))
        await entered.wait()
        with pytest.raises(ConnectionError):
            await handler.checkpoint("uncertain", unused, permit=PERMIT)
        running = asyncio.create_task(handler.checkpoint("running", ordinary))
        await started.wait()
        save.set()
        with pytest.raises(CheckpointLeaseLostError):
            await first
        assert core.permits.failure is ambiguous
        finish.set()
        assert await running == 2
        later = AsyncMock(return_value=3)
        with pytest.raises(CheckpointLeaseLostError):
            await handler.checkpoint("later", later)
        later.assert_not_called()
    assert executor.rows.call_count == 5
    assert not core._cancellation.cancelled
    assert core._arbiter.outcome is None


@pytest.mark.parametrize("permit", [None, PERMIT])
async def test_async_callback_rechecks_the_fence_after_bridge_dispatch(
    permit: CheckpointPermit | None, threads: _BridgeThreads, monkeypatch: pytest.MonkeyPatch
) -> None:
    executor = Mock()
    executor.rows.side_effect = [
        [decision("granted")] if permit else [],
        [decision("stale")],
        [stored(1)],
    ]
    handler = adapt(durability(executor), threads)
    dispatched, release = asyncio.Event(), asyncio.Event()
    submit = asyncio.run_coroutine_threadsafe
    operation = AsyncMock(return_value=1)

    def defer(coroutine: Any, loop: asyncio.AbstractEventLoop) -> Future[Any]:
        async def delayed() -> Any:
            dispatched.set()
            await release.wait()
            return await coroutine

        return submit(delayed(), loop)

    async with asyncio.timeout(5):
        with monkeypatch.context() as patch:
            patch.setattr(asyncio, "run_coroutine_threadsafe", defer)
            pending = asyncio.create_task(handler.checkpoint("queued", operation, permit=permit))
            await dispatched.wait()
        try:
            with pytest.raises(CheckpointLeaseLostError):
                await handler.checkpoint("stale", unused, permit=PERMIT)
        finally:
            release.set()
        with pytest.raises(CheckpointLeaseLostError):
            await pending
    operation.assert_not_called()
    assert executor.rows.call_count == 2


def test_an_oversized_value_still_fails_after_a_grant() -> None:
    executor = Mock()
    executor.rows.side_effect = [
        [decision("granted")],
        [{"status": "value_too_large", "value_bytes": 100, "max_bytes": 50}],
    ]
    with pytest.raises(CheckpointValueSizeLimitError):
        durability(executor).context().checkpoint("large", lambda: "x" * 100, permit=PERMIT)


def test_an_ambiguous_commit_closes_admission_and_forces_fenced_reconciliation() -> None:
    executor = Mock()
    executor.rows.side_effect = [ConnectionError("ambiguous"), [{"state": "scheduled"}]]
    worker = Worker(ScriptedPool(), _executor=executor)
    worker._permit_executor = executor
    arbiter = _AttemptOutcomeArbiter()
    operation = Mock()

    def handle(_payload: object, context: HandlerContext) -> None:
        for name in ("first", "second"):
            with pytest.raises(ConnectionError):
                context.checkpoint(name, operation, permit=PERMIT)
        with pytest.raises(ConnectionError, match="ambiguous"):
            context.continue_as_new("next")

    worker._run_supervised_attempt(
        task(), handle, arbiter, CancellationToken(), [], lambda: None, {}, []
    )
    assert [call.args[0] for call in executor.rows.call_args_list] == [
        STATEMENTS.checkpoint_permit,
        STATEMENTS.fail,
    ]
    assert executor.rows.call_args.args[1][-1] is None
    assert arbiter.outcome == "retry"
    operation.assert_not_called()


@pytest.mark.parametrize("after", ["return", "throw", "propagate"])
def test_a_stale_heartbeat_before_scheduled_keeps_its_verdict_but_cannot_settle(
    after: str, provider_records: ProviderRecords
) -> None:
    cancellation = CancellationToken()
    arbiter = _AttemptOutcomeArbiter()
    stale = StaleLeaseError(task().id)

    def rows(statement: object, _parameters: object) -> list[dict[str, Any]]:
        assert statement is STATEMENTS.checkpoint_permit
        assert arbiter.submit("lease_expired")
        cancellation._cancel(stale)
        return [decision("scheduled")]

    def handle(_payload: object, context: HandlerContext) -> None:
        try:
            context.checkpoint("text", Mock(), permit=PERMIT)
        except _DurableWaitSuspension:
            if after == "propagate":
                raise
            if after == "throw":
                raise RuntimeError("replacement") from None
            return
        pytest.fail("the suspension must stop the handler")

    executor = Mock()
    executor.rows.side_effect = rows
    worker = Worker(ScriptedPool(), _executor=executor)
    worker._permit_executor = executor
    with pytest.raises(StaleLeaseError):
        worker._run_supervised_attempt(
            task(), handle, arbiter, cancellation, [], lambda: None, {}, []
        )
    assert arbiter.outcome == "lease_expired" and cancellation.reason is stale
    executor.rows.assert_called_once()
    assert provider_records.events().count("workhorse.handler.signal_swallowed") == int(
        after != "propagate"
    )
    if after != "propagate":
        index = provider_records.events().index("workhorse.handler.signal_swallowed")
        assert provider_records.records[index][3]["workhorse.handler.outcome"] == "suspended"


@pytest.mark.parametrize("scheduled", [False, True])
async def test_cancelled_turn_and_sql_wait_for_the_committed_decision(
    threads: _BridgeThreads, provider_records: ProviderRecords, scheduled: bool
) -> None:
    started = Event()
    release = Event()
    requests = []

    def rows(statement: object, parameters: Sequence[object]) -> list[dict[str, Any]]:
        assert statement is STATEMENTS.checkpoint_permit
        requests.append(parameters[3])
        if parameters[3] == "sql":
            started.set()
            assert release.wait(5)
            return [decision("scheduled" if scheduled else "granted")]
        return [stored("next") | {"status": "existing"}]

    executor = Mock()
    executor.rows.side_effect = rows
    core = durability(executor)
    handler = adapt(core, threads)
    async with asyncio.timeout(8):
        sql = asyncio.create_task(handler.checkpoint("sql", unused, permit=PERMIT))
        assert await asyncio.to_thread(started.wait, 5)
        try:
            queued = asyncio.create_task(handler.checkpoint("queued", unused, permit=PERMIT))
            await asyncio.sleep(0)
            queued.cancel()
            with pytest.raises(asyncio.CancelledError):
                await queued
            sql.cancel()
            following = asyncio.create_task(handler.checkpoint("next", unused, permit=PERMIT))
            await asyncio.sleep(0)
            assert not sql.done() and requests == ["sql"]
        finally:
            release.set()
        with pytest.raises(asyncio.CancelledError):
            await sql
        if scheduled:
            with pytest.raises(_DurableWaitSuspension):
                await following
            assert core._arbiter.outcome == "suspended_for_wait"
            assert requests == ["sql"]
        else:
            assert await following == "next"
            assert requests == ["sql", "next"]
    assert core._checkpoint_calls == {}
    assert provider_records.events() == [EVENT] * len(requests)


@pytest.mark.parametrize("shutdown", [False, True])
async def test_abort_the_drain_owner_and_turn_without_cancelling_an_unrelated_callback(
    threads: _BridgeThreads, provider_records: ProviderRecords, shutdown: bool
) -> None:
    entered = asyncio.Event()
    cleaned = asyncio.Event()
    denied = Event()

    async def operation() -> None:
        entered.set()
        try:
            await asyncio.Event().wait()
        finally:
            cleaned.set()

    def rows(statement: object, parameters: Sequence[object]) -> list[dict[str, Any]]:
        assert statement is STATEMENTS.checkpoint_permit
        if parameters[3] == "callback":
            return [decision("granted")]
        assert parameters[3] == "drain" and parameters[-1] is False
        denied.set()
        return [decision("denied")]

    executor = Mock()
    executor.rows.side_effect = rows
    core = durability(executor)
    handler = adapt(core, threads)
    async with asyncio.timeout(8):
        callback = asyncio.create_task(handler.checkpoint("callback", operation, permit=PERMIT))
        await entered.wait()
        drain = asyncio.create_task(handler.checkpoint("drain", unused, permit=PERMIT))
        assert await asyncio.to_thread(denied.wait, 5)
        queued = asyncio.create_task(handler.checkpoint("queued", unused, permit=PERMIT))
        await asyncio.sleep(0)
        if shutdown:
            worker = Worker(ScriptedPool(), _executor=executor)
            worker._active_attempts[(task().id, 1)] = (core._cancellation, core._arbiter)
            worker._abort_handlers_for_shutdown()
            for waiter in (drain, queued):
                with pytest.raises(_WorkerShutdownError):
                    await waiter
        else:
            for waiter in (queued, drain):
                waiter.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await waiter
        assert not callback.done()
        callback.cancel()
        with pytest.raises(asyncio.CancelledError):
            await callback
        assert cleaned.is_set()
    assert core._checkpoint_calls == {}
    assert executor.rows.call_count == 2
    assert provider_records.events() == [EVENT]


@pytest.mark.parametrize("join", [False, True])
async def test_activation_cancellation_breaks_a_nested_wait_or_self_join(
    threads: _BridgeThreads,
    join: bool,
) -> None:
    waiting = Event()

    def rows(_statement: object, parameters: Sequence[object]) -> list[dict[str, Any]]:
        if parameters[3] == "outer":
            return [decision("granted")]
        waiting.set()
        return [decision("denied")]

    executor = Mock()
    executor.rows.side_effect = rows
    core = durability(executor)
    handler = adapt(core, threads)

    async def nested() -> None:
        if join:
            waiting.set()
        await handler.checkpoint("outer" if join else "inner", unused, permit=PERMIT)

    async with asyncio.timeout(8):
        caller = asyncio.create_task(handler.checkpoint("outer", nested, permit=PERMIT))
        assert await asyncio.to_thread(waiting.wait, 5)
        reason = (
            ExecutionTimeoutError(task().id, 1) if join else CancellationRequestedError(task().id)
        )
        core._cancellation._cancel(reason)
        with pytest.raises(type(reason)):
            await caller
    assert core._checkpoint_calls == {}
    assert executor.rows.call_count == (1 if join else 2)


async def test_a_stale_joiner_checks_validation_and_cancellation_before_sharing(
    threads: _BridgeThreads,
) -> None:
    executor = Mock()
    executor.rows.return_value = [decision("granted")]
    core = durability(executor)
    handler = adapt(core, threads)
    entered = asyncio.Event()

    async def operation() -> None:
        entered.set()
        await asyncio.Event().wait()

    async with asyncio.timeout(5):
        caller = asyncio.create_task(handler.checkpoint("same", operation, None, permit=PERMIT))
        await entered.wait()
        core._cancellation._cancel(StaleLeaseError(task().id))
        with pytest.raises(TypeError):
            await handler.checkpoint("same", unused, 1, permit=CheckpointPermit("bad", None))
        with pytest.raises(StaleLeaseError):
            await handler.checkpoint("same", unused, 1, permit=PERMIT)
        caller.cancel()
        with pytest.raises(asyncio.CancelledError):
            await caller
    executor.rows.assert_called_once()
