//! The log sink of the worker against PostgreSQL (ADR 0131 section 3.1).
//!
//! Each test gives the worker a sink that writes to a fake output, and installs no global
//! `tracing` subscriber. A record goes to the fake output only while no subscriber is current on
//! the thread that writes it. The sink and the fake output are private to the crate.

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio_postgres::{Client, NoTls};
use uuid::Uuid;

use crate::stdout_log::testing::{capture, capture_service, Captured};
use crate::stdout_log::WorkerLog;
use crate::{
    Admin, AdminAudit, BatchOptions, BatchResult, CheckpointPermit, ChildTaskRequest,
    EnqueueOptions, EnqueueRequest, HandlerContext, HandlerError, Queue, TaskGroupCallbacks,
    TaskState, Worker, WorkerOptions,
};

use super::support::{scratch_database, ScratchDatabase};

const QUEUE: &str = "rust-worker-log";
const WAIT: Duration = Duration::from_secs(20);

struct Harness {
    database: ScratchDatabase,
    queue: Queue<Client>,
    admin: Admin<Client>,
}

async fn harness(name: &str) -> Option<Harness> {
    let database = scratch_database(name).await?;
    let queue = Queue::connect(database.url(), QUEUE).await.unwrap();
    let admin = Admin::connect(database.url()).await.unwrap();
    Some(Harness { database, queue, admin })
}

impl Harness {
    /// A worker with the sink `log` and a pool of 4 connections.
    fn worker(&self, worker_id: &str, log: WorkerLog) -> Worker {
        let manager = deadpool_postgres::Manager::new(self.database.url().parse().unwrap(), NoTls);
        let pool = deadpool_postgres::Pool::builder(manager).max_size(4).build().unwrap();
        let options = WorkerOptions {
            queues: vec![QUEUE.into()],
            worker_name: Some(worker_id.into()),
            polling_only: true,
            poll_interval: Some(Duration::from_millis(20)),
            ..WorkerOptions::default()
        };
        Worker::with_log(pool, options, Ok(log)).unwrap()
    }

    async fn enqueue(&self, task_type: &str) -> Uuid {
        let options = EnqueueOptions { max_attempts: 1, ..EnqueueOptions::default() };
        self.queue.enqueue(task_type, &json!({}), options).await.unwrap().task_id
    }

    async fn state(&self, task: Uuid) -> TaskState {
        self.admin.get_task(task).await.unwrap().expect("task exists").state
    }

