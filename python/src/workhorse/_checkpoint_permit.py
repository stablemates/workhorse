"""Send the checkpoint permit statement on the worker's executor."""

from collections.abc import Mapping

from ._compatibility import SyncRowExecutor
from ._fenced_write import fenced_write_rows
from ._statements import STATEMENTS
from .types import ClaimedTask


def checkpoint_permit_rows(
    executor: SyncRowExecutor,
    task: ClaimedTask,
    worker_id: str,
    name: str,
    fingerprint: str | None,
    budget: str,
    cost: int,
    suspend: bool,
) -> list[Mapping[str, object]]:
    return fenced_write_rows(
        executor,
        STATEMENTS.checkpoint_permit,
        (task.id, worker_id, task.fence_token, name, fingerprint, budget, cost, suspend),
    )
