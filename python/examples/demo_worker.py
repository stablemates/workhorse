"""Serves the Python queues of the hosted dashboard demo at https://demo.workhorse.run, plus the
queue every demo language shares, so the dashboard has live Python work to show.

Documentation: https://workhorse.run/docs/dashboard
"""

from __future__ import annotations

import logging
import os
import socket
import sys
import time
from collections.abc import Mapping
from typing import Any
from uuid import uuid4

from psycopg_pool import ConnectionPool

from workhorse import (
    HandlerContext,
    Json,
    ProtocolCompatibilityError,
    Worker,
    assert_schema_compatible,
    run_worker_process,
)

LANGUAGE_TASK_TYPE = "demo.language-worker"
SHARED_TASK_TYPE = "demo.shared-worker"
PYTHON_QUEUE = "demo-python"
PYTHON_FAST_QUEUE = "demo-python-fast"
SHARED_QUEUE = "demo-shared"
SCHEDULE_NAMESPACE = "workhorse-demo"
FAST_TIER_SCHEDULE_NAMESPACE = "workhorse-demo-fast-tier"
WORKER_CONCURRENCY = 6
DEFAULT_POLL_MS = 15_000
# The demo container has one CPU and starts new workers while the previous one drains, so a
# heartbeat can miss rounds. Eight regular rounds fall before a 90 s lease ends. See DEPLOYMENT.md.
LEASE_MS = 90_000
HEARTBEAT_MS = 10_000
SCHEMA_RETRY_SECONDS = 0.5


def configure_logging() -> None:
    """Show the log records of the demo and of its libraries on the console.

    The demo gives the SDK no OpenTelemetry logger provider. Thus the SDK writes each worker record
    to standard output as one JSON line (ADR 0131), and `logging` writes the other records.
    """
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
        stream=sys.stdout,
        force=True,
    )


def database_url(environment: Mapping[str, str] = os.environ) -> str:
    value = environment.get("DATABASE_URL_PRIMARY")
    if not value:
        raise RuntimeError("DATABASE_URL_PRIMARY is required")
    return value


def waits_for_schema(environment: Mapping[str, str] = os.environ) -> bool:
    """Only the development demo waits for a missing schema; production refuses at once."""
    mode = environment.get("WORKHORSE_DEMO_MODE") or "production"
    if mode not in ("development", "production"):
        raise RuntimeError("WORKHORSE_DEMO_MODE must be either development or production")
    return mode == "development"


def wait_for_schema(pool: ConnectionPool, retry_seconds: float = SCHEMA_RETRY_SECONDS) -> None:
    """Wait while the demo server has not installed the schema yet.

    In development the server installs the schema on first start, so a worker that starts beside
    it can see an empty database. Every other compatibility refusal fails at once.
    """
    logged = False
    while True:
        try:
            with pool.connection() as connection:
                assert_schema_compatible(connection)
            return
        except ProtocolCompatibilityError as error:
            if error.code != "schema-not-installed":
                raise
        if not logged:
            print("Waiting for the demo server to install the Workhorse schema", flush=True)
            logged = True
        time.sleep(retry_seconds)


def language_task(payload: Any, context: HandlerContext) -> dict[str, Json]:
    if not isinstance(payload, dict) or payload.get("language") != "python":
        raise ValueError("Python worker received a task for another language")
    return {"language": "python", "runtime": "python", "attempt": context.task.attempt}


def shared_task(payload: Any, context: HandlerContext) -> dict[str, Json]:
    if not isinstance(payload, dict) or not isinstance(payload.get("source"), str):
        raise ValueError("Shared worker requires a source")
    return {"source": payload["source"], "runtime": "python", "attempt": context.task.attempt}


def worker_name() -> str:
    hostname = "".join(
        character if character.isalnum() or character in ".-_" else "-"
        for character in socket.gethostname()
    )
    return f"demo-python-{hostname or 'unknown-host'}-{os.getpid()}-{str(uuid4())[:8]}"


def build_worker(pool: ConnectionPool, poll_ms: int) -> Worker:
    return (
        Worker(
            pool,
            queues=(PYTHON_QUEUE, SHARED_QUEUE, PYTHON_FAST_QUEUE),
            worker_name=worker_name(),
            concurrency=WORKER_CONCURRENCY,
            poll_ms=poll_ms,
            schedule_namespaces=(SCHEDULE_NAMESPACE, FAST_TIER_SCHEDULE_NAMESPACE),
            maintenance_interval_ms=1_000,
            registry_interval_ms=250,
            lease_ms=LEASE_MS,
            heartbeat_ms=HEARTBEAT_MS,
        )
        .handle(LANGUAGE_TASK_TYPE, language_task)
        .handle(SHARED_TASK_TYPE, shared_task)
    )


def main() -> None:
    configure_logging()
    poll_ms = int(os.environ.get("WORKHORSE_WORKER_POLL_MS", DEFAULT_POLL_MS))
    with ConnectionPool(
        database_url(),
        min_size=WORKER_CONCURRENCY + 3,
        max_size=WORKER_CONCURRENCY + 3,
        kwargs={"autocommit": True},
    ) as pool:
        if waits_for_schema():
            wait_for_schema(pool)
        run_worker_process(build_worker(pool, poll_ms))


if __name__ == "__main__":
    main()
