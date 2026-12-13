//! The schema runner fixture, `protocol/v1/schema-runner.json`, through `crate::schema`.
//!
//! A run can name a fixture plan, and only the crate can give a plan to its runner, so this test
//! compiles into the crate. It follows the harness duties of the section "Schema plan and schema
//! runner fixture" of `protocol/README.md`. Before each scenario it sends each statement of
//! `scenarioReset`. Each `run` uses a new connection, as one CLI process does. The scenarios run in
//! one scratch database that no other test uses, because each scenario drops the `workhorse`
//! schema.

use std::collections::HashMap;
use std::time::{Duration, Instant};

use serde_json::{json, Map, Value};
use tokio_postgres::types::{FromSql, Type};
use tokio_postgres::{Client, Row};

use crate::schema::{
    embedded_plan_for_tests, install_with, migrate_url_with, migrate_with, SchemaError,
    SchemaErrorKind,
};

use super::conformance::database::{describe, repository};
use super::support::{scratch_database, scratch_url};

/// The fields that a fixture plan can replace, as the procedure states.
const FIXTURE_PLAN_FIELDS: &[&str] = &[
    "formatVersion",
    "baselineVersion",
    "currentVersion",
    "lastReleaseBelowBaseline",
    "steps",
    "postgres",
];
/// How long a `concurrently` action waits for the advisory lock waiters.
const WAITER_DEADLINE: Duration = Duration::from_secs(30);

fn read_json(relative: &str) -> Value {
    let path = repository().join(relative);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("parse {}: {error}", path.display()))
}

/// The plan of one run: the schema plan, with each field that the fixture plan holds in its place.
fn plan_of_run(plan: &Value, fixture: &Value, run: &Value) -> Value {
    let Some(name) = run["plan"].as_str() else { return plan.clone() };
    let fixture_plan = fixture["plans"][name]
        .as_object()
        .unwrap_or_else(|| panic!("the fixture has no plan {name}"));
    let mut merged = plan.clone();
    for (field, value) in fixture_plan {
        assert!(FIXTURE_PLAN_FIELDS.contains(&field.as_str()), "plan {name} holds {field}");
        if field == "postgres" {
            merged["postgres"]["minimumMajor"] = value["minimumMajor"].clone();
            for (key, query) in value["supportQuery"].as_object().expect("supportQuery") {
                merged["postgres"]["supportQuery"][key] = query.clone();
            }
        } else {
            merged[field] = value.clone();
        }
    }
    merged
}

/// A value of a column that the fixture compares only as null, for example a `regclass`.
struct Present;

impl<'a> FromSql<'a> for Present {
    fn from_sql(_: &Type, _: &'a [u8]) -> Result<Self, Box<dyn std::error::Error + Sync + Send>> {
        Ok(Self)
    }

    fn accepts(_: &Type) -> bool {
        true
    }
}

/// Each row as a JSON object, with the column types that the fixture uses.
fn rows_json(rows: &[Row]) -> Result<Value, String> {
    let mut list = Vec::new();
    for row in rows {
        let mut object = Map::new();
        for (index, column) in row.columns().iter().enumerate() {
            let failed =
                |error: tokio_postgres::Error| format!("decode {}: {error}", column.name());
            let value = match *column.type_() {
                Type::BOOL => row.try_get::<_, Option<bool>>(index).map_err(failed)?.into(),
                Type::INT2 => row.try_get::<_, Option<i16>>(index).map_err(failed)?.into(),
                Type::INT4 => row.try_get::<_, Option<i32>>(index).map_err(failed)?.into(),
                Type::INT8 => row.try_get::<_, Option<i64>>(index).map_err(failed)?.into(),
                Type::TEXT | Type::VARCHAR | Type::NAME => {
                    row.try_get::<_, Option<String>>(index).map_err(failed)?.into()
                }
                ref other => match row.try_get::<_, Option<Present>>(index).map_err(failed)? {
                    None => Value::Null,
                    Some(_) => {
                        return Err(format!("cannot decode a {other} value of {}", column.name()))
                    }
                },
            };
            object.insert(column.name().to_owned(), value);
        }
        list.push(Value::Object(object));
    }
    Ok(Value::Array(list))
}

