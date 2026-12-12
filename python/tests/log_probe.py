"""The Python probe of the log format gate (ADR 0131 section 8, ``scripts/log-format-gate.ts``).

The probe runs the gate scenario with no OpenTelemetry logger provider, so the worker writes its
records to standard output. The probe itself writes nothing to standard output.

    WORKHORSE_LOG_PROBE_DATABASE_URL=<test database> \\
        uv run --offline --frozen --project python python python/tests/log_probe.py
"""

from __future__ import annotations

import os
import threading
import time

from psycopg_pool import ConnectionPool

from workhorse import Admin, EnqueueOptions, HandlerContext, Queue, Worker

QUEUE = "log-probe"
WORKER_NAME = "log-probe-worker"
FINAL_STATES = frozenset({"succeeded", "failed", "canceled"})
SETTLE_TIMEOUT_SECONDS = 30.0


class _ProbeFailure(Exception):
    """The application error of the failing handler."""


def _succeed(_payload: object, _context: HandlerContext) -> dict[str, object]:
    return {}


def _fail(_payload: object, _context: HandlerContext) -> None:
    raise _ProbeFailure("log probe failure")


def main() -> None:
    database_url = os.environ.get("WORKHORSE_LOG_PROBE_DATABASE_URL", "")
    if not database_url:
        raise RuntimeError("WORKHORSE_LOG_PROBE_DATABASE_URL is required")
    # The worker reports this maximum as workhorse.worker.pool_max_size.
    with ConnectionPool(
        database_url, min_size=0, max_size=4, kwargs={"autocommit": True}, open=True
    ) as pool:
        with pool.connection() as connection:
            queue = Queue(connection, QUEUE)
            succeed = queue.enqueue("log-probe.succeed", {}, EnqueueOptions(queue=QUEUE))
            fail = queue.enqueue("log-probe.fail", {}, EnqueueOptions(queue=QUEUE, max_attempts=1))

        worker = Worker(pool, queue=QUEUE, concurrency=1, worker_name=WORKER_NAME)
        # The gate turns off only the notification subscription, so the worker runs polling-only.
        # The pool, the heartbeat connection, and each statement stay the real ones.
        worker._start_notification_listener = lambda _hub: None  # type: ignore[method-assign]
        worker.handle("log-probe.succeed", _succeed)
        worker.handle("log-probe.fail", _fail)

        failures: list[BaseException] = []

        def run() -> None:
            try:
                worker.run()
            except BaseException as error:
                failures.append(error)

        running = threading.Thread(target=run, name="log-probe-worker")
        running.start()
        try:
            deadline = time.monotonic() + SETTLE_TIMEOUT_SECONDS
            while True:
                # An Admin record is not a worker record, so these reads write nothing to
                # standard output.
                with pool.connection() as connection:
                    admin = Admin(connection, QUEUE)
                    tasks = [admin.get_task(succeed), admin.get_task(fail)]
                if all(task is not None and task.state in FINAL_STATES for task in tasks):
                    break
                if failures:
                    raise failures[0]
                if not running.is_alive():
                    raise RuntimeError("the worker run ended before the probe tasks settled")
                if time.monotonic() > deadline:
                    raise RuntimeError("the probe tasks did not reach a final state")
                time.sleep(0.05)
        finally:
            worker.stop()
            running.join()
        if failures:
            raise failures[0]


if __name__ == "__main__":
    main()
