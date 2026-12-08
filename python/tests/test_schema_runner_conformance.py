"""Run each scenario of ``protocol/v1/schema-runner.json`` through the Python schema runner.

The harness follows the duties in ``protocol/README.md``, section "Schema plan and schema runner
fixture", as ``typescript/core/test/schema-runner-conformance.test.ts`` does. Each scenario gets a
scratch database of its own, and the harness sends the statements of ``scenarioReset`` first.
"""

from __future__ import annotations

import contextlib
import json
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from typing import Any, cast

import psycopg
import pytest
from psycopg.rows import dict_row

from workhorse.schema import install_schema, migrate_schema
from workhorse.schema._runner import (
    SchemaPlan,
    apply_step,
    embedded_schema_plan,
    install,
    install_report,
    migrate,
    migrate_report,
)

REPOSITORY = Path(__file__).parents[2]
FIXTURE: dict[str, Any] = json.loads((REPOSITORY / "protocol/v1/schema-runner.json").read_text())
PLAN = embedded_schema_plan()
ADVISORY_WAIT_SECONDS = 30

Observation = tuple[str, object, object]


def test_the_fixture_names_the_plan_that_the_package_embeds() -> None:
    embedded = REPOSITORY / "python/src/workhorse/schema-plan.json"
    assert FIXTURE["plan"] == "sql/schema-plan.json"
    assert embedded.read_bytes() == (REPOSITORY / FIXTURE["plan"]).read_bytes()


def plan_of_run(fixture_plan_name: str | None) -> SchemaPlan:
    """The schema plan, with each field that the named fixture plan holds in its place."""
    if fixture_plan_name is None:
        return PLAN
    fixture_plan: dict[str, Any] = FIXTURE["plans"][fixture_plan_name]
    chain = (
        "formatVersion",
        "baselineVersion",
        "currentVersion",
        "lastReleaseBelowBaseline",
        "steps",
    )
    assert set(fixture_plan) <= {*chain, "postgres"}, fixture_plan_name
    plan = cast(dict[str, Any], dict(PLAN))
    # The runner checks the format of this plan, so a fixture plan can give a format that the
    # runner does not read.
    for field in chain:
        if field in fixture_plan:
            plan[field] = fixture_plan[field]
    if "postgres" in fixture_plan:
        plan["postgres"] = {
            "minimumMajor": fixture_plan["postgres"]["minimumMajor"],
            "supportQuery": {
                **PLAN["postgres"]["supportQuery"],
                **fixture_plan["postgres"]["supportQuery"],
            },
        }
    return cast(SchemaPlan, plan)


def run_once(database_url: str, run: dict[str, Any]) -> str:
    """One call of the runner on a new connection, as one command makes it.

    A run of the schema plan itself goes through the public functions with the URL. A run of a
    fixture plan goes through the runner functions that the public functions call.
    """
    if "plan" not in run:
        if run["run"] == "install":
            install_schema(database_url)
            return install_report(PLAN)
        result = migrate_schema(database_url, lock_timeout_ms=run.get("lockTimeoutMs"))
        return migrate_report(PLAN, result)
    plan = plan_of_run(run["plan"])
    with psycopg.connect(database_url, autocommit=True) as connection:
        if run["run"] == "install":
            install(connection, plan)
            return install_report(plan)
        return migrate_report(plan, migrate(connection, plan, run.get("lockTimeoutMs")))


def cause_text(error: BaseException) -> str:
    """The message of the cause: the primary message of a PostgreSQL error, as `pg` gives it."""
    cause = error.__cause__
    if isinstance(cause, psycopg.Error) and cause.diag.message_primary is not None:
        return cause.diag.message_primary
    return str(cause)


def observe_run(database_url: str, run: dict[str, Any]) -> Observation:
    """Run once, and observe the report or the error."""
    actual: dict[str, object]
    try:
        actual = {"report": run_once(database_url, run)}
    except Exception as error:
        if "driverError" in run and isinstance(error, psycopg.Error):
            actual = {
                "driverError": {
                    "sqlstate": error.sqlstate,
                    "message": error.diag.message_primary,
                }
            }
        else:
            actual = {"error": str(error)}
            if "causeContains" in run:
                text = cause_text(error)
                actual["cause"] = run["causeContains"] if run["causeContains"] in text else text
    expected: dict[str, object]
    if "driverError" in run:
        expected = {"driverError": run["driverError"]}
    elif "error" not in run:
        expected = {"report": run["report"]}
    else:
        expected = {"error": run["error"]}
        if "causeContains" in run:
            expected["cause"] = run["causeContains"]
    return (f"{run['run']} {run.get('plan', '')}".strip(), actual, expected)


def send(connection: psycopg.Connection[Any], sql: str) -> list[dict[str, Any]]:
    with psycopg.Cursor(connection, row_factory=dict_row) as cursor:
        cursor.execute(sql, prepare=False)
        return cursor.fetchall() if cursor.description is not None else []