/// What one action observed, and what the fixture expects of it.
struct Observation {
    action: String,
    actual: Value,
    expected: Value,
}

/// The text of the cause of a runner error: the primary message of a PostgreSQL error.
fn cause_text(error: &SchemaError) -> String {
    let Some(source) = std::error::Error::source(error) else { return "<no cause>".to_owned() };
    match source.downcast_ref::<tokio_postgres::Error>() {
        Some(driver) => {
            driver.as_db_error().map_or_else(|| driver.to_string(), |db| db.message().to_owned())
        }
        None => source.to_string(),
    }
}

/// Call the runner under test once, on a new connection, and observe its report or its error.
async fn observe_run(url: String, plan: Value, run: Value) -> Observation {
    let (client, connection) =
        tokio_postgres::connect(&url, tokio_postgres::NoTls).await.expect("connect a run");
    tokio::spawn(connection);
    let lock_timeout_ms = run["lockTimeoutMs"].as_u64();
    let outcome = match run["run"].as_str() {
        Some("install") => install_with(&client, &plan).await.map(|report| report.to_string()),
        Some("migrate") => {
            migrate_with(&client, &plan, lock_timeout_ms).await.map(|report| report.to_string())
        }
        other => panic!("unknown run {other:?}"),
    };
    drop(client);
    let actual = match outcome {
        Ok(report) => json!({ "report": report }),
        Err(error) if !run["driverError"].is_null() => {
            let driver = (error.kind() == SchemaErrorKind::Database)
                .then(|| error.database_error())
                .flatten()
                .and_then(tokio_postgres::Error::as_db_error);
            match driver {
                Some(db) => {
                    json!({ "driverError": { "sqlstate": db.code().code(), "message": db.message() } })
                }
                None => json!({ "driverError": { "sqlstate": null, "message": error.message() } }),
            }
        }
        Err(error) => {
            let mut actual = json!({ "error": error.message() });
            if let Some(contains) = run["causeContains"].as_str() {
                let cause = cause_text(&error);
                actual["cause"] =
                    Value::from(if cause.contains(contains) { contains.to_owned() } else { cause });
            }
            actual
        }
    };
    let expected = if !run["driverError"].is_null() {
        json!({ "driverError": run["driverError"] })
    } else if let Some(error) = run["error"].as_str() {
        let mut expected = json!({ "error": error });
        if let Some(contains) = run["causeContains"].as_str() {
            expected["cause"] = Value::from(contains);
        }
        expected
    } else {
        json!({ "report": run["report"] })
    };
    let action =
        format!("{} {}", run["run"].as_str().unwrap_or(""), run["plan"].as_str().unwrap_or(""));
    Observation { action: action.trim().to_owned(), actual, expected }
}

async fn connect(url: &str) -> Client {
    let (client, connection) =
        tokio_postgres::connect(url, tokio_postgres::NoTls).await.expect("connect");
    tokio::spawn(connection);
    client
}

async fn release(sessions: &mut HashMap<String, Client>, name: &str) {
    let client = sessions.remove(name).unwrap_or_else(|| panic!("no session {name}"));
    let _ = client.batch_execute("ROLLBACK").await;
}

struct Harness {
    url: String,
    admin: Client,
    plan: Value,
    fixture: Value,
}

