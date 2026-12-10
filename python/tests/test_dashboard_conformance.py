from __future__ import annotations

import io
import json
from collections.abc import Iterable
from time import sleep
from typing import Any, cast

import psycopg
import pytest
from psycopg.rows import dict_row
from test_protocol_conformance import (
    assert_value,
    bind_psycopg,
    execute_step,
    normalize,
    read_json,
    read_pointer,
    resolve,
)

from workhorse.client import Queue
from workhorse.dashboard import DashboardHost, DashboardPrincipal
from workhorse.types import EnqueueOptions

pytestmark = pytest.mark.integration


def test_python_dashboard_read_procedures_match_the_shared_contract(database_url: str) -> None:
    fixture = read_json("dashboard/v1/conformance.json")
    harness = fixture["harness"]
    references: dict[str, Any] = {}
    with psycopg.connect(database_url, row_factory=dict_row, autocommit=True) as connection:
        for step in fixture["scenarios"][0]["seed"]:
            execute_step(connection, "seed", step, references)
        with psycopg.connect(database_url, autocommit=True) as dashboard_connection:

            def set_schedule_paused(input: object, actor: str) -> object:
                value = cast(dict[str, object], input)
                with dashboard_connection.cursor() as cursor:
                    cursor.execute(
                        """SELECT workhorse.set_schedule_paused_v1(
                              %s, %s, %s, %s, %s
                            ) AS paused""",
                        (
                            value["namespace"],
                            value["name"],
                            value["paused"],
                            actor,
                            "Dashboard operator request",
                        ),
                    )
                    row = cursor.fetchone()
                assert row is not None
                return {"paused": row[0]}

            host = DashboardHost(
                dashboard_connection,
                authorize=lambda _: DashboardPrincipal(harness["authenticatedActor"]),
                path=harness["basePath"],
                environment=harness["environment"],
                configured_workers=tuple(harness["configuredWorkers"]),
                maintenance_loops=harness["maintenanceLoops"],
                allowed_hosts=(harness["origin"].removeprefix("http://"),),
                statement_timeout_ms=harness["statementTimeoutMs"],
                enqueue_test=lambda input, _actor: {
                    "taskId": Queue(dashboard_connection, default_queue="conformance-demo").enqueue(
                        f"conformance.demo-{cast(dict[str, object], input)['kind']}",
                        {},
                        EnqueueOptions(
                            priority=cast(int, cast(dict[str, object], input).get("priority", 0))
                        ),
                    )
                },
                set_schedule_paused=set_schedule_paused,
            )
            read_only_host = DashboardHost(
                dashboard_connection,
                authorize=lambda _: DashboardPrincipal(harness["authenticatedActor"]),
                path=harness["basePath"],
                environment=harness["environment"],
                configured_workers=tuple(harness["configuredWorkers"]),
                maintenance_loops=harness["maintenanceLoops"],
                allowed_hosts=(harness["origin"].removeprefix("http://"),),
                statement_timeout_ms=harness["statementTimeoutMs"],
                read_only=True,
            )
            # The writable deployment with the stack redaction option on.
            redacting_host = DashboardHost(
                dashboard_connection,
                authorize=lambda _: DashboardPrincipal(harness["authenticatedActor"]),
                path=harness["basePath"],
                environment=harness["environment"],
                configured_workers=tuple(harness["configuredWorkers"]),
                maintenance_loops=harness["maintenanceLoops"],
                allowed_hosts=(harness["origin"].removeprefix("http://"),),
                statement_timeout_ms=harness["statementTimeoutMs"],
                redact_error_stacks=True,
            )
            hosts = {
                "writable": host,
                "read-only": read_only_host,
                "redact-error-stacks": redacting_host,
            }
            exchanges = fixture["scenarios"][1]["exchanges"]
            for exchange in exchanges:
                status, body = request(host, harness["origin"], exchange, references)
                assert status == exchange["expect"]["status"], (exchange["id"], body)
                assert_value(exchange["expect"]["body"], body, references, exchange["id"])
                for name, pointer in exchange.get("capture", {}).items():
                    references[name] = read_pointer(body, pointer)
            # The scenarios run strictly in order, so a later seed runs after the earlier exchanges.
            for scenario in fixture["scenarios"][2:]:
                for step in scenario.get("seed", []):
                    execute_seed_step(connection, scenario["id"], step, references)
                for exchange in scenario.get("exchanges", []):
                    selected = hosts[exchange.get("mode", "writable")]
                    status, body = request(selected, harness["origin"], exchange, references)
                    assert status == exchange["expect"]["status"], (exchange["id"], body)
                    assert_value(exchange["expect"]["body"], body, references, exchange["id"])
                    for name, pointer in exchange.get("capture", {}).items():
                        references[name] = read_pointer(body, pointer)

            connection.execute(
                """INSERT INTO workhorse.concurrency_policy(
                       queue_name,namespace,max_active,max_active_per_key)
                     VALUES ('conformance-demo','dashboard-test',7,2)
                     ON CONFLICT(queue_name) DO UPDATE SET namespace=excluded.namespace,
                       max_active=excluded.max_active,max_active_per_key=excluded.max_active_per_key"""
            )
            connection.execute(
                """INSERT INTO workhorse.rate_limit_policy(
                       queue_name,namespace,rate_limit,rate_interval_ms,rate_burst,
                       per_key_limit,per_key_interval_ms,per_key_burst)
                     VALUES ('conformance-demo','dashboard-test',10,1000,12,3,2000,4)
                     ON CONFLICT(queue_name) DO UPDATE SET namespace=excluded.namespace,
                       rate_limit=excluded.rate_limit,rate_interval_ms=excluded.rate_interval_ms,
                       rate_burst=excluded.rate_burst,per_key_limit=excluded.per_key_limit,
                       per_key_interval_ms=excluded.per_key_interval_ms,
                       per_key_burst=excluded.per_key_burst"""
            )
            connection.execute(
                """INSERT INTO workhorse.admission_shard(queue_name,shard,tokens,refilled_at)
                     VALUES ('conformance-demo',0,0.5,clock_timestamp()+interval '1 hour')
                     ON CONFLICT(queue_name,shard) DO UPDATE
                       SET tokens=excluded.tokens,refilled_at=excluded.refilled_at"""
            )
            task = connection.execute(
                """SELECT task.id,runtime.current_attempt FROM workhorse.dashboard_task_v1 task
                     JOIN workhorse.dashboard_task_runtime_v1 runtime ON runtime.task_id=task.id
                    WHERE task.queue_name='conformance-demo' ORDER BY task.created_at LIMIT 1"""
            ).fetchone()
            assert task is not None
            connection.execute(
                """INSERT INTO workhorse.task_event(task_id,attempt,event_type,details)
                     VALUES (%s,%s,'batch_dispatched',jsonb_build_object(
                       'batch_id','dashboard-semantic-batch','members',jsonb_build_array(
                         jsonb_build_object('task_id',%s::uuid,'attempt',%s))))""",
                (task["id"], task["current_attempt"], task["id"], task["current_attempt"]),
            )

            sleep(3.1)
            _, queues_body = request(
                host,
                harness["origin"],
                {"procedure": "queues", "request": {"json": None}},
                references,
            )
            queue = next(
                row for row in queues_body["json"]["queues"] if row["queue"] == "conformance-demo"
            )
            assert queue["concurrencyPolicy"]["maxActive"] == 7
            assert queue["concurrencyPolicy"]["maxActivePerKey"] == 2
            assert queue["rateLimitPolicy"]["rate"] == {
                "limit": 10,
                "intervalMs": 1000,
                "burst": 12,
            }
            assert queue["rateLimitPolicy"]["availableTokens"] == 0.5

            _, detail_body = request(
                host,
                harness["origin"],
                {"procedure": "taskDetail", "request": {"json": {"id": str(task["id"])}}},
                references,
            )
            detail = detail_body["json"]
            assert detail["concurrencyPolicy"]["maxActive"] == 7
            assert detail["batchExecutions"][0]["id"] == "dashboard-semantic-batch"

            connection.execute(
                """WITH task AS (
                       INSERT INTO workhorse.task(queue_name,task_type,payload,max_attempts)
                       VALUES ('conformance-demo','conformance.retry-summary','{}',3) RETURNING id
                     ) INSERT INTO workhorse.task_runtime(
                       task_id,queue_name,state,current_attempt,run_at)
                     SELECT id,'conformance-demo','scheduled',2,
                       clock_timestamp()+interval '30 seconds' FROM task"""
            )
            system_status, system_body = request(
                host,
                harness["origin"],
                {"procedure": "system", "request": {"json": {"window": "1h"}}},
                references,
            )
            assert system_status == 200, system_body
            system = system_body["json"]
            assert system["retryStorm"]["buckets"][0]["count"] >= 1
            assert system["retryStorm"]["topTypes"][0]["count"] >= 1


