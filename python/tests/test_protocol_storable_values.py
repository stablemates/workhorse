"""Workhorse refuses a value that JSON cannot hold before it sends a statement."""

from __future__ import annotations

import pytest

from workhorse import (
    AsyncQueue,
    EnqueueOptions,
    ScheduleDefinition,
    ScheduledTask,
    TaskContractVersion,
    TaskTypeContracts,
)
from workhorse._protocol import serialize_child_request, serialize_schedules
from workhorse.client import Queue
from workhorse.worker import ClaimedTask


def _parent() -> ClaimedTask:
    return ClaimedTask(
        id="00000000-0000-0000-0000-000000000001",
        queue="parents",
        type="parent",
        priority=0,
        payload=None,
        contract_version=None,
        result_max_bytes=0,
        redact_error_details=False,
        trace_context=None,
        attempt=1,
        max_attempts=3,
        retry_policy={},
        deadline_at=None,
        execution_timeout_ms=0,
        attempt_timeout_at=None,
        fence_token=1,
        lease_expires_at=None,
    )


@pytest.mark.parametrize("payload", [float("nan"), {"a": [float("inf")]}, {1: "x"}])
def test_a_child_payload_that_json_cannot_hold_is_refused(payload: object) -> None:
    with pytest.raises(ValueError, match="Payload of task type child"):
        serialize_child_request(_parent(), "child", payload, EnqueueOptions())  # type: ignore[arg-type]


@pytest.mark.parametrize("payload", [float("-inf"), {"nested": {2: True}}])
def test_a_schedule_payload_that_json_cannot_hold_is_refused(payload: object) -> None:
    definition = ScheduleDefinition("nightly", "0 0 * * *", ScheduledTask("report", payload))  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="Payload of task type report"):
        serialize_schedules([definition], "default")


class NoStatements:
    dialect = "psycopg"

    def rows(self, *_arguments: object) -> list[object]:
        raise AssertionError("a refused value must send no statement")


def test_a_contract_schema_that_json_cannot_hold_sends_no_statement() -> None:
    queue = Queue._from_executor(NoStatements())  # type: ignore[arg-type]
    contracts = {
        "report": TaskTypeContracts(
            "v1", {"v1": TaskContractVersion(payload_schema={"maximum": float("nan")})}
        )
    }
    with pytest.raises(ValueError, match="JSON compliant"):
        queue.sync_contracts(contracts)


def test_a_schedule_that_json_cannot_hold_sends_no_statement() -> None:
    queue = Queue._from_executor(NoStatements())  # type: ignore[arg-type]
    definition = ScheduleDefinition(
        "nightly", "0 0 * * *", ScheduledTask("report", {"ratio": float("nan")})
    )
    with pytest.raises(ValueError, match="Payload of task type report"):
        queue.sync_schedules("namespace", [definition])


@pytest.mark.asyncio
async def test_an_async_schedule_that_json_cannot_hold_sends_no_statement() -> None:
    class NoAsyncStatements:
        dialect = "psycopg"

        async def rows(self, *_arguments: object) -> list[object]:
            raise AssertionError("a refused value must send no statement")

    queue = AsyncQueue(NoAsyncStatements())  # type: ignore[arg-type]
    definition = ScheduleDefinition(
        "nightly", "0 0 * * *", ScheduledTask("report", {"ratio": float("inf")})
    )
    with pytest.raises(ValueError, match="Payload of task type report"):
        await queue.sync_schedules("namespace", [definition])