impl Harness {
    /// Do one action, and give what it observed.
    async fn perform(
        &self,
        sessions: &mut HashMap<String, Client>,
        action: &Value,
    ) -> Result<Vec<Observation>, String> {
        if action.get("run").is_some() {
            let plan = plan_of_run(&self.plan, &self.fixture, action);
            return Ok(vec![observe_run(self.url.clone(), plan, action.clone()).await]);
        }
        if let Some(sql) = action["sql"].as_str() {
            let outcome = if action.get("rows").is_some() {
                match self.admin.query(sql, &[]).await {
                    Ok(rows) => Ok(rows_json(&rows)?),
                    Err(error) => Err(describe(&error)),
                }
            } else {
                self.admin
                    .batch_execute(sql)
                    .await
                    .map(|()| Value::Null)
                    .map_err(|error| describe(&error))
            };
            let actual = match outcome {
                Ok(rows) => json!({ "rows": rows }),
                Err(error) => match action["errorContains"].as_str() {
                    Some(contains) if error.contains(contains) => json!({ "error": contains }),
                    _ => json!({ "error": error }),
                },
            };
            let expected = match action["errorContains"].as_str() {
                Some(contains) => json!({ "error": contains }),
                None => json!({ "rows": action.get("rows").cloned().unwrap_or(Value::Null) }),
            };
            return Ok(vec![Observation { action: sql.to_owned(), actual, expected }]);
        }
        if let Some(file) = action["installRelease"].as_str() {
            let script = std::fs::read_to_string(repository().join(file))
                .map_err(|error| format!("read {file}: {error}"))?;
            self.admin
                .batch_execute(&script)
                .await
                .map_err(|error| format!("install {file}: {}", describe(&error)))?;
            return Ok(Vec::new());
        }
        if let Some(version) = action["expectVersion"].as_i64() {
            let sql = self.plan["reads"]["schemaVersion"]["sql"].as_str().expect("schemaVersion");
            let actual = match self.admin.query(sql, &[]).await {
                Ok(rows) => rows_json(&rows)?,
                Err(error) => json!({ "error": describe(&error) }),
            };
            return Ok(vec![Observation {
                action: "expectVersion".to_owned(),
                actual,
                expected: json!([{ "version": version }]),
            }]);
        }
        if let Some(from) = action["applyStep"].as_i64() {
            // As `workhorse schema contract --yes` sends a step: each query, with the default lock
            // timeout in place of the placeholder.
            let step = self.plan["steps"]
                .as_array()
                .expect("steps")
                .iter()
                .find(|step| step["fromVersion"].as_i64() == Some(from))
                .ok_or_else(|| format!("the plan has no step from version {from}"))?;
            let placeholder =
                self.plan["migrate"]["lockTimeout"]["placeholder"].as_str().expect("placeholder");
            let default_ms = self.plan["migrate"]["lockTimeout"]["defaultMs"].to_string();
            let client = connect(&self.url).await;
            for query in step["queries"].as_array().expect("queries") {
                let sql = query.as_str().expect("query").replace(placeholder, &default_ms);
                client
                    .batch_execute(&sql)
                    .await
                    .map_err(|error| format!("applyStep {from}: {}", describe(&error)))?;
            }
            return Ok(Vec::new());
        }
        if let Some(name) = action["hold"].as_str() {
            let client = connect(&self.url).await;
            for statement in action["statements"].as_array().expect("statements") {
                client
                    .batch_execute(statement.as_str().expect("statement"))
                    .await
                    .map_err(|error| format!("hold {name}: {}", describe(&error)))?;
            }
            sessions.insert(name.to_owned(), client);
            return Ok(Vec::new());
        }
        if let Some(name) = action["release"].as_str() {
            release(sessions, name).await;
            return Ok(Vec::new());
        }
        let runs =
            action["concurrently"].as_array().ok_or_else(|| format!("unknown action {action}"))?;
        let gate = &action["releaseWhenWaiting"];
        let waiters = gate["waiters"].as_i64().expect("waiters");
        let handles: Vec<_> = runs
            .iter()
            .map(|run| {
                let plan = plan_of_run(&self.plan, &self.fixture, run);
                tokio::spawn(observe_run(self.url.clone(), plan, run.clone()))
            })
            .collect();
        // Wait until the runs wait for the advisory lock, or until a run ended first, because that
        // run cannot wait any more. On each path, end the gate and wait for every run, so that no
        // run changes the schema after this scenario ends.
        let deadline = Instant::now() + WAITER_DEADLINE;
        let query = self.fixture["advisoryWaitersQuery"].as_str().expect("advisoryWaitersQuery");
        let waited = loop {
            let found: i32 = match self.admin.query_one(query, &[]).await {
                Ok(row) => row.get("waiters"),
                Err(error) => break Err(describe(&error)),
            };
            if i64::from(found) >= waiters
                || handles.iter().any(tokio::task::JoinHandle::is_finished)
            {
                break Ok(());
            }
            if Instant::now() > deadline {
                break Err(format!("fewer than {waiters} advisory lock waiters"));
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        };
        release(sessions, gate["session"].as_str().expect("session")).await;
        let mut observations = Vec::new();
        for handle in handles {
            observations
                .push(handle.await.map_err(|error| format!("a concurrent run panicked: {error}"))?);
        }
        waited?;
        Ok(observations)
    }

    /// Run one scenario, and give the first miss.
    async fn scenario(&self, scenario: &Value) -> Result<(), String> {
        for statement in self.fixture["scenarioReset"].as_array().expect("scenarioReset") {
            self.admin
                .batch_execute(statement.as_str().expect("statement"))
                .await
                .map_err(|error| format!("scenarioReset: {}", describe(&error)))?;
        }
        let mut sessions = HashMap::new();
        let mut outcome = Ok(());
        // A later action reads the state that an earlier one left, so stop at the first miss.
        'actions: for action in scenario["actions"].as_array().expect("actions") {
            match self.perform(&mut sessions, action).await {
                Ok(observations) => {
                    for observation in observations {
                        if observation.actual != observation.expected {
                            outcome = Err(format!(
                                "{}: expected {}, observed {}",
                                observation.action, observation.expected, observation.actual
                            ));
                            break 'actions;
                        }
                    }
                }
                Err(error) => {
                    outcome = Err(error);
                    break;
                }
            }
        }
        let names: Vec<String> = sessions.keys().cloned().collect();
        for name in names {
            release(&mut sessions, &name).await;
        }
        outcome
    }
}