def execute_seed_step(
    connection: psycopg.Connection[dict[str, Any]],
    scenario: str,
    step: dict[str, Any],
    references: dict[str, Any],
) -> None:
    """Run one seed step. A statement such as DO returns no result, which counts as no rows."""
    sql, bound = bind_psycopg(
        step["sql"], [resolve(value, references) for value in step.get("parameters", [])]
    )
    cursor = connection.execute(sql, bound)
    rows = normalize(cursor.fetchall()) if cursor.description is not None else []
    assert_value(
        step.get("expect", {}).get("rows", []), rows, references, f"{scenario}/{step['id']}"
    )
    for name, pointer in step.get("capture", {}).items():
        references[name] = read_pointer(rows, pointer)


def request(
    host: DashboardHost,
    origin: str,
    exchange: dict[str, Any],
    references: dict[str, Any],
) -> tuple[int, Any]:
    # requestText is the exact body, for a number that a Python value cannot keep, such as 1e400.
    payload = (
        exchange["requestText"].encode()
        if "requestText" in exchange
        else json.dumps(resolve(exchange["request"], references)).encode()
    )
    origin_mode = exchange.get("origin", "same")
    request_origin = origin if origin_mode == "same" else "http://attacker.conformance.test"
    environ: dict[str, object] = {
        "REQUEST_METHOD": exchange.get("method", "POST"),
        "PATH_INFO": f"/workhorse/rpc/dashboard/{exchange['procedure']}",
        "wsgi.url_scheme": "http",
        "HTTP_HOST": (
            "attacker.conformance.test"
            if exchange.get("host") == "foreign"
            else origin.removeprefix("http://")
        ),
        "CONTENT_LENGTH": str(len(payload)),
        "CONTENT_TYPE": "application/json",
        "wsgi.input": io.BytesIO(payload),
    }
    if origin_mode != "none":
        environ["HTTP_ORIGIN"] = request_origin
    captured: dict[str, object] = {}

    def start_response(status: str, _headers: list[tuple[str, str]]) -> None:
        captured["status"] = int(status.split(maxsplit=1)[0])

    response = b"".join(cast(Iterable[bytes], host(environ, start_response)))
    return cast(int, captured["status"]), json.loads(response)