    /// Waits until each task has its state. Returns false after `WAIT`.
    async fn wait_until(&self, tasks: &[(Uuid, TaskState)]) -> bool {
        tokio::time::timeout(WAIT, async {
            loop {
                let mut done = true;
                for (task, state) in tasks {
                    done &= self.state(*task).await == *state;
                }
                if done {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .is_ok()
    }

    async fn states(&self, tasks: &[Uuid]) -> Vec<TaskState> {
        let mut states = Vec::new();
        for task in tasks {
            states.push(self.state(*task).await);
        }
        states
    }
}

/// Runs `worker` until `stop` resolves.
async fn run_until(worker: &Worker, stop: impl std::future::Future<Output = ()> + Send) {
    worker.run(stop).await.unwrap();
}

fn attributes(record: &Value) -> &serde_json::Map<String, Value> {
    record["attributes"].as_object().expect("attributes are an object")
}

/// The records whose `workhorse.task.id` is `task`, by event name.
fn task_events(captured: &Captured, task: Uuid) -> Vec<String> {
    captured
        .records()
        .iter()
        .filter(|record| attributes(record).get("workhorse.task.id") == Some(&json!(task)))
        .map(|record| record["eventName"].as_str().unwrap_or_default().to_owned())
        .collect()
}

#[tokio::test]
async fn permit_log_records_only_the_final_decision_and_no_provider_data() {
    let Some(harness) = harness("permit_log").await else { return };
    let client = harness.database.connect().await;
    client
        .batch_execute(
            r#"SELECT * FROM workhorse.sync_budgets_v1('test', '[
        {"name":"vendor","rate":{"limit":1,"intervalMs":60000,"burst":2}}]')"#,
        )
        .await
        .unwrap();
    let (log, captured) = capture(Some(5));
    let worker = harness.worker("permit-worker", log);
    let task = harness.enqueue("permit").await;
    worker.handle("permit", |_: Value, context: HandlerContext| async move {
        let permit = || CheckpointPermit::new("vendor").with_cost(2);
        let (paid, joiner, waiting) = tokio::join!(biased;
            context.checkpoint_with_input_and_permit("paid", &"private input", permit(), || async {
                tokio::time::sleep(Duration::from_millis(100)).await;
                Ok("private result".to_owned())
            }),
            context.checkpoint_with_permit::<String, _, _>("paid", permit(), || async { panic!("joiner") }),
            context.checkpoint_with_permit("waiting", permit(), || async { Ok(2) }),
        );
        assert_eq!(paid?, joiner?);
        assert!(waiting.unwrap_err().is_suspension());
        Err::<Value, _>(HandlerError::new("private error"))
    });
    assert!(tokio::time::timeout(WAIT, worker.run_once()).await.unwrap().unwrap());
    assert_eq!(harness.state(task).await, TaskState::Scheduled);
    let records = captured.events("workhorse.task.checkpoint_permit");
    assert_eq!(records.len(), 2);
    for (record, (name, status)) in
        records.iter().zip([("paid", "granted"), ("waiting", "scheduled")])
    {
        assert_eq!(record["severityText"], "DEBUG");
        assert_eq!(record["body"], "Checkpoint permit decided");
        assert_eq!(
            record["attributes"],
            json!({
                "workhorse.task.id": task,
                "workhorse.queue.name": QUEUE,
                "workhorse.task.type": "permit",
                "workhorse.task.attempt": 1,
                "workhorse.worker.id": worker.worker_id(),
                "workhorse.checkpoint.name": name,
                "workhorse.budget.name": "vendor",
                "workhorse.checkpoint.permit.cost": 2,
                "workhorse.operation.status": status,
            })
        );
    }
    let events = task_events(&captured, task);
    for name in ["workhorse.task.checkpoint_saved", "workhorse.handler.signal_swallowed"] {
        assert_eq!(events.iter().filter(|event| *event == name).count(), 1);
    }
}

#[tokio::test]
async fn a_stale_heartbeat_before_the_permit_reply_keeps_the_suspension() {
    let Some(harness) = harness("permit_stale_beat").await else { return };
    let client = Arc::new(harness.database.connect().await);
    client
        .batch_execute(
            r#"SELECT * FROM workhorse.sync_budgets_v1('test', '[
        {"name":"vendor","rate":{"limit":1,"intervalMs":60000,"burst":1}}]')"#,
        )
        .await
        .unwrap();
    let (log, captured) = capture(Some(5));
    let worker = harness.worker("permit-worker", log);
    let task = harness.enqueue("permit").await;
    let (verified, mut received) = tokio::sync::mpsc::unbounded_channel();
    worker.handle("permit", move |_: Value, context: HandlerContext| {
        let client = client.clone();
        let verified = verified.clone();
        async move {
            context.cooldown("vendor", Duration::from_secs(120)).await?;
            client
                .batch_execute(
                    "SELECT pg_advisory_lock(hashtextextended('workhorse:budget:vendor', 0))",
                )
                .await?;
            let mut call = Box::pin(context.checkpoint_with_permit(
                "step",
                CheckpointPermit::new("vendor"),
                || async { Ok(1) },
            ));
            assert!(futures_util::poll!(&mut call).is_pending());
            loop {
                let blocked: bool = client
                    .query_one(
                        "SELECT EXISTS (SELECT FROM pg_stat_activity
                    WHERE datname = current_database() AND query LIKE '%checkpoint_permit_v1%'
                    AND wait_event = 'advisory')",
                        &[],
                    )
                    .await?
                    .get(0);
                if blocked {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            context.cancellation().cancel(crate::CancelReason::LeaseLost);
            client.batch_execute("SELECT pg_advisory_unlock_all()").await?;
            assert!(call.await.unwrap_err().is_suspension());
            assert_eq!(context.cancellation().reason(), Some(crate::CancelReason::LeaseLost));
            verified.send(()).unwrap();
            Ok(42)
        }
    });
    assert!(tokio::time::timeout(WAIT, worker.run_once()).await.unwrap().unwrap());
    received.try_recv().unwrap();
    assert_eq!(harness.state(task).await, TaskState::Scheduled);
    let permit = captured.events("workhorse.task.checkpoint_permit");
    assert_eq!(permit.len(), 1);
    assert_eq!(permit[0]["attributes"]["workhorse.operation.status"], "scheduled");
    assert_eq!(captured.events("workhorse.handler.signal_swallowed").len(), 1);
    assert!(captured.events("workhorse.task.failure_processed").is_empty());
    assert!(captured.events("workhorse.task.completed").is_empty());
}

// [no logger], [registration], [spawned execution], [task queue name], and [application queue].
//
// A multi-thread runtime runs each execution on another thread than the test. The sink of the
// worker and of each handler context gets each worker record: the registration, the run, each
// task record, each durable call, and the task group add of a member task. Each record of a
// claimed task carries the queue of that task. A `Queue` of the application that a handler calls
// writes nothing to the sink.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn each_worker_record_reaches_the_sink_and_no_application_record_does() {
    let Some(harness) = harness("worker_log_sink_records").await else { return };
    let (log, captured) = capture(Some(5));
    let worker = harness.worker("worker-log-sink", log);
    let application = Arc::new(Queue::connect(harness.database.url(), QUEUE).await.unwrap());
    worker.handle("log.plain", |_: Value, _: HandlerContext| async { Ok(json!({})) });
    worker.handle("log.durable", {
        let application = Arc::clone(&application);
        move |_: Value, context: HandlerContext| {
            let application = Arc::clone(&application);
            async move {
                let _: i32 = context.checkpoint("step", || async { Ok(1) }).await?;
                context.set_progress(&json!({ "done": 1 })).await?;
                // A time already past returns without suspending.
                let past = chrono::Utc::now() - chrono::Duration::seconds(1);
                context.sleep_until("nap", past).await?;
                let added = EnqueueRequest::new("log.member-added", json!({}));
                context.task_group().add(vec![added]).await?;
                // A record of the application queue is not a worker record.
                application
                    .enqueue("log.application", &json!({}), EnqueueOptions::default())
                    .await?;
                Ok(json!({}))
            }
        }
    });
    worker.handle("log.child", |_: Value, context: HandlerContext| async move {
        context
            .run_child::<_, Value>("kid", "log.kid", &json!({}), EnqueueOptions::default())
            .await?;
        Ok::<_, HandlerError>(json!({}))
    });
    worker.handle("log.children", |_: Value, context: HandlerContext| async move {
        let child = ChildTaskRequest::new("pair", "log.kid", &json!({}))?;
        context.run_children_all(vec![child]).await?;
        Ok::<_, HandlerError>(json!({}))
    });
    worker.handle_batch(
        "log.batch",
        BatchOptions::new(1, Duration::ZERO),
        |items: Vec<crate::BatchItem<Value>>| async move {
            items.iter().map(|_| BatchResult::Succeeded(json!({}))).collect::<Vec<_>>()
        },
    );
    let plain = harness.enqueue("log.plain").await;
    let member = harness
        .queue
        .task_group(
            TaskGroupCallbacks::default(),
            vec![EnqueueRequest::new("log.durable", json!({}))
                .with_options(EnqueueOptions { max_attempts: 1, ..EnqueueOptions::default() })],
        )
        .await
        .unwrap()
        .tasks[0]
        .task_id;
    let child = harness.enqueue("log.child").await;
    let children = harness.enqueue("log.children").await;

    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let running = {
        let worker = worker.clone();
        tokio::spawn(async move {
            run_until(&worker, async {
                let _ = stopped.await;
            })
            .await;
        })
    };
    let expected = [
        (plain, TaskState::Succeeded),
        (member, TaskState::Succeeded),
        (child, TaskState::Blocked),
        (children, TaskState::Blocked),
    ];
    if !harness.wait_until(&expected).await {
        let states = harness.states(&expected.map(|(task, _)| task)).await;
        panic!("the tasks are {states:?}, not {expected:?}: {:?}", captured.names());
    }
    stop.send(()).unwrap();
    tokio::time::timeout(WAIT, running).await.unwrap().unwrap();

    let names = captured.names();
    let has = |name: &str| names.iter().any(|event| event == name);
    for event in [
        "workhorse.handler.registered",
        "workhorse.worker.started",
        "workhorse.worker.polling_only",
        "workhorse.worker.stop_requested",
        "workhorse.worker.stopped",
    ] {
        assert!(has(event), "{event} is missing from {names:?}");
    }
    // [body variants] of `workhorse.handler.registered` and `workhorse.task.child_processed`.
    let bodies: HashSet<(String, String)> = captured
        .records()
        .iter()
        .map(|record| {
            (
                record["eventName"].as_str().unwrap_or_default().to_owned(),
                record["body"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    for (event, body) in [
        ("workhorse.handler.registered", "Task handler registered"),
        ("workhorse.handler.registered", "Batch task handler registered"),
        ("workhorse.task.child_processed", "Child task processed"),
        ("workhorse.task.child_processed", "Child set processed"),
    ] {
        assert!(bodies.contains(&(event.into(), body.into())), "{event}: {body} in {bodies:?}");
    }
    let started = captured.events("workhorse.worker.started");
    assert_eq!(attributes(&started[0])["workhorse.worker.queues"], json!([QUEUE]));
    let polling = captured.events("workhorse.worker.polling_only");
    assert_eq!(attributes(&polling[0])["workhorse.worker.pool_max_size"], json!(4));

    assert_eq!(
        task_events(&captured, plain),
        [
            "workhorse.task.claimed",
            "workhorse.handler.started",
            "workhorse.task.completed",
            "workhorse.task.execution_finished",
            "workhorse.handler.finished",
        ]
    );
    let completed = captured.events("workhorse.task.completed");
    assert!(completed.iter().all(|record| record["severityText"] == "DEBUG"), "{completed:?}");
    let durable = task_events(&captured, member);
    for event in [
        "workhorse.task.checkpoint_saved",
        "workhorse.task.progress_updated",
        "workhorse.task.wait_processed",
    ] {
        assert!(durable.iter().any(|name| name == event), "{event} is missing from {durable:?}");
    }
    assert!(task_events(&captured, child).contains(&"workhorse.task.child_processed".into()));
    assert!(task_events(&captured, children).contains(&"workhorse.task.child_processed".into()));

    // The task group add of the member task is a worker record. The enqueue of the application
    // queue is not.
    let enqueued: Vec<String> = captured
        .events("workhorse.task.enqueued")
        .iter()
        .map(|record| attributes(record)["workhorse.task.type"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(enqueued, ["log.member-added"]);

    // [task queue name] Each record of a claimed task carries the queue of that task.
    let claimed: HashSet<Value> =
        [plain, member, child, children].iter().map(|id| json!(id)).collect();
    let mut checked = 0;
    for record in captured.records() {
        let attributes = attributes(&record);
        if attributes.get("workhorse.task.id").is_some_and(|id| claimed.contains(id)) {
            assert_eq!(attributes.get("workhorse.queue.name"), Some(&json!(QUEUE)), "{record}");
            checked += 1;
        }
    }
    assert!(checked >= 20, "only {checked} task records");
}

// [consecutive runs] Two runs of one worker and one run of a second worker each write to the
// sink. A scoped subscriber that the test sets and drops between the runs does not change that.
#[tokio::test]
async fn consecutive_runs_write_to_the_sink() {
    let Some(harness) = harness("worker_log_sink_runs").await else { return };
    let (first_log, first) = capture(Some(9));
    let (second_log, second) = capture(Some(9));
    let worker = harness.worker("worker-log-first", first_log);
    let other = harness.worker("worker-log-second", second_log);
    for worker in [&worker, &other] {
        worker.handle("log.plain", |_: Value, _: HandlerContext| async { Ok(json!({})) });
    }
    let tasks = [
        harness.enqueue("log.plain").await,
        harness.enqueue("log.plain").await,
        harness.enqueue("log.plain").await,
    ];

    assert!(worker.run_once().await.unwrap());
    let subscriber = tracing_subscriber::fmt().with_writer(std::io::sink).finish();
    drop(tracing::subscriber::set_default(subscriber));
    assert!(worker.run_once().await.unwrap());
    assert!(other.run_once().await.unwrap());

    let finished = |captured: &Captured| captured.events("workhorse.task.execution_finished").len();
    assert_eq!(finished(&first), 2, "{:?}", first.names());
    assert_eq!(finished(&second), 1, "{:?}", second.names());
    for task in tasks {
        assert_eq!(harness.state(task).await, TaskState::Succeeded);
    }
}

// [task queue name]: the lease watchdog record names its task on standard output, as in Go. The
// span of the task carries these fields only for a `tracing` subscriber.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_lease_watchdog_record_names_its_task() {
    let Some(harness) = harness("worker_log_sink_watchdog").await else { return };
    let (log, captured) = capture(Some(13));
    let manager = deadpool_postgres::Manager::new(harness.database.url().parse().unwrap(), NoTls);
    let pool = deadpool_postgres::Pool::builder(manager).max_size(4).build().unwrap();
    let options = WorkerOptions {
        queues: vec![QUEUE.into()],
        worker_name: Some("worker-log-watchdog".into()),
        polling_only: true,
        poll_interval: Some(Duration::from_millis(20)),
        lease_duration: Duration::from_secs(1),
        heartbeat_interval: Some(Duration::from_millis(100)),
        registry_interval: Duration::from_millis(100),
        maintenance_interval: Duration::from_secs(3600),
        ..WorkerOptions::default()
    };
    let worker = Worker::with_log(pool, options, Ok(log)).unwrap();
    let (started, mut starts) = tokio::sync::mpsc::unbounded_channel();
    let (cancelled, mut cancels) = tokio::sync::mpsc::unbounded_channel();
    worker.handle("log.ignores", move |_: Value, context: HandlerContext| {
        let (started, cancelled) = (started.clone(), cancelled.clone());
        async move {
            let _ = started.send(());
            context.cancellation().cancelled().await;
            let _ = cancelled.send(());
            Ok(json!({}))
        }
    });
    let task = harness.enqueue("log.ignores").await;
    let mut observer = harness.database.connect().await;
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let running = {
        let worker = worker.clone();
        tokio::spawn(async move {
            run_until(&worker, async {
                let _ = stopped.await;
            })
            .await
        })
    };
    tokio::time::timeout(WAIT, starts.recv()).await.expect("the handler never started");
    // The fast-tier step of each heartbeat round waits for this lock, so no renewal is accepted.
    let lock = observer.transaction().await.unwrap();
    lock.execute("LOCK TABLE workhorse.fast_task_runtime IN EXCLUSIVE MODE", &[]).await.unwrap();
    tokio::time::timeout(WAIT, cancels.recv()).await.expect("the watchdog never fired");
    lock.rollback().await.unwrap();
    let _ = stop.send(());
    tokio::time::timeout(WAIT, running).await.expect("the run never ended").unwrap();

    let records = captured.events("workhorse.task.lease_expired");
    assert_eq!(records.len(), 1, "{:?}", captured.names());
    let fields = attributes(&records[0]);
    assert_eq!(fields.get("workhorse.task.id"), Some(&json!(task)));
    assert_eq!(fields.get("workhorse.task.type"), Some(&json!("log.ignores")));
    assert_eq!(fields.get("workhorse.task.attempt"), Some(&json!(1)));
    assert_eq!(fields.get("workhorse.queue.name"), Some(&json!(QUEUE)));
    assert_eq!(fields.get("workhorse.worker.id"), Some(&json!(worker.worker_id())));
}

// [scoped subscriber] and [logger wins]: while a scoped subscriber is current on the thread of
// the run, each record of that run goes to the subscriber only. The current-thread runtime runs
// the execution on the same thread.
#[tokio::test]
async fn a_current_subscriber_gets_each_record_and_the_sink_gets_nothing() {
    let Some(harness) = harness("worker_log_sink_scoped").await else { return };
    let (log, captured) = capture(Some(5));
    let worker = harness.worker("worker-log-scoped", log);
    worker.handle("log.plain", |_: Value, _: HandlerContext| async { Ok(json!({})) });
    harness.enqueue("log.plain").await;
    let text = Arc::new(Mutex::new(Vec::<u8>::new()));
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer({
            let text = Arc::clone(&text);
            move || SharedText(Arc::clone(&text))
        })
        .finish();
    {
        let _guard = tracing::subscriber::set_default(subscriber);
        assert!(worker.run_once().await.unwrap());
    }
    // `handle` wrote its record before the subscriber, and the run wrote nothing to the sink.
    assert_eq!(captured.names(), ["workhorse.handler.registered"]);
    let text = String::from_utf8(text.lock().unwrap().clone()).unwrap();
    for event in ["workhorse.task.claimed", "workhorse.task.execution_finished"] {
        assert!(text.contains(&format!("event.name=\"{event}\"")), "{event} in {text}");
    }
    // After the subscriber is dropped, the next record goes to the sink again.
    worker.handle("log.other", |_: Value, _: HandlerContext| async { Ok(json!({})) });
    assert_eq!(captured.events("workhorse.handler.registered").len(), 2);
}

// [own sink on a shared pool] Two workers on one pool share one heartbeat connection. The first
// worker opens it, so the keeper of the connection writes its pool-level diagnostics through the
// sink of the first worker. Each task record and each heartbeat round record goes through the
// sink of the worker that owns the task, with the threshold and the service name of that sink.
// The first sink drops debug records, and the second sink keeps them.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn workers_on_one_pool_write_their_records_through_their_own_sinks() {
    let Some(harness) = harness("worker_log_sink_shared_pool").await else { return };
    const SECOND_QUEUE: &str = "rust-worker-log-second";
    let manager = deadpool_postgres::Manager::new(harness.database.url().parse().unwrap(), NoTls);
    let pool = deadpool_postgres::Pool::builder(manager).max_size(6).build().unwrap();
    let worker = |worker_id: &str, queue: &str, log: WorkerLog| {
        let options = WorkerOptions {
            queues: vec![queue.into()],
            worker_name: Some(worker_id.into()),
            polling_only: true,
            poll_interval: Some(Duration::from_millis(20)),
            lease_duration: Duration::from_secs(2),
            heartbeat_interval: Some(Duration::from_millis(100)),
            ..WorkerOptions::default()
        };
        let worker = Worker::with_log(pool.clone(), options, Ok(log)).unwrap();
        // The handler outlives several heartbeat intervals, so its lease gets heartbeat rounds.
        worker.handle("log.slow", |_: Value, _: HandlerContext| async {
            tokio::time::sleep(Duration::from_millis(500)).await;
            Ok(json!({}))
        });
        worker
    };
    let (first_log, first) = capture_service(Some(9), "first-service");
    let (second_log, second) = capture_service(Some(5), "second-service");
    let opener = worker("worker-log-opener", QUEUE, first_log);
    let joiner = worker("worker-log-joiner", SECOND_QUEUE, second_log);
    let second_queue = Queue::connect(harness.database.url(), SECOND_QUEUE).await.unwrap();
    let options = || EnqueueOptions { max_attempts: 1, ..EnqueueOptions::default() };

    let (stop, stopped) = tokio::sync::watch::channel(false);
    let start = |worker: &Worker| {
        let (worker, mut stopped) = (worker.clone(), stopped.clone());
        tokio::spawn(async move {
            run_until(&worker, async move {
                let _ = stopped.wait_for(|stop| *stop).await;
            })
            .await;
        })
    };
    // The first worker runs a task first, so it holds the shared connections when the second
    // worker joins them.
    let first_task = harness.enqueue("log.slow").await;
    let first_run = start(&opener);
    assert!(harness.wait_until(&[(first_task, TaskState::Succeeded)]).await, "{:?}", first.names());
    let second_task =
        second_queue.enqueue("log.slow", &json!({}), options()).await.unwrap().task_id;
    let second_run = start(&joiner);
    assert!(
        harness.wait_until(&[(second_task, TaskState::Succeeded)]).await,
        "{:?}",
        second.names()
    );
    stop.send(true).unwrap();
    for run in [first_run, second_run] {
        tokio::time::timeout(WAIT, run).await.unwrap().unwrap();
    }

    for (captured, service, own, other) in [
        (&first, "first-service", first_task, second_task),
        (&second, "second-service", second_task, first_task),
    ] {
        for record in captured.records() {
            assert_eq!(record["resource"]["service.name"], service, "{record}");
        }
        assert!(task_events(captured, other).is_empty(), "{service}: {:?}", captured.names());
        let own = task_events(captured, own);
        assert!(own.contains(&"workhorse.task.execution_finished".into()), "{service}: {own:?}");
    }
    // The first sink keeps no debug record: no claim, no completion, and no heartbeat round.
    assert!(
        first.records().iter().all(|record| record["severityNumber"] != 5),
        "{:?}",
        first.names()
    );
    // The second sink keeps the debug records of its own task, its heartbeat rounds too.
    let own = task_events(&second, second_task);
    for event in ["workhorse.task.claimed", "workhorse.task.heartbeat_accepted"] {
        assert!(own.iter().any(|name| name == event), "{event} is missing from {own:?}");
    }
}

// [registration count] The log format gate accepts any count of `workhorse.worker.registered`,
// because the count of registration refreshes varies. The sink thus checks the exact count: the
// first registration writes one record, and one controlled transition (a remote pause) writes
// exactly one more. The unchanged refreshes before and after it write nothing. The stop then
// writes one record for the drain.
#[tokio::test]
async fn one_registration_transition_writes_exactly_one_record() {
    let Some(harness) = harness("worker_log_sink_registration").await else { return };
    let (log, captured) = capture(Some(5));
    let manager = deadpool_postgres::Manager::new(harness.database.url().parse().unwrap(), NoTls);
    let pool = deadpool_postgres::Pool::builder(manager).max_size(4).build().unwrap();
    let worker_id = "worker-log-registration";
    let options = WorkerOptions {
        queues: vec![QUEUE.into()],
        worker_name: Some(worker_id.into()),
        polling_only: true,
        registry_interval: Duration::from_millis(100),
        ..WorkerOptions::default()
    };
    let worker = Worker::with_log(pool, options, Ok(log)).unwrap();
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    let running = {
        let worker = worker.clone();
        tokio::spawn(async move {
            run_until(&worker, async {
                let _ = stopped.await;
            })
            .await;
        })
    };
    let registered = || captured.events("workhorse.worker.registered");
    let wait_for = |event: &'static str| {
        let captured = captured.clone();
        async move {
            let waited = tokio::time::timeout(WAIT, async {
                while captured.events(event).is_empty() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            });
            assert!(waited.await.is_ok(), "no {event} record: {:?}", captured.names());
        }
    };
    wait_for("workhorse.worker.registered").await;
    // Five refresh intervals with no change.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(registered().len(), 1, "{:?}", captured.names());

    let audit =
        AdminAudit { actor: "ops".into(), reason: "log test".into(), request_id: "pause".into() };
    harness.admin.set_worker_paused(worker.worker_id(), true, &audit).await.unwrap().unwrap();
    wait_for("workhorse.worker.paused").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(registered().len(), 2, "{:?}", captured.names());
    // The stop is the next transition: the worker drains, and writes one more record.
    stop.send(()).unwrap();
    tokio::time::timeout(WAIT, running).await.unwrap().unwrap();

    let states: Vec<(Value, Value)> = registered()
        .iter()
        .map(|record| {
            let attributes = attributes(record);
            (
                attributes["workhorse.worker.draining"].clone(),
                attributes["workhorse.worker.paused"].clone(),
            )
        })
        .collect();
    let expected = [(false, false), (false, true), (true, true)]
        .map(|(draining, paused)| (json!(draining), json!(paused)));
    assert_eq!(states, expected, "{:?}", captured.names());
}

/// A `tracing` writer into shared memory.
struct SharedText(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for SharedText {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}