#[tokio::test]
async fn each_schema_runner_scenario_gives_the_fixture_outcome() {
    let Some(database) = scratch_database("schema_runner_conformance").await else { return };
    let fixture = read_json("protocol/v1/schema-runner.json");
    let plan = embedded_plan_for_tests();
    // The runner embeds the plan that the fixture names, byte for byte.
    let named = fixture["plan"].as_str().expect("plan");
    assert_eq!(
        std::fs::read(repository().join(named)).expect("read the schema plan"),
        include_bytes!("../../schema/schema-plan.json"),
        "rust/schema/schema-plan.json differs from {named}; run pnpm sql-catalogues:generate"
    );
    let harness =
        Harness { url: database.url().to_owned(), admin: database.connect().await, plan, fixture };
    let scenarios = harness.fixture["scenarios"].as_array().expect("scenarios").clone();
    assert!(!scenarios.is_empty());
    let mut misses = Vec::new();
    for scenario in &scenarios {
        let id = scenario["id"].as_str().expect("id");
        match harness.scenario(scenario).await {
            Ok(()) => eprintln!("[schema runner] PASS {id}"),
            Err(miss) => {
                eprintln!("[schema runner] FAIL {id}: {miss}");
                misses.push(format!("{id}: {miss}"));
            }
        }
    }
    eprintln!(
        "[schema runner] {} of {} scenarios passed",
        scenarios.len() - misses.len(),
        scenarios.len()
    );
    assert!(misses.is_empty(), "schema runner scenarios failed:\n{}", misses.join("\n"));
}

