//! The Rust demo worker against a real PostgreSQL schema, one scratch database per test.
#[path = "../../tests/support/mod.rs"]
mod support;

use std::time::Duration;

use serde_json::{json, Value};
use support::{scratch_database, ScratchDatabase};
use tokio::sync::oneshot;
use tokio_postgres::Client;
use uuid::Uuid;
use workhorse::{Admin, AdminAudit, EnqueueOptions, Queue, QueueTier, TaskState};
use workhorse_demo_worker::{
    build_worker, connection_pool, wait_for_schema, waits_for_schema, LANGUAGE_TASK_TYPE,
    RUST_FAST_QUEUE, RUST_QUEUE, SHARED_QUEUE, SHARED_TASK_TYPE,
};

const WAIT: Duration = Duration::from_secs(15);

fn on(queue: &str) -> EnqueueOptions {
    {
        let mut enqueue_options = EnqueueOptions::default();
        enqueue_options.queue = Some(queue.into());
        enqueue_options
    }
}

async fn enqueue(queue: &Queue<Client>, task_type: &str, payload: Value, on_queue: &str) -> Uuid {
    queue.enqueue(task_type, &payload, on(on_queue)).await.unwrap().task_id
}

async fn full_result(admin: &Admin<Client>, task: Uuid) -> Value {
    tokio::time::timeout(WAIT, async {
        loop {
            let found = admin.get_task(task).await.unwrap().expect("task exists");
            if found.state == TaskState::Succeeded {
                return found.result.expect("a succeeded task has a result");
            }
            assert_ne!(found.state, TaskState::Failed, "task {task} failed");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("task {task} never succeeded"))
}

async fn fast_outcome(database: &ScratchDatabase, task: Uuid) -> (String, Value) {
    let client = database.connect().await;
    tokio::time::timeout(WAIT, async {
        loop {
            let row = client
                .query_opt(
                    "SELECT state, result FROM workhorse.fast_task_outcome WHERE task_id = $1",
                    &[&task],
                )
                .await
                .unwrap();
            if let Some(row) = row {
                return (row.get(0), row.get(1));
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("fast task {task} never settled"))
}

#[tokio::test]
async fn the_rust_demo_worker_completes_tasks_on_its_full_and_fast_queues() {
    let Some(database) = scratch_database("rust_demo_worker").await else { return };
    let admin = Admin::connect(database.url()).await.unwrap();
    let audit = AdminAudit {
        actor: "workhorse-demo-seed".into(),
        reason: "test".into(),
        request_id: "rust-demo-worker".into(),
    };
    admin.set_queue_tier(RUST_FAST_QUEUE, QueueTier::Fast, &audit).await.unwrap();

    let queue = Queue::connect(database.url(), RUST_QUEUE).await.unwrap();
    let language =
        enqueue(&queue, LANGUAGE_TASK_TYPE, json!({"language": "rust"}), RUST_QUEUE).await;
    let shared = enqueue(&queue, SHARED_TASK_TYPE, json!({"source": "test"}), SHARED_QUEUE).await;
    let fast =
        enqueue(&queue, LANGUAGE_TASK_TYPE, json!({"language": "rust"}), RUST_FAST_QUEUE).await;
    let foreign = queue
        .enqueue(LANGUAGE_TASK_TYPE, &json!({"language": "go"}), {
            let mut enqueue_options = EnqueueOptions::default();
            enqueue_options.queue = Some(RUST_QUEUE.into());
            enqueue_options.max_attempts = 1;
            enqueue_options
        })
        .await
        .unwrap()
        .task_id;

    let worker = build_worker(
        connection_pool(database.url()).unwrap(),
        format!("demo-rust-test-{}", Uuid::new_v4()),
        Some(Duration::from_millis(20)),
        None,
    )
    .unwrap();
    let (stop, stopped) = oneshot::channel::<()>();
    let running = tokio::spawn(async move {
        worker
            .run(async move {
                let _ = stopped.await;
            })
            .await
    });

    assert_eq!(
        full_result(&admin, language).await,
        json!({"language": "rust", "runtime": "rust", "attempt": 1})
    );
    assert_eq!(
        full_result(&admin, shared).await,
        json!({"source": "test", "runtime": "rust", "attempt": 1})
    );
    assert_eq!(
        fast_outcome(&database, fast).await,
        ("succeeded".into(), json!({"language": "rust", "runtime": "rust", "attempt": 1}))
    );
    tokio::time::timeout(WAIT, async {
        while admin.get_task(foreign).await.unwrap().unwrap().state != TaskState::Failed {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("a task for another language fails");

    stop.send(()).unwrap();
    tokio::time::timeout(WAIT, running).await.unwrap().unwrap().unwrap();
}

#[tokio::test]
async fn the_rust_demo_worker_waits_for_a_missing_schema_until_shutdown() {
    let Some(database) = scratch_database("rust_demo_worker_schema").await else { return };
    let pool = connection_pool(database.url()).unwrap();
    assert!(wait_for_schema(&pool, std::future::pending()).await.unwrap());

    database.connect().await.batch_execute("DROP SCHEMA workhorse CASCADE").await.unwrap();
    let (stop, stopped) = oneshot::channel::<()>();
    let waiting = tokio::spawn({
        let pool = pool.clone();
        async move {
            wait_for_schema(&pool, async move {
                let _ = stopped.await;
            })
            .await
        }
    });
    tokio::time::sleep(Duration::from_millis(1_200)).await;
    assert!(!waiting.is_finished(), "the worker stopped waiting for a missing schema");
    stop.send(()).unwrap();
    assert!(!tokio::time::timeout(WAIT, waiting).await.unwrap().unwrap().unwrap());
}

#[test]
fn only_the_development_demo_waits_for_the_schema() {
    assert!(waits_for_schema(Some("development")).unwrap());
    assert!(!waits_for_schema(Some("production")).unwrap());
    assert!(!waits_for_schema(None).unwrap());
    assert!(waits_for_schema(Some("staging")).is_err());
}

/// The demo installs no `tracing` subscriber, so the worker writes each record to standard output
/// as one JSON line (ADR 0131). The test runs the demo binary, because a subscriber is process state.
#[tokio::test]
async fn the_rust_demo_worker_writes_its_records_to_standard_output() {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    let Some(database) = scratch_database("rust_demo_worker_stdout").await else { return };
    let mut child = Command::new(env!("CARGO_BIN_EXE_workhorse-rust-demo-worker"))
        .env("DATABASE_URL_PRIMARY", database.url())
        .env("WORKHORSE_DEMO_MODE", "production")
        .env("WORKHORSE_LOG_LEVEL", "debug")
        .env("OTEL_SERVICE_NAME", "workhorse-demo-worker-rust")
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let stdout = child.stdout.take().unwrap();
    let pid = child.id().to_string();
    let reader = std::thread::spawn(move || {
        let mut records = Vec::new();
        for line in BufReader::new(stdout).lines() {
            let line = line.unwrap();
            if !line.starts_with('{') {
                continue;
            }
            let record: Value = serde_json::from_str(&line).unwrap();
            let started = record["eventName"] == "workhorse.worker.started";
            records.push(record);
            if started {
                Command::new("kill").args(["-TERM", &pid]).status().unwrap();
            }
        }
        records
    });
    // If the worker writes no `workhorse.worker.started`, nothing sends SIGTERM. The wait then kills
    // the worker, so its standard output closes and the reader thread ends.
    let status = wait_or_kill(&mut child, Duration::from_secs(60)).await;
    let records = reader.join().unwrap();
    let status = status.unwrap_or_else(|| panic!("the demo worker did not stop: {records:?}"));
    assert!(status.success(), "{status}");
    let events: Vec<&str> =
        records.iter().filter_map(|record| record["eventName"].as_str()).collect();
    assert_eq!(events.iter().filter(|event| **event == "workhorse.handler.registered").count(), 2);
    assert!(events.contains(&"workhorse.worker.started"), "{events:?}");
    for record in &records {
        assert_eq!(record["scope"], json!({"name": "workhorse"}));
        assert_eq!(record["resource"]["service.name"], "workhorse-demo-worker-rust");
    }
}

/// Waits for `child` for at most `limit`. If it still runs then, kills it, waits for it, and returns
/// `None`. Thus a test does not wait for a process that never stops.
async fn wait_or_kill(
    child: &mut std::process::Child,
    limit: Duration,
) -> Option<std::process::ExitStatus> {
    let deadline = tokio::time::Instant::now() + limit;
    loop {
        if let Some(status) = child.try_wait().unwrap() {
            return Some(status);
        }
        if tokio::time::Instant::now() >= deadline {
            let _ = child.kill();
            child.wait().unwrap();
            return None;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
async fn wait_or_kill_kills_and_reaps_a_process_that_does_not_stop() {
    use std::process::{Command, Stdio};

    let mut child = Command::new("sleep").arg("60").stdout(Stdio::piped()).spawn().unwrap();
    let stdout = child.stdout.take().unwrap();
    let reader = std::thread::spawn(move || std::io::read_to_string(stdout).unwrap());
    let started = std::time::Instant::now();
    assert!(wait_or_kill(&mut child, Duration::from_millis(200)).await.is_none());
    assert!(started.elapsed() < Duration::from_secs(10));
    assert!(child.try_wait().unwrap().is_some(), "the process was not reaped");
    assert_eq!(reader.join().unwrap(), "");
}