class Scenario:
    """The state of one scenario: the scratch database, a connection of the harness, and the
    sessions that ``hold`` opened."""

    def __init__(self, database_url: str, connection: psycopg.Connection[Any]) -> None:
        self.database_url = database_url
        self.connection = connection
        self.sessions: dict[str, psycopg.Connection[Any]] = {}

    def release(self, name: str) -> None:
        session = self.sessions.pop(name)
        try:
            with contextlib.suppress(psycopg.Error):
                session.execute("ROLLBACK")
        finally:
            session.close()

    def perform(self, action: dict[str, Any]) -> list[Observation]:
        if "run" in action:
            return [observe_run(self.database_url, action)]
        if "sql" in action:
            return [self.perform_sql(action)]
        if "installRelease" in action:
            send(self.connection, (REPOSITORY / action["installRelease"]).read_text())
            return []
        if "expectVersion" in action:
            rows = send(self.connection, PLAN["reads"]["schemaVersion"]["sql"])
            return [("expectVersion", rows, [{"version": action["expectVersion"]}])]
        if "applyStep" in action:
            with psycopg.connect(self.database_url, autocommit=True) as connection:
                apply_step(connection, PLAN, action["applyStep"])
            return []
        if "hold" in action:
            session = psycopg.connect(self.database_url, autocommit=True)
            self.sessions[action["hold"]] = session
            for statement in action["statements"]:
                send(session, statement)
            return []
        if "release" in action:
            self.release(action["release"])
            return []
        if "concurrently" in action:
            return self.perform_concurrently(action)
        raise AssertionError(f"unknown action {action}")

    def perform_sql(self, action: dict[str, Any]) -> Observation:
        actual: dict[str, object]
        try:
            rows = send(self.connection, action["sql"])
            actual = {"rows": rows if "rows" in action else None}
        except psycopg.Error as error:
            text = str(error)
            contains = action.get("errorContains")
            actual = {"error": contains if contains is not None and contains in text else text}
        expected: dict[str, object] = (
            {"error": action["errorContains"]}
            if "errorContains" in action
            else {"rows": action.get("rows")}
        )
        return (action["sql"], actual, expected)

    def perform_concurrently(self, action: dict[str, Any]) -> list[Observation]:
        gate = action["releaseWhenWaiting"]
        ended = threading.Event()
        with ThreadPoolExecutor(max_workers=len(action["concurrently"])) as pool:
            runs: list[Future[Observation]] = []
            for run in action["concurrently"]:
                future = pool.submit(observe_run, self.database_url, run)
                future.add_done_callback(lambda _: ended.set())
                runs.append(future)
            # On each path, end the gate and wait for every run, so that no run changes the
            # schema after this scenario ends.
            try:
                self.wait_for_advisory_waiters(gate["waiters"], ended)
            finally:
                self.release(gate["session"])
            return [run.result() for run in runs]

    def wait_for_advisory_waiters(self, waiters: int, ended: threading.Event) -> None:
        """Wait until ``waiters`` sessions wait for an advisory lock, or until a run ended."""
        deadline = time.monotonic() + ADVISORY_WAIT_SECONDS
        while True:
            rows = send(self.connection, FIXTURE["advisoryWaitersQuery"])
            if (rows[0]["waiters"] if rows else 0) >= waiters or ended.is_set():
                return
            if time.monotonic() > deadline:
                raise AssertionError(f"fewer than {waiters} advisory lock waiters")
            time.sleep(0.025)


@pytest.mark.parametrize(
    "scenario", FIXTURE["scenarios"], ids=[scenario["id"] for scenario in FIXTURE["scenarios"]]
)
def test_schema_runner_conformance(database_url: str, scenario: dict[str, Any]) -> None:
    observations: list[Observation] = []
    with psycopg.connect(database_url, autocommit=True) as connection:
        for statement in FIXTURE["scenarioReset"]:
            send(connection, statement)
        state = Scenario(database_url, connection)
        try:
            for action in scenario["actions"]:
                observations.extend(state.perform(action))
                # A later action reads the state that an earlier one left, so stop at the first
                # miss.
                if any(actual != expected for _, actual, expected in observations):
                    break
        finally:
            for name in list(state.sessions):
                state.release(name)
    assert [(action, actual) for action, actual, _ in observations] == [
        (action, expected) for action, _, expected in observations
    ]


def test_every_released_clean_installation_from_the_baseline_has_a_scenario() -> None:
    installed = {
        action["installRelease"]
        for scenario in FIXTURE["scenarios"]
        for action in scenario["actions"]
        if "installRelease" in action
    }
    released = {
        f"sql/releases/{path.name}"
        for path in (REPOSITORY / "sql/releases").glob("*.sql")
        if int(path.name[:4]) >= PLAN["baselineVersion"]
    }
    assert released
    assert installed == released