#[test]
fn each_fixture_plan_holds_only_the_fields_that_a_fixture_plan_replaces() {
    let fixture = read_json("protocol/v1/schema-runner.json");
    for (name, plan) in fixture["plans"].as_object().expect("plans") {
        let extra: Vec<&String> = plan
            .as_object()
            .expect("plan")
            .keys()
            .filter(|field| !FIXTURE_PLAN_FIELDS.contains(&field.as_str()))
            .collect();
        assert!(extra.is_empty(), "plan {name} holds {extra:?}");
    }
}

#[tokio::test]
async fn a_failed_install_leaves_the_connection_of_the_caller_usable() {
    let Some(database) = scratch_database("schema_runner_install_rollback").await else { return };
    let client = database.connect().await;
    // In a read-only session, the install script fails after its own BEGIN.
    client
        .batch_execute("DROP SCHEMA workhorse CASCADE; SET default_transaction_read_only = on")
        .await
        .expect("prepare a read-only session");
    let error = crate::schema::install(&client).await.expect_err("a read-only session refuses");
    assert_eq!(error.kind(), SchemaErrorKind::Database);
    let state = error.database_error().and_then(tokio_postgres::Error::code);
    assert_eq!(state.map(|state| state.code()), Some("25006"));
    let row = client.query_one("SELECT 1 AS one", &[]).await.expect("the connection is usable");
    assert_eq!(row.get::<_, i32>("one"), 1);
}

#[tokio::test]
async fn a_client_inside_a_transaction_is_refused_and_keeps_its_transaction() {
    let Some(database) = scratch_database("schema_runner_transaction").await else { return };
    let client = database.connect().await;
    let exists = |sql: &'static str| {
        let client = &client;
        async move { client.query_one(sql, &[]).await.expect("read").get::<_, bool>(0) }
    };
    // In one simple query, a statement before BEGIN joins the transaction, so drop first.
    client.batch_execute("DROP SCHEMA workhorse CASCADE").await.expect("drop the schema");
    client
        .batch_execute("BEGIN; CREATE TABLE public.caller_change (id integer)")
        .await
        .expect("open a transaction of the caller");
    let error = crate::schema::install(&client).await.expect_err("install refuses");
    assert_eq!(error.kind(), SchemaErrorKind::ConnectionInTransaction);
    let error = crate::schema::migrate(&client, crate::schema::MigrateOptions::default())
        .await
        .expect_err("migrate refuses");
    assert_eq!(error.kind(), SchemaErrorKind::ConnectionInTransaction);
    // The transaction of the caller is as it was, and the probe left no savepoint in it.
    assert!(exists("SELECT to_regclass('public.caller_change') IS NOT NULL").await);
    let savepoint = client
        .batch_execute("ROLLBACK TO SAVEPOINT workhorse_schema_probe")
        .await
        .expect_err("the probe released its savepoint");
    assert_eq!(savepoint.code().map(|code| code.code()), Some("3B001"));
    client.batch_execute("ROLLBACK").await.expect("end the transaction of the caller");
    // The install did not commit the work of the caller, and it did not install the schema.
    assert!(!exists("SELECT to_regclass('public.caller_change') IS NOT NULL").await);
    assert!(!exists("SELECT to_regnamespace('workhorse') IS NOT NULL").await);
    // A failed transaction of the caller is refused too.
    client.batch_execute("BEGIN").await.expect("begin");
    client.batch_execute("SELECT 1 / 0").await.expect_err("fail the transaction");
    let error = crate::schema::install(&client).await.expect_err("install refuses");
    assert_eq!(error.kind(), SchemaErrorKind::ConnectionInTransaction);
    client.batch_execute("ROLLBACK").await.expect("end the failed transaction");
    // Outside a transaction the probe lets the run continue.
    let report = crate::schema::install(&client).await.expect("install");
    assert!(report.message().starts_with("Installed Workhorse schema v"), "{report}");
}

/// Poll `sql`, which gives one integer, until `done` accepts it.
async fn wait_until(client: &Client, sql: &str, done: impl Fn(i32) -> bool) -> i32 {
    let deadline = Instant::now() + WAITER_DEADLINE;
    loop {
        let value: i32 = client.query_one(sql, &[]).await.expect("poll").get(0);
        if done(value) || Instant::now() > deadline {
            return value;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test]
async fn a_cancelled_run_on_a_dedicated_connection_leaves_no_session() {
    let Some(database) = scratch_database("schema_runner_cancel").await else { return };
    let fixture = read_json("protocol/v1/schema-runner.json");
    let plan = plan_of_run(&embedded_plan_for_tests(), &fixture, &json!({ "plan": "lock-probe" }));
    let admin = database.connect().await;
    let blocker = database.connect().await;
    let blocker_pid: i32 = blocker.query_one("SELECT pg_backend_pid()", &[]).await.unwrap().get(0);
    blocker
        .batch_execute("BEGIN; SELECT version FROM workhorse.protocol_version")
        .await
        .expect("hold a lock on protocol_version");
    // With no lock timeout, the step waits for the table lock until the blocker ends.
    let url = database.url().to_owned();
    let run_plan = plan.clone();
    let run =
        tokio::spawn(async move { migrate_url_with(&url, &run_plan, Some(0), &mut || {}).await });
    let waiting =
        "SELECT count(*)::integer FROM pg_locks WHERE locktype = 'relation' AND NOT granted \
                   AND database = (SELECT oid FROM pg_database WHERE datname = current_database())";
    assert_eq!(wait_until(&admin, waiting, |count| count >= 1).await, 1, "the step waits");
    run.abort();
    assert!(run.await.expect_err("the run is cancelled").is_cancelled());
    // The runner cancels the query and closes the connection, so PostgreSQL ends the session of
    // the cancelled run. The blocker still holds its lock, so a session that only lost its socket
    // would still wait here.
    let others = format!(
        "SELECT count(*)::integer FROM pg_stat_activity WHERE datname = current_database() \
         AND pid NOT IN (pg_backend_pid(), {blocker_pid})"
    );
    let remaining = wait_until(&admin, &others, |count| count == 0).await;
    let still_waiting = wait_until(&admin, waiting, |_| true).await;
    let held = format!(
        "SELECT count(*)::integer FROM pg_locks WHERE pid = {blocker_pid} AND granted \
         AND relation = 'workhorse.protocol_version'::regclass"
    );
    let blocker_holds = wait_until(&admin, &held, |_| true).await;
    blocker.batch_execute("ROLLBACK").await.expect("end the blocker");
    assert_eq!(
        (remaining, still_waiting),
        (0, 0),
        "the cancelled session stays while the blocker holds its lock"
    );
    assert!(blocker_holds >= 1, "the blocker held its lock during the check");
    // The step committed as a whole or not at all, so the next run finishes it.
    let report =
        migrate_url_with(database.url(), &plan, Some(0), &mut || {}).await.expect("the rerun");
    assert_eq!(json!(report.finished_version), plan["currentVersion"]);
    let probe = "SELECT count(*)::integer FROM pg_attribute WHERE attrelid = \
                 'workhorse.protocol_version'::regclass AND attname = 'schema_runner_probe'";
    assert_eq!(wait_until(&admin, probe, |_| true).await, 1);
}

#[test]
fn the_scratch_url_names_the_scratch_database_whatever_names_the_source() {
    for (source, expected) in [
        ("postgres://u:p@localhost:5432/real_test", "postgres://u:p@localhost:5432/scratch"),
        (
            "postgres://u@localhost/real_test?dbname=real_test&sslmode=disable",
            "postgres://u@localhost/scratch?sslmode=disable",
        ),
        ("postgresql://u@localhost?dbname=real_test", "postgresql://u@localhost/scratch"),
        ("host=localhost dbname=real_test", "host=localhost dbname=real_test dbname='scratch'"),
    ] {
        assert_eq!(scratch_url(source, "scratch"), expected, "{source}");
    }
}
