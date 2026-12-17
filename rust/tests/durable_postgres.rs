//! The durable handler context against a real PostgreSQL schema, one scratch database per test.
//!
//! Each test drives the real worker, so a suspension releases the task through PostgreSQL and a
//! replay reads back what the first attempt saved.
#[path = "durable_postgres/lifecycle.rs"]
mod lifecycle;
#[path = "durable_postgres/permits.rs"]
mod permits;
mod support;

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::Utc;
use serde_json::{json, Value};
use support::{scratch_database, ScratchDatabase};
use tokio::sync::{mpsc, oneshot};
use tokio_postgres::{Client, NoTls};
use uuid::Uuid;
use workhorse::contracts::{TaskContractVersion, TaskTypeContracts};
use workhorse::{
    checkpoint_input_fingerprint, Admin, BatchItem, BatchOptions, BatchResult, ChildOutcome,
    ChildTaskRequest, DeliveryOptions, EnqueueOptions, Error, HandlerContext, HandlerError,
    HumanOutcome, InboxSignalStatus, Operation, Queue, SignalOutcome, TaskState, Worker,
    WorkerOptions,
};

const QUEUE: &str = "rust-durable";
const INBOX_VERSION: &str = "inbox-v1";
const HOUR: Duration = Duration::from_secs(3600);
const WAIT: Duration = Duration::from_secs(10);

struct Harness {
    database: ScratchDatabase,
    queue: Queue<Client>,
    admin: Admin<Client>,
    worker: Worker,
    pool: deadpool_postgres::Pool,
}

async fn harness(name: &str) -> Option<Harness> {
    harness_with(name, WorkerOptions::default()).await
}

/// A harness whose worker takes the fields this file does not set from `defaults`.
async fn harness_with(name: &str, defaults: WorkerOptions) -> Option<Harness> {
    let database = scratch_database(name).await?;
    let queue = Queue::connect(database.url(), QUEUE).await.unwrap();
    let admin = Admin::connect(database.url()).await.unwrap();
    // Room for a parent and its children, and a heartbeat quick enough to see a cancellation.
    let manager = deadpool_postgres::Manager::new(database.url().parse().unwrap(), NoTls);
    let pool = deadpool_postgres::Pool::builder(manager).max_size(8).build().unwrap();
    let mut options = defaults;
    options.queues = vec![QUEUE.into()];
    options.worker_name = Some(format!("rust-durable-{}", Uuid::new_v4()));
    options.polling_only = true;
    options.poll_interval = Some(Duration::from_millis(20));
    options.concurrency = 4;
    options.heartbeat_interval = Some(Duration::from_millis(100));
    let worker = Worker::new(pool.clone(), options).unwrap();
    Some(Harness { database, queue, admin, worker, pool })
}

impl Harness {
    async fn enqueue(&self, task_type: &str, payload: Value) -> Uuid {
        self.queue.enqueue(task_type, &payload, EnqueueOptions::default()).await.unwrap().task_id
    }

    async fn enqueue_named_join_parent(&self, payload: Value) -> Uuid {
        let mut options = EnqueueOptions::default();
        options.handler_version = Some("parent-blue".into());
        self.queue.enqueue("parent", &payload, options).await.unwrap().task_id
    }

    async fn enqueue_inbox(&self) -> Uuid {
        let mut options = EnqueueOptions::default();
        options.handler_version = Some(INBOX_VERSION.into());
        self.queue.enqueue("inbox", &Value::Null, options).await.unwrap().task_id
    }

    async fn run_once(&self) {
        assert!(self.worker.run_once().await.unwrap(), "run_once() processed nothing");
    }

    async fn state(&self, task: Uuid) -> TaskState {
        self.admin.get_task(task).await.unwrap().expect("task exists").state
    }

    async fn result(&self, task: Uuid) -> Option<Value> {
        self.admin.get_task(task).await.unwrap().expect("task exists").result
    }

    /// Makes a suspended task due now, as if its wake time had passed.
    async fn wake(&self, task: Uuid) {
        self.database
            .connect()
            .await
            .execute(
                "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() - interval '1 millisecond'
                  WHERE task_id = $1",
                &[&task],
            )
            .await
            .unwrap();
    }

    async fn wait_for(&self, task: Uuid, state: TaskState) {
        tokio::time::timeout(WAIT, async {
            while self.state(task).await != state {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("task {task} never reached {state:?}"));
    }

    /// Runs the worker in the background until the returned channel is sent on.
    fn run(&self) -> (oneshot::Sender<()>, tokio::task::JoinHandle<Result<(), Error>>) {
        let (stop, stopped) = oneshot::channel::<()>();
        let worker = self.worker.clone();
        let running = tokio::spawn(async move {
            worker
                .run(async move {
                    let _ = stopped.await;
                })
                .await
        });
        (stop, running)
    }
}

fn children_options() -> EnqueueOptions {
    {
        let mut enqueue_options = EnqueueOptions::default();
        enqueue_options.queue = Some(QUEUE.into());
        enqueue_options.max_attempts = 1;
        enqueue_options
    }
}

/// Makes `current` the contract new `task_type` tasks use, retaining every version in `versions`.
async fn sync_contract(
    harness: &Harness,
    task_type: &str,
    current: &str,
    versions: Vec<(&str, TaskContractVersion)>,
) {
    let versions = versions.into_iter().map(|(name, version)| (name.to_string(), version));
    let mut contracts = TaskTypeContracts::default();
    contracts.current_version = current.into();
    contracts.versions = BTreeMap::from_iter(versions);
    harness
        .queue
        .sync_contracts(&BTreeMap::from([(task_type.to_string(), contracts)]))
        .await
        .unwrap();
}

/// A contract accepting `{"n": integer}` whose limits and keys a stamped child carries.
fn counted_contract(max_payload_bytes: i32) -> TaskContractVersion {
    {
        let mut task_contract_version = TaskContractVersion::default();
        task_contract_version.payload_schema = json!({
            "type": "object",
            "properties": { "n": { "type": "integer" } },
            "required": ["n"],
        });
        task_contract_version.max_payload_bytes = max_payload_bytes;
        task_contract_version.max_result_bytes = 2048;
        task_contract_version.sensitive_payload_keys = vec!["secret".into()];
        task_contract_version.sensitive_result_keys = vec!["token".into()];
        task_contract_version
    }
}

/// Each child of `task_type` as its contract version and stamped limits and keys, by child name.
async fn child_stamps(harness: &Harness, task_type: &str) -> BTreeMap<String, Value> {
    let client = harness.database.connect().await;
    let rows = client
        .query(
            "SELECT child.child_name, task.contract_version, task.payload_max_bytes,
                    task.result_max_bytes, task.payload_redact_keys, task.result_redact_keys
               FROM workhorse.task task
               JOIN workhorse.task_child child ON child.child_task_id = task.id
              WHERE task.task_type = $1",
            &[&task_type],
        )
        .await
        .unwrap();
    rows.iter()
        .map(|row| {
            let stamp = json!([
                row.get::<_, Option<String>>(1),
                row.get::<_, i32>(2),
                row.get::<_, i32>(3),
                row.get::<_, Vec<String>>(4),
                row.get::<_, Vec<String>>(5),
            ]);
            (row.get::<_, String>(0), stamp)
        })
        .collect()
}

fn child(name: &str, task_type: &str, payload: Value) -> ChildTaskRequest {
    {
        let mut child_task_request = ChildTaskRequest::new(name, task_type, &payload).unwrap();
        child_task_request.options = children_options();
        child_task_request
    }
}

#[tokio::test]
async fn checkpoint_replays_its_saved_value_after_a_suspension() {
    let Some(harness) = harness("durable_checkpoint").await else { return };
    let task = harness.enqueue("prepare", Value::Null).await;
    let operations = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&operations);
    harness.worker.handle("prepare", move |_: Value, context: HandlerContext| {
        let counted = Arc::clone(&counted);
        async move {
            let prepared: Value = context
                .checkpoint("fetch", || async move {
                    Ok(json!({ "operation": counted.fetch_add(1, Ordering::SeqCst) + 1 }))
                })
                .await?;
            context.sleep("settle", HOUR).await?;
            Ok(prepared)
        }
    });
    harness.run_once().await;
    assert_eq!(harness.state(task).await, TaskState::Scheduled);
    let saved = harness.admin.get_checkpoint(task, "fetch").await.unwrap().unwrap();
    assert_eq!(saved.value, json!({ "operation": 1 }));
    harness.wake(task).await;
    harness.run_once().await;
    assert_eq!(harness.state(task).await, TaskState::Succeeded);
    assert_eq!(harness.result(task).await, Some(json!({ "operation": 1 })));
    assert_eq!(operations.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn sleep_suspends_until_its_wake_time_and_a_past_wake_time_returns_at_once() {
    let Some(harness) = harness("durable_sleep").await else { return };
    let sleeping = harness.enqueue("sleep", Value::Null).await;
    let until = harness.enqueue("sleep-until", Value::Null).await;
    let past = harness.enqueue("sleep-until-past", Value::Null).await;
    let runs = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&runs);
    harness.worker.handle("sleep", move |_: Value, context: HandlerContext| {
        counted.fetch_add(1, Ordering::SeqCst);
        async move {
            context.sleep("nap", HOUR).await?;
            Ok(json!("rested"))
        }
    });
    harness.worker.handle("sleep-until", |_: Value, context: HandlerContext| async move {
        context.sleep_until("dawn", Utc::now() + chrono::Duration::hours(1)).await?;
        Ok(json!("dawn"))
    });
    harness.worker.handle("sleep-until-past", |_: Value, context: HandlerContext| async move {
        context.sleep_until("yesterday", Utc::now() - chrono::Duration::days(1)).await?;
        Ok(json!("already"))
    });
    for _ in 0..3 {
        harness.run_once().await;
    }
    assert_eq!(harness.state(sleeping).await, TaskState::Scheduled);
    assert_eq!(harness.state(until).await, TaskState::Scheduled);
    assert_eq!(harness.state(past).await, TaskState::Succeeded);
    let wait = harness.admin.get_wait(sleeping, "nap").await.unwrap().unwrap();
    assert_eq!(wait.duration_ms, Some(3_600_000));
    harness.wake(sleeping).await;
    harness.run_once().await;
    assert_eq!(harness.state(sleeping).await, TaskState::Succeeded);
    assert_eq!(harness.result(sleeping).await, Some(json!("rested")));
    assert_eq!(runs.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn inbox_signals_require_an_exact_handler_version() {
    let Some(harness) = harness("durable_inbox_version").await else { return };
    let unpinned = harness.enqueue("inbox", Value::Null).await;
    let pinned = harness.enqueue_inbox().await;
    let client = harness.database.connect().await;
    for (task, version) in [(unpinned, INBOX_VERSION), (pinned, "INBOX-v1")] {
        let status = harness
            .queue
            .send_inbox_signal(
                task,
                "approval",
                &json!(true),
                DeliveryOptions::new("one", "ops"),
                version,
            )
            .await
            .unwrap();
        assert_eq!(status, InboxSignalStatus::Stale);
        let row = client
            .query_opt("SELECT 1 FROM workhorse.task_signal_inbox WHERE task_id = $1", &[&task])
            .await
            .unwrap();
        assert!(row.is_none(), "a stale send reached the inbox of {task}");
    }
}

#[tokio::test]
async fn inbox_signals_replay_by_receive_id_before_and_after_suspension() {
    let Some(harness) = harness("durable_inbox").await else { return };
    let task = harness.enqueue_inbox().await;
    let options = DeliveryOptions::new("one", "ops");
    let early = json!({"approved": true});
    for status in [InboxSignalStatus::Accepted, InboxSignalStatus::Duplicate] {
        let sent = harness
            .queue
            .send_inbox_signal(task, "approval", &early, options.clone(), INBOX_VERSION)
            .await
            .unwrap();
        assert_eq!(sent, status);
    }
    assert!(matches!(
        harness.queue.send_inbox_signal(task, "approval", &Value::Null, options.clone(), INBOX_VERSION).await,
        Err(Error::SignalIdempotencyConflict { task_id, name }) if task_id == task && name == "approval"
    ));
    harness.worker.handle_versioned("inbox", INBOX_VERSION, |_: Value, context: HandlerContext| async move {
        let first: Value = context.receive_signal("approval", "first", None).await?;
        let replay: Value = context.receive_signal("approval", "first", None).await?;
        let conflict = matches!(
            context.receive_signal::<Value>("other", "first", None).await,
            Err(Error::Conflict { operation: Operation::ReceiveSignal, name }) if name == "first"
        );
        let second: Value = context.receive_signal("approval", "second", Some(HOUR)).await?;
        Ok(json!([first, replay, conflict, second]))
    });
    harness.run_once().await;
    assert_eq!(harness.state(task).await, TaskState::Scheduled);
    let sent = harness
        .queue
        .send_inbox_signal(
            task,
            "approval",
            &Value::Null,
            DeliveryOptions::new("two", "ops"),
            INBOX_VERSION,
        )
        .await
        .unwrap();
    assert_eq!(sent, InboxSignalStatus::Accepted);
    harness.run_once().await;
    assert_eq!(harness.result(task).await, Some(json!([early, early, true, null])));
    for (id, expected) in
        [(Uuid::nil(), InboxSignalStatus::NotFound), (task, InboxSignalStatus::Stale)]
    {
        let status = harness
            .queue
            .send_inbox_signal(
                id,
                "approval",
                &early,
                DeliveryOptions::new("three", "ops"),
                INBOX_VERSION,
            )
            .await
            .unwrap();
        assert_eq!(status, expected);
    }
}

#[tokio::test]
async fn inbox_signal_validation_rejects_invalid_requests() {
    let Some(harness) = harness("durable_inbox_invalid").await else { return };
    let task = harness.enqueue_inbox().await;
    for version in ["", "v\0", &"é".repeat(129)] {
        let response = harness
            .queue
            .send_inbox_signal(
                task,
                "approval",
                &Value::Null,
                DeliveryOptions::new("one", "ops"),
                version,
            )
            .await;
        assert!(matches!(response, Err(Error::InvalidArgument(_))));
    }
    harness.worker.handle_versioned(
        "inbox",
        INBOX_VERSION,
        |_: Value, context: HandlerContext| async move {
            for (mailbox, id, timeout) in [
                ("approval", "", None),
                ("approval", " padded", None),
                ("approval", "first\n", None),
                ("\tapproval", "first", None),
                ("approval", &"x".repeat(201), None),
                (" padded", "first", None),
                ("approval", "first", Some(Duration::ZERO)),
            ] {
                let response = context.receive_signal::<Value>(mailbox, id, timeout).await;
                if !matches!(response, Err(Error::InvalidArgument(_))) {
                    return Err(HandlerError::new(format!("unexpected response: {response:?}")));
                }
            }
            Ok(json!(true))
        },
    );
    harness.run_once().await;
    assert_eq!(harness.result(task).await, Some(json!(true)));
}

#[tokio::test]
async fn signal_and_human_waits_resume_with_what_was_delivered() {
    let Some(harness) = harness("durable_external_waits").await else { return };
    let signalled = harness.enqueue("signal", Value::Null).await;
    let reviewed = harness.enqueue("human", Value::Null).await;
    harness.worker.handle("signal", |_: Value, context: HandlerContext| async move {
        let signal: SignalOutcome<Value> = context.wait_for_signal("approved", None).await?;
        Ok(signal.payload)
    });
    harness.worker.handle("human", |_: Value, context: HandlerContext| async move {
        let question = json!({ "question": "ship it?" });
        let human: HumanOutcome<Value> =
            context.wait_for_human("review", &question, Some(HOUR)).await?;
        Ok(human.result)
    });
    harness.run_once().await;
    harness.run_once().await;
    assert_eq!(harness.state(signalled).await, TaskState::Scheduled);
    assert_eq!(harness.state(reviewed).await, TaskState::Scheduled);
    let options = DeliveryOptions::new("delivery-1", "ops");
    harness
        .queue
        .send_signal(signalled, "approved", &json!({ "by": "ops" }), options)
        .await
        .unwrap();
    let options = DeliveryOptions::new("delivery-2", "ann");
    harness.queue.complete_human_wait(reviewed, "review", &json!(true), options).await.unwrap();
    let (stop, running) = harness.run();
    harness.wait_for(signalled, TaskState::Succeeded).await;
    harness.wait_for(reviewed, TaskState::Succeeded).await;
    stop.send(()).unwrap();
    running.await.unwrap().unwrap();
    assert_eq!(harness.result(signalled).await, Some(json!({ "by": "ops" })));
    assert_eq!(harness.result(reviewed).await, Some(json!(true)));
}

#[tokio::test]
async fn run_child_suspends_the_parent_until_the_child_succeeds() {
    let Some(harness) = harness("durable_run_child").await else { return };
    let parent = harness.enqueue("parent", json!(20)).await;
    harness.worker.handle("parent", |input: i64, context: HandlerContext| async move {
        let doubled: i64 =
            context.run_child("double", "double", &input, children_options()).await?;
        Ok(doubled + 2)
    });
    harness.worker.handle("double", |input: i64, _| async move { Ok(input * 2) });
    let (stop, running) = harness.run();
    harness.wait_for(parent, TaskState::Succeeded).await;
    stop.send(()).unwrap();
    running.await.unwrap().unwrap();
    assert_eq!(harness.result(parent).await, Some(json!(42)));
}

#[tokio::test]
async fn named_child_joins_keep_separate_contracts_on_replay() {
    let Some(harness) = harness("durable_named_child_joins").await else { return };
    let first = counted_contract(4096);
    sync_contract(&harness, "tool", "v1", vec![("v1", first.clone())]).await;
    let parent = harness.enqueue_named_join_parent(Value::Null).await;
    harness
        .worker
        .handle_versioned("tool", "calculate-green", |input: Value, _| async move { Ok(input) });
    let handler = |_: Value, context: HandlerContext| async move {
        let options = |cost, version: Option<&str>, cancel_with_parent| {
            let mut options = children_options();
            options.budget = Some("named-join-budget".into());
            options.budget_cost = Some(cost);
            options.handler_version = version.map(str::to_owned);
            options.cancel_with_parent = cancel_with_parent;
            options
        };
        let payload = json!({"n": 1});
        let single = |cancel_with_parent| {
            context.run_child_in::<_, Value>(
                "first",
                "calculate",
                "tool",
                &payload,
                options(2, Some("calculate-green"), cancel_with_parent),
            )
        };
        let first = single(true).await?;
        assert!(matches!(
            single(false).await,
            Err(Error::Conflict { operation: Operation::RunChild, .. })
        ));
        let mut calculate = child("calculate", "tool", json!({"m": 2}));
        calculate.options = options(3, None, false);
        let mut confirm = child("confirm", "tool", json!({"m": 4}));
        confirm.options = options(5, Some("calculate-green"), true);
        let mut members = vec![calculate, confirm];
        let second = context.run_children_in("second", members.clone()).await?;
        members[1].options.cancel_with_parent = false;
        assert!(matches!(
            context.run_children_in("second", members).await,
            Err(Error::Conflict { operation: Operation::RunChildren, .. })
        ));
        let ChildOutcome::Succeeded(second) = &second["calculate"] else {
            return Err(HandlerError::new("the second child did not succeed"));
        };
        let mut third = child("calculate", "tool", json!({"m": 3}));
        third.options = options(4, Some("calculate-green"), true);
        let third = context.run_children_all_in("third", vec![third]).await?;
        Ok(json!([first, second, third["calculate"]]))
    };
    harness.worker.handle_versioned("parent", "parent-blue", handler);
    harness.run_once().await;
    let mut second = counted_contract(4096);
    second.payload_schema = json!({"type": "object", "required": ["m"]});
    sync_contract(&harness, "tool", "v2", vec![("v1", first.clone()), ("v2", second.clone())])
        .await;
    harness.run_once().await;
    harness.run_once().await;
    let mut third = counted_contract(8192);
    third.payload_schema = json!(true);
    sync_contract(&harness, "tool", "v3", vec![("v1", first), ("v2", second), ("v3", third)]).await;
    for _ in 0..5 {
        harness.run_once().await;
    }
    let stamps: Value = harness
        .database
        .connect()
        .await
        .query_one(
            "SELECT jsonb_agg(jsonb_build_array(task.contract_version, task.handler_version,
                                               task.budget_name, task.budget_cost,
                                               child.cancel_with_parent,
                                               child.request_fingerprint ? 'cancelWithParent',
                                               child.request_fingerprint->'cancelWithParent')
                              ORDER BY child.join_position, child.member_name)
               FROM workhorse.task_child child JOIN workhorse.task task ON task.id = child.child_task_id
              WHERE child.parent_task_id = $1",
            &[&parent],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(
        stamps,
        json!([
            ["v1", "calculate-green", "named-join-budget", 2, true, true, true],
            ["v2", null, "named-join-budget", 3, false, false, null],
            ["v2", "calculate-green", "named-join-budget", 5, true, true, true],
            ["v3", "calculate-green", "named-join-budget", 4, true, true, true]
        ])
    );
    assert_eq!(harness.result(parent).await, Some(json!([{"n": 1}, {"m": 2}, {"m": 3}])));
}

#[tokio::test]
async fn named_child_joins_require_a_parent_handler_version() {
    let Some(harness) = harness("durable_unversioned_parent").await else { return };
    let handler = |shape: String, context: HandlerContext| async move {
        if shape == "single" {
            let mut options = children_options();
            options.handler_version = Some("calculate-green".into());
            context
                .run_child_in::<_, Value>("first", "calculate", "tool", &Value::Null, options)
                .await?;
        } else {
            let request = child("calculate", "tool", Value::Null);
            context.run_children_in("first", vec![request]).await?;
        }
        Ok(Value::Null)
    };
    harness.worker.handle_versioned("parent", "parent-blue", handler);
    let client = harness.database.connect().await;
    for shape in ["single", "set"] {
        let mut options = EnqueueOptions::default();
        options.max_attempts = 3;
        let parent = harness.queue.enqueue("parent", &shape, options).await.unwrap().task_id;
        harness.run_once().await;
        let failed = harness.admin.get_task(parent).await.unwrap().expect("parent exists");
        assert_eq!(failed.state, TaskState::Failed, "{shape}");
        assert_eq!(failed.current_attempt, 1, "{shape}");
        assert_eq!(failed.error.unwrap()["name"], "ChildConflictError", "{shape}");
        let row = client
            .query_one(
                "SELECT (SELECT count(*) FROM workhorse.task WHERE task_type = 'tool'),
                        (SELECT count(*) FROM workhorse.task_child WHERE parent_task_id = $1),
                        (SELECT count(*) FROM workhorse.task_dependency WHERE dependent_task_id = $1)",
                &[&parent],
            )
            .await
            .unwrap();
        assert_eq!((row.get::<_, i64>(0), row.get::<_, i64>(1), row.get::<_, i64>(2)), (0, 0, 0));
    }
}

#[tokio::test]
async fn named_child_reports_the_parent_result_limit() {
    let Some(harness) = harness("durable_named_child_limit").await else { return };
    let mut contract = counted_contract(4096);
    contract.max_result_bytes = 1;
    sync_contract(&harness, "parent", "v1", vec![("v1", contract)]).await;
    let parent = harness.enqueue_named_join_parent(json!({"n": 1})).await;
    harness.worker.handle("tool", |_: Value, _| async move { Ok(42) });
    let handler = |_: Value, context: HandlerContext| async move {
        match context
            .run_child_in::<_, Value>(" ", "calculate", "tool", &json!(1), children_options())
            .await
        {
            Err(Error::ChildResultLimitExceeded { result_bytes: 2, limit_bytes: 1, .. }) => Ok(0),
            Err(error) => Err(error.into()),
            Ok(_) => Err(HandlerError::new("the joined result exceeded the parent limit")),
        }
    };
    harness.worker.handle_versioned("parent", "parent-blue", handler);
    for _ in 0..3 {
        harness.run_once().await;
    }
    assert_eq!(harness.result(parent).await, Some(json!(0)));
}

/// The queue of each child of `parent`, by child name.
async fn child_queues(harness: &Harness, parent: Uuid) -> BTreeMap<String, String> {
    let rows = harness
        .database
        .connect()
        .await
        .query(
            "SELECT edge.child_name, task.queue_name FROM workhorse.task_child edge
               JOIN workhorse.task task ON task.id = edge.child_task_id
              WHERE edge.parent_task_id = $1",
            &[&parent],
        )
        .await
        .unwrap();
    rows.iter().map(|row| (row.get(0), row.get(1))).collect()
}

#[tokio::test]
async fn a_child_without_a_queue_goes_to_the_queue_of_its_parent() {
    let Some(harness) = harness("durable_child_parent_queue").await else { return };
    let parent = harness.enqueue("parent", json!(20)).await;
    harness.worker.handle("parent", |input: i64, context: HandlerContext| async move {
        // The request names no queue, so the child goes to the queue of the parent task.
        let mut options = EnqueueOptions::default();
        options.max_attempts = 1;
        let doubled: i64 = context.run_child("double", "double", &input, options).await?;
        Ok(doubled + 2)
    });
    harness.worker.handle("double", |input: i64, _| async move { Ok(input * 2) });
    let (stop, running) = harness.run();
    harness.wait_for(parent, TaskState::Succeeded).await;
    stop.send(()).unwrap();
    running.await.unwrap().unwrap();
    assert_eq!(harness.result(parent).await, Some(json!(42)));
    assert_eq!(
        child_queues(&harness, parent).await,
        BTreeMap::from([("double".into(), QUEUE.into())])
    );
}

#[tokio::test]
async fn cancel_with_parent_is_part_of_each_child_fingerprint() {
    let Some(harness) = harness("durable_child_cancel_policy").await else { return };
    harness.worker.handle("child", |_: Value, _| async { Ok(Value::Null) });
    let runs = AtomicUsize::new(0);
    harness.worker.handle("single", move |_: Value, context: HandlerContext| {
        let mut options = children_options();
        options.cancel_with_parent = runs.fetch_add(1, Ordering::SeqCst) == 0;
        async move {
            match context.run_child::<_, Value>("single", "child", &Value::Null, options).await {
                Err(Error::Conflict { operation: Operation::RunChild, .. }) => {
                    Ok(json!("conflict"))
                }
                result => Ok(result?),
            }
        }
    });
    harness.worker.handle("set", |all: bool, context: HandlerContext| async move {
        let mut linked = child("linked", "child", Value::Null);
        linked.options.cancel_with_parent = true;
        let children = vec![linked, child("independent", "child", Value::Null)];
        if all {
            context.run_children_all(children).await?;
        } else {
            context.run_children(children).await?;
        }
        Ok(json!("joined"))
    });
    let client = harness.database.connect().await;
    for (task_type, payload, count, result) in [
        ("single", Value::Null, 1, "conflict"),
        ("set", json!(true), 2, "joined"),
        ("set", json!(false), 2, "joined"),
    ] {
        let parent = harness.enqueue(task_type, payload).await;
        harness.run_once().await;
        let rows = client
            .query(
                "SELECT child_name, request_fingerprint, cancel_with_parent
                   FROM workhorse.task_child WHERE parent_task_id = $1",
                &[&parent],
            )
            .await
            .unwrap();
        assert_eq!(rows.len(), count);
        for row in rows {
            let linked = row.get::<_, &str>(0) != "independent";
            let request: Value = row.get(1);
            assert_eq!(request.get("cancelWithParent"), linked.then_some(&Value::Bool(true)));
            assert_eq!(row.get::<_, bool>(2), linked);
        }
        for _ in 0..=count {
            harness.run_once().await;
        }
        assert_eq!(harness.result(parent).await, Some(json!(result)));
    }
}

#[tokio::test]
async fn a_replay_without_a_queue_keeps_the_queue_of_the_stored_child() {
    for set in [false, true] {
        let name = format!("durable_child_stored_queue_{set}");
        let Some(harness) = harness(&name).await else { return };
        let mut options = WorkerOptions::default();
        options.queues = vec![QUEUE.into(), "default".into()];
        options.worker_name = Some(format!("rust-durable-{}", Uuid::new_v4()));
        options.polling_only = true;
        options.poll_interval = Some(Duration::from_millis(20));
        let worker = Worker::new(harness.pool.clone(), options).unwrap();
        let parent = harness.enqueue("parent", json!(20)).await;
        let activations = Arc::new(AtomicUsize::new(0));
        let counted = Arc::clone(&activations);
        worker.handle("parent", move |input: i64, context: HandlerContext| {
            let first = counted.fetch_add(1, Ordering::SeqCst) == 0;
            async move {
                // The first activation acts as an earlier SDK, which put a child with no queue on
                // `default`. The replay names no queue, so it keeps the queue of the stored child.
                let queue = first.then(|| "default".to_string());
                let options = {
                    let mut enqueue_options = EnqueueOptions::default();
                    enqueue_options.queue = queue;
                    enqueue_options.max_attempts = 1;
                    enqueue_options
                };
                if set {
                    let mut child = ChildTaskRequest::new("double", "double", &input).unwrap();
                    child.options = options;
                    let results = context.run_children_all(vec![child]).await?;
                    return Ok(results["double"].clone());
                }
                let doubled: i64 = context.run_child("double", "double", &input, options).await?;
                Ok(json!(doubled))
            }
        });
        worker.handle("double", |input: i64, _| async move { Ok(input * 2) });
        for _ in 0..3 {
            assert!(worker.run_once().await.unwrap(), "run_once() processed nothing");
        }
        assert_eq!(activations.load(Ordering::SeqCst), 2);
        assert_eq!(harness.state(parent).await, TaskState::Succeeded);
        assert_eq!(harness.result(parent).await, Some(json!(40)));
        assert_eq!(
            child_queues(&harness, parent).await,
            BTreeMap::from([("double".into(), "default".into())])
        );
    }
}

#[tokio::test]
async fn run_children_reports_how_each_child_ended() {
    let Some(harness) = harness("durable_run_children").await else { return };
    let parent = harness.enqueue("fan-out", Value::Null).await;
    let outcomes = Arc::new(Mutex::new(None));
    let recorded = Arc::clone(&outcomes);
    harness.worker.handle("fan-out", move |_: Value, context: HandlerContext| {
        let recorded = Arc::clone(&recorded);
        async move {
            let children = vec![
                child("ok", "succeed", json!(7)),
                child("broken", "fail", Value::Null),
                child("stopped", "cancelled", Value::Null),
            ];
            let settled = context.run_children(children).await?;
            *recorded.lock().unwrap() = Some(settled);
            Ok(json!("settled"))
        }
    });
    harness.worker.handle("succeed", |input: i64, _| async move { Ok(input) });
    harness.worker.handle("fail", |_: Value, _| async move {
        Err::<Value, _>(HandlerError::named("Broken", "child failed"))
    });
    let (started, mut cancellable) = mpsc::unbounded_channel();
    harness.worker.handle("cancelled", move |_: Value, context: HandlerContext| {
        let started = started.clone();
        async move {
            let _ = started.send(context.task().id);
            context.cancellation().cancelled().await;
            Err::<Value, _>(HandlerError::new("cancelled"))
        }
    });
    let (stop, running) = harness.run();
    let stopped = tokio::time::timeout(WAIT, cancellable.recv()).await.unwrap().unwrap();
    harness.queue.cancel(stopped, Some("test"), Some("not needed")).await.unwrap();
    harness.wait_for(parent, TaskState::Succeeded).await;
    stop.send(()).unwrap();
    running.await.unwrap().unwrap();
    let outcomes = outcomes.lock().unwrap().take().expect("the parent resumed");
    assert_eq!(outcomes["ok"], ChildOutcome::Succeeded(json!(7)));
    let ChildOutcome::Failed(failure) = &outcomes["broken"] else {
        panic!("broken ended {:?}", outcomes["broken"])
    };
    assert_eq!((failure.name.as_str(), failure.message.as_str()), ("Broken", "child failed"));
    assert_eq!(outcomes["stopped"], ChildOutcome::Canceled);
}

#[tokio::test]
async fn run_children_all_returns_every_result_by_name() {
    let Some(harness) = harness("durable_run_children_all").await else { return };
    let parent = harness.enqueue("sum", Value::Null).await;
    harness.worker.handle("sum", |_: Value, context: HandlerContext| async move {
        let children = vec![child("a", "square", json!(3)), child("b", "square", json!(4))];
        let results = context.run_children_all(children).await?;
        Ok(json!({ "a": results["a"], "b": results["b"] }))
    });
    harness.worker.handle("square", |input: i64, _| async move { Ok(input * input) });
    let (stop, running) = harness.run();
    harness.wait_for(parent, TaskState::Succeeded).await;
    stop.send(()).unwrap();
    running.await.unwrap().unwrap();
    assert_eq!(harness.result(parent).await, Some(json!({ "a": 9, "b": 16 })));
}

#[tokio::test]
async fn children_of_a_contracted_type_carry_its_current_contract() {
    let Some(harness) = harness("durable_contracted_children").await else { return };
    sync_contract(&harness, "counted", "v1", vec![("v1", counted_contract(4096))]).await;
    // A task makes one child-set call, so each set mode gets its own parent.
    let single = harness.enqueue("single-parent", Value::Null).await;
    let settled = harness.enqueue("settled-parent", Value::Null).await;
    let all = harness.enqueue("all-parent", Value::Null).await;
    harness.worker.handle("single-parent", |_: Value, context: HandlerContext| async move {
        let one: i64 =
            context.run_child("one", "counted", &json!({ "n": 1 }), children_options()).await?;
        Ok(json!(one))
    });
    harness.worker.handle("settled-parent", |_: Value, context: HandlerContext| async move {
        let settled =
            context.run_children(vec![child("two", "counted", json!({ "n": 2 }))]).await?;
        let ChildOutcome::Succeeded(two) = &settled["two"] else {
            panic!("two ended {:?}", settled["two"])
        };
        Ok(two.clone())
    });
    harness.worker.handle("all-parent", |_: Value, context: HandlerContext| async move {
        let all = context
            .run_children_all(vec![
                child("three", "counted", json!({ "n": 3 })),
                child("four", "counted", json!({ "n": 4 })),
            ])
            .await?;
        Ok(json!([all["three"], all["four"]]))
    });
    harness.worker.handle("counted", |input: Value, _| async move { Ok(input["n"].clone()) });
    let (stop, running) = harness.run();
    for parent in [single, settled, all] {
        harness.wait_for(parent, TaskState::Succeeded).await;
    }
    stop.send(()).unwrap();
    running.await.unwrap().unwrap();
    assert_eq!(harness.result(single).await, Some(json!(1)));
    assert_eq!(harness.result(settled).await, Some(json!(2)));
    assert_eq!(harness.result(all).await, Some(json!([3, 4])));
    let stamp = json!(["v1", 4096, 2048, ["secret"], ["token"]]);
    let stamps = child_stamps(&harness, "counted").await;
    assert_eq!(stamps.keys().collect::<Vec<_>>(), ["four", "one", "three", "two"]);
    assert!(stamps.values().all(|value| *value == stamp), "children were stamped {stamps:?}");
}

#[tokio::test]
async fn a_child_payload_its_contract_rejects_fails_before_any_write() {
    let Some(harness) = harness("durable_child_contract_validation").await else { return };
    sync_contract(&harness, "counted", "v1", vec![("v1", counted_contract(4096))]).await;
    let task = harness.enqueue("reject", Value::Null).await;
    harness.worker.handle("reject", |_: Value, context: HandlerContext| async move {
        let rejected = |error: &Error| {
            matches!(error, Error::ContractValidation { task_type, version }
                if task_type == "counted" && version == "v1")
        };
        let wrong = json!({ "n": "one" });
        let checks = [
            context
                .run_child::<_, Value>("one", "counted", &wrong, children_options())
                .await
                .is_err_and(|e| rejected(&e)),
            context
                .run_children(vec![
                    child("fine", "counted", json!({ "n": 1 })),
                    child("wrong", "counted", wrong),
                ])
                .await
                .is_err_and(|e| rejected(&e)),
        ];
        Ok(json!(checks))
    });
    harness.run_once().await;
    assert_eq!(harness.result(task).await, Some(json!([true, true])));
    assert!(child_stamps(&harness, "counted").await.is_empty());
}

#[tokio::test]
async fn a_replayed_parent_joins_children_created_under_an_older_contract() {
    let Some(harness) = harness("durable_child_contract_replay").await else { return };
    sync_contract(&harness, "counted", "v1", vec![("v1", counted_contract(4096))]).await;
    let single = harness.enqueue("single-parent", Value::Null).await;
    let set = harness.enqueue("set-parent", Value::Null).await;
    let runs = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&runs);
    harness.worker.handle("single-parent", move |_: Value, context: HandlerContext| {
        counted.fetch_add(1, Ordering::SeqCst);
        async move {
            let one: i64 =
                context.run_child("one", "counted", &json!({ "n": 1 }), children_options()).await?;
            Ok(json!(one))
        }
    });
    harness.worker.handle("set-parent", |_: Value, context: HandlerContext| async move {
        let all = context
            .run_children_all(vec![
                child("two", "counted", json!({ "n": 2 })),
                child("three", "counted", json!({ "n": 3 })),
            ])
            .await?;
        Ok(json!([all["two"], all["three"]]))
    });
    // Each parent's first attempt creates its children under v1 and suspends.
    harness.run_once().await;
    harness.run_once().await;
    assert_eq!(harness.state(single).await, TaskState::Blocked);
    assert_eq!(harness.state(set).await, TaskState::Blocked);
    // v2 accepts every payload with a different limit, so each current request differs from the
    // accepted one.
    let mut v2 = counted_contract(8192);
    v2.payload_schema = json!(true);
    sync_contract(&harness, "counted", "v2", vec![("v1", counted_contract(4096)), ("v2", v2)])
        .await;
    harness.worker.handle("counted", |input: Value, _| async move { Ok(input["n"].clone()) });
    let (stop, running) = harness.run();
    harness.wait_for(single, TaskState::Succeeded).await;
    harness.wait_for(set, TaskState::Succeeded).await;
    stop.send(()).unwrap();
    running.await.unwrap().unwrap();
    assert_eq!(harness.result(single).await, Some(json!(1)));
    assert_eq!(harness.result(set).await, Some(json!([2, 3])));
    assert_eq!(runs.load(Ordering::SeqCst), 2, "the single-child parent never replayed");
    let stamp = json!(["v1", 4096, 2048, ["secret"], ["token"]]);
    let stamps = child_stamps(&harness, "counted").await;
    assert_eq!(stamps.len(), 3, "a replay created another child: {stamps:?}");
    assert!(stamps.values().all(|value| *value == stamp), "children were stamped {stamps:?}");
}

#[tokio::test]
async fn a_replayed_parent_keeps_a_child_its_new_contract_would_reject() {
    let Some(harness) = harness("durable_child_contract_narrowed").await else { return };
    sync_contract(&harness, "counted", "v1", vec![("v1", counted_contract(4096))]).await;
    let parent = harness.enqueue("narrowed-parent", Value::Null).await;
    harness.worker.handle("narrowed-parent", |_: Value, context: HandlerContext| async move {
        let one: i64 =
            context.run_child("one", "counted", &json!({ "n": 1 }), children_options()).await?;
        Ok(json!(one))
    });
    harness.run_once().await;
    // v2 no longer accepts the payload `one` was created with.
    let mut v2 = counted_contract(4096);
    v2.payload_schema = json!({ "type": "object", "required": ["m"] });
    sync_contract(&harness, "counted", "v2", vec![("v1", counted_contract(4096)), ("v2", v2)])
        .await;
    harness.worker.handle("counted", |input: Value, _| async move { Ok(input["n"].clone()) });
    let (stop, running) = harness.run();
    harness.wait_for(parent, TaskState::Succeeded).await;
    stop.send(()).unwrap();
    running.await.unwrap().unwrap();
    assert_eq!(harness.result(parent).await, Some(json!(1)));
    assert_eq!(child_stamps(&harness, "counted").await["one"][0], json!("v1"));
}

#[tokio::test]
async fn identical_replayed_calls_share_one_call_across_a_contract_change() {
    let Some(harness) =
        harness_with("durable_child_contract_advance", WorkerOptions::default()).await
    else {
        return;
    };
    sync_contract(&harness, "counted", "v1", vec![("v1", counted_contract(4096))]).await;
    let parent = harness.enqueue("advanced-parent", Value::Null).await;
    let (events, mut replay) = mpsc::unbounded_channel::<&'static str>();
    let notify = || Arc::new(tokio::sync::Notify::new());
    let (locked, advanced) = (notify(), notify());
    let attempts = Arc::new(AtomicUsize::new(0));
    let handler_notices = (Arc::clone(&locked), Arc::clone(&advanced));
    let pool = harness.pool.clone();
    harness.worker.handle("advanced-parent", move |_: Value, context: HandlerContext| {
        let replaying = attempts.fetch_add(1, Ordering::SeqCst) > 0;
        let (locked, advanced) = handler_notices.clone();
        let (events, pool) = (events.clone(), pool.clone());
        async move {
            let payload = json!({ "n": 1 });
            let one =
                || context.run_child::<_, i64>("one", "counted", &payload, children_options());
            if !replaying {
                return Ok(json!(one().await?));
            }
            events.send("replaying").unwrap();
            locked.notified().await;
            // The first call loads the current contract, then waits on the parent's locked row.
            let cloned = context.clone();
            let mut first = tokio::spawn(async move {
                cloned
                    .run_child::<_, i64>("one", "counted", &json!({ "n": 1 }), children_options())
                    .await
            });
            events.send("first").unwrap();
            advanced.notified().await;
            // The second, identical call loads a newer contract while the first is in flight.
            let second = one();
            tokio::pin!(second);
            // The second call holds a pooled connection from its first poll until its lookup
            // returns, and it joins the first call without yielding in between. Only the first
            // call's blocked statement and the reserved heartbeat connection then hold one. Every
            // other pool user borrows one only for a statement, so the count drops to 2 between
            // them.
            let in_use = || {
                let status = pool.status();
                status.size - status.available + status.waiting
            };
            let mut early = None;
            let joined = tokio::time::timeout(WAIT, async {
                loop {
                    tokio::select! {
                        biased;
                        outcome = &mut second => {
                            early = Some(outcome);
                            return;
                        }
                        () = tokio::time::sleep(Duration::from_millis(10)) => {}
                    }
                    if in_use() <= 2 {
                        return;
                    }
                }
            })
            .await
            .is_ok();
            events.send("release").unwrap();
            let first = loop {
                tokio::select! {
                    biased;
                    outcome = &mut second, if early.is_none() => early = Some(outcome),
                    first = &mut first => break first.unwrap(),
                }
            };
            let shown = |outcome: Result<i64, Error>| match outcome {
                Ok(value) => json!(value),
                Err(error) => json!(error.to_string()),
            };
            let second = match early {
                Some(outcome) => shown(outcome),
                None => shown(tokio::time::timeout(WAIT, &mut second).await.unwrap()),
            };
            if !joined {
                return Ok(json!("the second call kept a connection while the first was blocked"));
            }
            Ok(json!([shown(first), second]))
        }
    });
    harness.worker.handle("counted", |input: Value, _| async move { Ok(input["n"].clone()) });
    harness.run_once().await;
    assert_eq!(harness.state(parent).await, TaskState::Blocked);
    let mut v2 = counted_contract(8192);
    v2.payload_schema = json!(true);
    let mut v3 = counted_contract(16384);
    v3.payload_schema = json!(true);
    let v1 = || ("v1", counted_contract(4096));
    sync_contract(&harness, "counted", "v2", vec![v1(), ("v2", v2.clone())]).await;
    let (stop, running) = harness.run();
    assert_eq!(replay.recv().await, Some("replaying"));
    let locker = harness.database.connect().await;
    locker.batch_execute("BEGIN").await.unwrap();
    locker
        .execute("SELECT 1 FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE", &[&parent])
        .await
        .unwrap();
    locked.notify_one();
    assert_eq!(replay.recv().await, Some("first"));
    // A transaction reads one snapshot of pg_stat_activity, so the locker cannot watch for waiters.
    let watcher = harness.database.connect().await;
    tokio::time::timeout(WAIT, async {
        loop {
            let waiting: i64 = watcher
                .query_one(
                    "SELECT count(*) FROM pg_stat_activity
                      WHERE datname = current_database() AND pid <> pg_backend_pid()
                        AND wait_event_type = 'Lock' AND query LIKE '%create_child_v2%'",
                    &[],
                )
                .await
                .unwrap()
                .get(0);
            if waiting > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the first call never waited on the parent's row");
    sync_contract(&harness, "counted", "v3", vec![v1(), ("v2", v2), ("v3", v3)]).await;
    advanced.notify_one();
    assert_eq!(replay.recv().await, Some("release"));
    locker.batch_execute("COMMIT").await.unwrap();
    harness.wait_for(parent, TaskState::Succeeded).await;
    stop.send(()).unwrap();
    running.await.unwrap().unwrap();
    assert_eq!(harness.result(parent).await, Some(json!([1, 1])));
    let stamps = child_stamps(&harness, "counted").await;
    assert_eq!(stamps.len(), 1, "a replay created another child: {stamps:?}");
    assert_eq!(stamps["one"][0], json!("v1"));
}

#[tokio::test]
async fn continue_as_new_stops_the_handler_and_starts_a_new_task() {
    let Some(harness) = harness("durable_continue").await else { return };
    let client = harness.database.connect().await;
    client
        .batch_execute(
            r#"SELECT * FROM workhorse.sync_budgets_v1('test', '[
              {"name":"provider","rate":{"limit":1,"intervalMs":86400000,"burst":1}}]')"#,
        )
        .await
        .unwrap();
    let task = harness.enqueue("report", Value::Null).await;
    harness.worker.handle("report", |_: Value, context: HandlerContext| async move {
        context
            .checkpoint_with_permit(
                "page",
                workhorse::CheckpointPermit::new("provider"),
                || async {
                    assert!(matches!(
                        context.continue_as_new(&"early").await,
                        Err(Error::InvalidArgument(_))
                    ));
                    Ok(1)
                },
            )
            .await?;
        context.continue_as_new(&json!("next")).await?;
        Ok(json!("unreachable"))
    });
    harness.run_once().await;
    assert_eq!(harness.state(task).await, TaskState::Succeeded);
    let next = client
        .query_one(
            "SELECT payload FROM workhorse.task JOIN workhorse.task_runtime ON id = task_id WHERE state = 'ready'",
            &[],
        )
        .await
        .unwrap();
    assert_eq!(next.get::<_, Value>(0), json!("next"));
}

#[tokio::test]
async fn continue_as_new_at_limit() {
    let Some(harness) = harness("durable_continue_limit").await else { return };
    let task = harness.enqueue("report", Value::Null).await;
    let client = harness.database.connect().await;
    client
        .execute(
            "INSERT INTO workhorse.task_continuation(task_id, root_task_id, generation, predecessor_task_id)
             VALUES ($1, gen_random_uuid(), 100, gen_random_uuid())",
            &[&task],
        )
        .await
        .unwrap();
    harness.worker.handle("report", |_: Value, context: HandlerContext| async move {
        assert!(matches!(
            context.continue_as_new(&json!("next")).await,
            Err(Error::LimitExceeded { operation: Operation::ContinueAsNew, .. })
        ));
        Ok(json!("finished"))
    });
    harness.run_once().await;
    assert_eq!(harness.state(task).await, TaskState::Succeeded);
}

#[tokio::test]
async fn cooldown_returns_the_effective_end_only_for_a_rate_budget() {
    let Some(harness) = harness("durable_cooldown").await else { return };
    let client = harness.database.connect().await;
    client
        .batch_execute(
            r#"SELECT * FROM workhorse.sync_budgets_v1('test', '[
                {"name":"vendor","rate":{"limit":1,"intervalMs":1000,"burst":1}},
                {"name":"slots","maxActive":1}]')"#,
        )
        .await
        .unwrap();
    let task = harness.enqueue("report", Value::Null).await;
    let (send, mut receive) = mpsc::unbounded_channel();
    harness.worker.handle("report", move |_: Value, context: HandlerContext| {
        let send = send.clone();
        async move {
            assert_eq!(context.cooldown("missing", HOUR).await?, None);
            assert_eq!(context.cooldown("slots", HOUR).await?, None);
            let until = context.cooldown("vendor", HOUR).await?.unwrap();
            assert_eq!(context.cooldown("vendor", Duration::from_micros(500)).await?, Some(until));
            send.send(context).unwrap();
            Ok(until)
        }
    });
    harness.run_once().await;
    assert_eq!(harness.state(task).await, TaskState::Succeeded);
    let stored: chrono::DateTime<Utc> = client
        .query_one(
            "SELECT refilled_at FROM workhorse.budget_bucket WHERE budget_name = 'vendor'",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(harness.result(task).await, Some(json!(stored)));
    let expired = receive.try_recv().unwrap();
    assert!(matches!(
        expired.cooldown("vendor", HOUR).await,
        Err(Error::LeaseLost { operation: Operation::Cooldown, .. })
    ));
}

#[tokio::test]
async fn progress_round_trips_and_a_quick_change_is_rate_limited() {
    let Some(harness) = harness("durable_progress").await else { return };
    let task = harness.enqueue("report", Value::Null).await;
    const RESTAMP: &str = "UPDATE workhorse.task_progress
                              SET updated_at = clock_timestamp() + interval '1 second'
                            WHERE task_id = $1";
    let restamp = Arc::new(harness.database.connect().await);
    harness.worker.handle("report", move |_: Value, context: HandlerContext| {
        let restamp = Arc::clone(&restamp);
        async move {
            assert_eq!(context.get_progress::<Value>().await?, None);
            context.set_progress(&json!({ "done": 1 })).await?;
            // An identical value is unchanged, so it is never rate limited.
            context.set_progress(&json!({ "done": 1 })).await?;
            // The window must not depend on how long the calls above took on a loaded runner.
            restamp.execute(RESTAMP, &[&context.task().id]).await.unwrap();
            let limited = context.set_progress(&json!({ "done": 2 })).await;
            let Err(Error::ProgressRateLimited { retry_after }) = limited else {
                panic!("a quick change returned {limited:?}")
            };
            assert!(retry_after > Duration::ZERO);
            Ok(context.get_progress::<Value>().await?)
        }
    });
    harness.run_once().await;
    assert_eq!(harness.result(task).await, Some(json!({ "done": 1 })));
    let progress = harness.admin.get_progress(task).await.unwrap().unwrap();
    assert_eq!((progress.value, progress.revision), (json!({ "done": 1 }), 1));
}

#[tokio::test]
async fn a_different_request_under_a_retained_name_conflicts() {
    let Some(harness) = harness("durable_conflict").await else { return };
    let task = harness.enqueue("nap", Value::Null).await;
    let runs = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&runs);
    harness.worker.handle("nap", move |_: Value, context: HandlerContext| {
        let run = counted.fetch_add(1, Ordering::SeqCst);
        async move {
            if run == 0 {
                context.sleep("nap", HOUR).await?;
                return Ok(Value::Null);
            }
            // The replay asks the retained relative wait for an absolute wake time.
            let slept = context.sleep_until("nap", Utc::now() + chrono::Duration::hours(1)).await;
            let conflicted =
                matches!(&slept, Err(Error::Conflict { operation: Operation::Sleep, name }) if name == "nap");
            Ok(json!(conflicted))
        }
    });
    harness.run_once().await;
    harness.wake(task).await;
    harness.run_once().await;
    assert_eq!(harness.result(task).await, Some(json!(true)));
}

// SM-1164: the worker failed any error named after a conflict class for good. It now reads the
// marker that converting `Error::Conflict` sets, so an application error that only shares a
// conflict's name retries under the task's policy.
#[tokio::test]
async fn only_a_converted_conflict_fails_without_a_retry() {
    let Some(harness) = harness("durable_conflict_marker").await else { return };
    let options = || {
        let mut enqueue_options = EnqueueOptions::default();
        enqueue_options.max_attempts = 3;
        enqueue_options
    };
    let named = harness.queue.enqueue("named", &Value::Null, options()).await.unwrap().task_id;
    let replayed =
        harness.queue.enqueue("replayed", &Value::Null, options()).await.unwrap().task_id;
    harness.worker.handle("named", |_: Value, _| async {
        Err::<Value, _>(HandlerError::named("WaitConflictError", "upstream briefly unavailable"))
    });
    let runs = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&runs);
    harness.worker.handle("replayed", move |_: Value, context: HandlerContext| {
        let run = counted.fetch_add(1, Ordering::SeqCst);
        async move {
            if run == 0 {
                context.sleep("nap", HOUR).await?;
            } else {
                context.sleep_until("nap", Utc::now() + chrono::Duration::hours(1)).await?;
            }
            Ok(Value::Null)
        }
    });
    harness.run_once().await;
    harness.run_once().await;
    harness.wake(replayed).await;
    harness.run_once().await;

    let named = harness.admin.get_task(named).await.unwrap().expect("task exists");
    assert_ne!(named.state, TaskState::Failed, "a named application error failed for good");
    assert_eq!(named.current_attempt, 2);
    assert_eq!(named.error.expect("the attempt recorded its error")["name"], "WaitConflictError");
    let replayed = harness.admin.get_task(replayed).await.unwrap().expect("task exists");
    assert_eq!(replayed.state, TaskState::Failed);
    assert_eq!(replayed.current_attempt, 1);
    assert_eq!(
        replayed.error.expect("the conflict recorded its error")["name"],
        "WaitConflictError"
    );
}

// SM-1263: a deploy changes the input of a stored checkpoint. The replay fails the task at once,
// keeps the current attempt, and does not run the operation again.
#[tokio::test]
async fn a_changed_checkpoint_input_fails_the_task_on_replay() {
    let Some(harness) = harness("durable_checkpoint_input").await else { return };
    let mut options = EnqueueOptions::default();
    options.max_attempts = 3;
    let task = harness.queue.enqueue("charge", &Value::Null, options).await.unwrap().task_id;
    let runs = Arc::new(AtomicUsize::new(0));
    let operations = Arc::new(AtomicUsize::new(0));
    let (counted_runs, counted) = (Arc::clone(&runs), Arc::clone(&operations));
    harness.worker.handle("charge", move |_: Value, context: HandlerContext| {
        let run = counted_runs.fetch_add(1, Ordering::SeqCst);
        let counted = Arc::clone(&counted);
        async move {
            // The deploy between the two runs adds a discount before the charge.
            let amount = if run == 0 { 1000 } else { 900 };
            let input = json!({ "amountCents": amount, "currency": "EUR" });
            let charged: Value = context
                .checkpoint_with_input("charge-card", &input, || async move {
                    counted.fetch_add(1, Ordering::SeqCst);
                    Ok(json!({ "charged": amount }))
                })
                .await?;
            context.sleep("receipt", HOUR).await?;
            Ok(charged)
        }
    });
    harness.run_once().await;
    let saved = harness.admin.get_checkpoint(task, "charge-card").await.unwrap().unwrap();
    let stored = checkpoint_input_fingerprint(&json!({ "currency": "EUR", "amountCents": 1000 }));
    assert_eq!(saved.input_fingerprint, Some(stored.unwrap()));
    harness.wake(task).await;
    harness.run_once().await;

    let failed = harness.admin.get_task(task).await.unwrap().expect("task exists");
    assert_eq!(failed.state, TaskState::Failed);
    assert_eq!(failed.current_attempt, 1);
    let error = failed.error.expect("the conflict recorded its error");
    assert_eq!(error["name"], "CheckpointInputConflictError");
    assert_eq!(operations.load(Ordering::SeqCst), 1);
}

// A NULL fingerprint on either side never conflicts, and key order does not change a fingerprint.
#[tokio::test]
async fn a_checkpoint_input_is_compared_only_when_both_sides_have_one() {
    let Some(harness) = harness("durable_checkpoint_input_optional").await else { return };
    let task = harness.enqueue("lookup", Value::Null).await;
    let runs = Arc::new(AtomicUsize::new(0));
    let operations = Arc::new(AtomicUsize::new(0));
    let (counted_runs, counted) = (Arc::clone(&runs), Arc::clone(&operations));
    harness.worker.handle("lookup", move |_: Value, context: HandlerContext| {
        let run = counted_runs.fetch_add(1, Ordering::SeqCst);
        let counted = Arc::clone(&counted);
        async move {
            let op = |value: i64| {
                let counted = Arc::clone(&counted);
                move || async move {
                    counted.fetch_add(1, Ordering::SeqCst);
                    Ok(value)
                }
            };
            let charge = json!({ "amountCents": 1000, "currency": "EUR" });
            let reordered = json!({ "currency": "EUR", "amountCents": 1000 });
            let other = json!({ "amountCents": 900 });
            let values: [i64; 3] = if run == 0 {
                let plain: i64 = context.checkpoint("plain", op(1)).await?;
                let charged = context.checkpoint_with_input("charged", &charge, op(2)).await?;
                let same = context.checkpoint_with_input("same", &charge, op(3)).await?;
                context.sleep("pause", HOUR).await?;
                [plain, charged, same]
            } else {
                // The stored checkpoint has no input, the call has no input, and the inputs match.
                let plain = context.checkpoint_with_input("plain", &other, op(10)).await?;
                let charged = context.checkpoint("charged", op(20)).await?;
                let same = context.checkpoint_with_input("same", &reordered, op(30)).await?;
                [plain, charged, same]
            };
            Ok(json!(values))
        }
    });
    harness.run_once().await;
    let plain = harness.admin.get_checkpoint(task, "plain").await.unwrap().unwrap();
    assert_eq!(plain.input_fingerprint, None);
    harness.wake(task).await;
    harness.run_once().await;
    assert_eq!(harness.state(task).await, TaskState::Succeeded);
    assert_eq!(harness.result(task).await, Some(json!([1, 2, 3])));
    assert_eq!(operations.load(Ordering::SeqCst), 3);
}

// A checkpoint that another writer stores while the operation runs makes save_checkpoint_v2
// return input_conflict, which settles as the same terminal conflict.
#[tokio::test]
async fn a_save_that_meets_a_different_stored_input_conflicts() {
    let Some(harness) = harness("durable_checkpoint_input_save").await else { return };
    let mut options = EnqueueOptions::default();
    options.max_attempts = 3;
    let task = harness.queue.enqueue("raced", &Value::Null, options).await.unwrap().task_id;
    let other = checkpoint_input_fingerprint(&json!({ "amountCents": 900 })).unwrap();
    let database = harness.database.url().to_owned();
    harness.worker.handle("raced", move |_: Value, context: HandlerContext| {
        let (database, other) = (database.clone(), other.clone());
        async move {
            let task_id = context.task().id;
            let input = json!({ "amountCents": 1000 });
            let value: Value = context
                .checkpoint_with_input("charge-card", &input, || async move {
                    let (client, connection) =
                        tokio_postgres::connect(&database, NoTls).await.unwrap();
                    tokio::spawn(connection);
                    client
                        .execute(
                            "INSERT INTO workhorse.task_checkpoint(task_id, checkpoint_name,
                               checkpoint_value, attempt, fence_token, worker_id, input_fingerprint)
                             VALUES ($1, 'charge-card', '1'::jsonb, 1, 1, 'other', $2)",
                            &[&task_id, &other],
                        )
                        .await
                        .unwrap();
                    Ok(json!(1))
                })
                .await?;
            Ok(value)
        }
    });
    harness.run_once().await;
    let failed = harness.admin.get_task(task).await.unwrap().expect("task exists");
    assert_eq!(failed.state, TaskState::Failed);
    assert_eq!(failed.current_attempt, 1);
    let error = failed.error.expect("the conflict recorded its error");
    assert_eq!(error["name"], "CheckpointInputConflictError");
}

// A handler panic fails its attempt, even when it follows the shutdown cancellation. Only an
// ordinary error after that cancellation returns the task without an attempt.
#[tokio::test]
async fn a_panic_after_the_shutdown_fails_its_attempt() {
    let Some(harness) = harness("durable_shutdown_panic").await else { return };
    let mut options = EnqueueOptions::default();
    options.max_attempts = 1;
    let task = harness.queue.enqueue("panicking", &Value::Null, options).await.unwrap().task_id;
    let worker = Worker::new(harness.pool.clone(), {
        let mut worker_options = WorkerOptions::default();
        worker_options.queues = vec![QUEUE.into()];
        worker_options.worker_name = Some(format!("rust-shutdown-panic-{}", Uuid::new_v4()));
        worker_options.polling_only = true;
        worker_options.poll_interval = Some(Duration::from_millis(20));
        worker_options.shutdown_grace_period = Duration::from_millis(50);
        worker_options
    })
    .unwrap();
    let (started, mut handler_started) = tokio::sync::watch::channel(false);
    worker.handle("panicking", move |_: Value, context: HandlerContext| {
        let started = started.clone();
        async move {
            let _ = started.send(true);
            context.cancellation().cancelled().await;
            panic!("the unwind failed");
            #[allow(unreachable_code)]
            Ok(Value::Null)
        }
    });
    let (stop, stopped) = oneshot::channel::<()>();
    let running = tokio::spawn({
        let worker = worker.clone();
        async move {
            worker
                .run(async move {
                    let _ = stopped.await;
                })
                .await
        }
    });
    handler_started.wait_for(|started| *started).await.unwrap();
    stop.send(()).unwrap();
    running.await.unwrap().unwrap();
    assert_eq!(harness.state(task).await, TaskState::Failed);
}

/// ADR 0117: a result that fails its result contract after the shutdown cancellation returns the
/// task to its queue, and the task keeps its attempt. Before, the worker failed the attempt.
#[tokio::test]
async fn a_result_that_fails_its_contract_after_the_shutdown_releases_its_task() {
    let Some(harness) = harness("durable_shutdown_contract").await else { return };
    let contracts = BTreeMap::from([("contracted".to_string(), {
        let mut task_type_contracts = TaskTypeContracts::default();
        task_type_contracts.current_version = "v1".into();
        task_type_contracts.versions = BTreeMap::from([("v1".to_string(), {
            let mut task_contract_version = TaskContractVersion::default();
            task_contract_version.result_schema = json!({"type": "string"});
            task_contract_version
        })]);
        task_type_contracts
    })]);
    harness.queue.sync_contracts(&contracts).await.unwrap();
    let mut options = EnqueueOptions::default();
    options.max_attempts = 1;
    let task = harness.queue.enqueue("contracted", &json!({}), options).await.unwrap().task_id;
    let worker = Worker::new(harness.pool.clone(), {
        let mut worker_options = WorkerOptions::default();
        worker_options.queues = vec![QUEUE.into()];
        worker_options.worker_name = Some(format!("rust-shutdown-contract-{}", Uuid::new_v4()));
        worker_options.polling_only = true;
        worker_options.poll_interval = Some(Duration::from_millis(20));
        worker_options.shutdown_grace_period = Duration::from_millis(50);
        worker_options
    })
    .unwrap();
    let (started, mut handler_started) = tokio::sync::watch::channel(false);
    worker.handle("contracted", move |_: Value, context: HandlerContext| {
        let started = started.clone();
        async move {
            let _ = started.send(true);
            context.cancellation().cancelled().await;
            Ok(json!(1))
        }
    });
    let (stop, stopped) = oneshot::channel::<()>();
    let running = tokio::spawn({
        let worker = worker.clone();
        async move {
            worker
                .run(async move {
                    let _ = stopped.await;
                })
                .await
        }
    });
    handler_started.wait_for(|started| *started).await.unwrap();
    stop.send(()).unwrap();
    running.await.unwrap().unwrap();
    let snapshot = harness.admin.get_task(task).await.unwrap().unwrap();
    assert_eq!(snapshot.state, TaskState::Ready);
    assert_eq!(snapshot.current_attempt, 1);
}

/// ADR 0117: each batch member records the return of the batch callback and its failure before
/// the failure evidence write. A stop during that write cannot turn the failure into a release, and
/// the task keeps the error of the callback, not the cancellation.
#[tokio::test]
async fn a_stop_during_the_batch_failure_evidence_keeps_the_failure() {
    stop_during_batch_failure_evidence(
        "durable_shutdown_batch_evidence",
        false,
        "Error",
        "batch handler for late-batch returned 0 outcomes for 2 tasks",
    )
    .await;
}

#[tokio::test]
async fn a_stop_during_the_batch_failure_evidence_keeps_a_batch_panic() {
    stop_during_batch_failure_evidence(
        "durable_shutdown_batch_panic",
        true,
        "HandlerPanic",
        "batch handler for late-batch panicked: the batch failed",
    )
    .await;
}

async fn stop_during_batch_failure_evidence(
    name: &str,
    panics: bool,
    error_name: &str,
    message: &str,
) {
    let Some(harness) = harness(name).await else { return };
    let setup = harness.database.connect().await;
    setup
        .batch_execute(
            "CREATE FUNCTION public.hold_batch_failure() RETURNS trigger LANGUAGE plpgsql AS $$
             BEGIN PERFORM pg_advisory_xact_lock(921933); RETURN NEW; END $$;
             CREATE TRIGGER hold_batch_failure BEFORE INSERT ON workhorse.task_event
             FOR EACH ROW WHEN (NEW.event_type = 'batch_failed')
             EXECUTE FUNCTION public.hold_batch_failure();
             SELECT pg_advisory_lock(921933);",
        )
        .await
        .unwrap();
    let mut options = EnqueueOptions::default();
    options.max_attempts = 1;
    let mut tasks = Vec::new();
    for _ in 0..2 {
        tasks.push(
            harness
                .queue
                .enqueue("late-batch", &Value::Null, options.clone())
                .await
                .unwrap()
                .task_id,
        );
    }
    let worker = Worker::new(harness.pool.clone(), {
        let mut worker_options = WorkerOptions::default();
        worker_options.queues = vec![QUEUE.into()];
        worker_options.worker_name = Some(format!("rust-shutdown-batch-{}", Uuid::new_v4()));
        worker_options.polling_only = true;
        worker_options.poll_interval = Some(Duration::from_millis(20));
        worker_options.concurrency = 2;
        worker_options.shutdown_grace_period = Duration::from_millis(1);
        worker_options
    })
    .unwrap();
    let cancelled_at_return = Arc::new(AtomicUsize::new(0));
    let seen = Arc::clone(&cancelled_at_return);
    let batch = BatchOptions::new(2, Duration::from_secs(60));
    worker.handle_batch("late-batch", batch, move |items: Vec<BatchItem<Value>>| {
        let seen = Arc::clone(&seen);
        async move {
            let cancelled =
                items.iter().filter(|item| item.context.cancellation().is_cancelled()).count();
            seen.fetch_add(cancelled, Ordering::SeqCst);
            assert!(!panics, "the batch failed");
            // No outcome for two members fails the whole batch.
            Vec::<BatchResult<Value>>::new()
        }
    });
    let (stop, stopped) = oneshot::channel::<()>();
    let running = tokio::spawn({
        let worker = worker.clone();
        async move {
            worker
                .run(async move {
                    let _ = stopped.await;
                })
                .await
        }
    });
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let waiting: i64 = setup
            .query_one(
                "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()
                   AND wait_event = 'advisory' AND query LIKE '%record_batch_failure_v1%'",
                &[],
            )
            .await
            .unwrap()
            .get(0);
        if waiting > 0 {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "the failure evidence never waited");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    stop.send(()).unwrap();
    // The grace ends and the worker cancels both members while the evidence write still waits.
    tokio::time::sleep(Duration::from_millis(100)).await;
    setup.batch_execute("SELECT pg_advisory_unlock(921933)").await.unwrap();
    let _ = running.await.unwrap();
    assert_eq!(cancelled_at_return.load(Ordering::SeqCst), 0);
    for task in tasks {
        let snapshot = harness.admin.get_task(task).await.unwrap().unwrap();
        assert_eq!(snapshot.state, TaskState::Failed);
        let error = snapshot.error.expect("the failed task records its error");
        assert_eq!(error["name"], error_name, "{error}");
        assert_eq!(error["message"], message, "{error}");
    }
}

#[tokio::test]
async fn concurrent_calls_under_one_name_share_one_durable_write() {
    let Some(harness) = harness("durable_in_flight").await else { return };
    let task = harness.enqueue("shared", Value::Null).await;
    let operations = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&operations);
    harness.worker.handle("shared", move |_: Value, context: HandlerContext| {
        let counted = Arc::clone(&counted);
        async move {
            let op = |value: i64| {
                let counted = Arc::clone(&counted);
                move || async move {
                    counted.fetch_add(1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    Ok(value)
                }
            };
            let (first, second) =
                tokio::join!(context.checkpoint("once", op(1)), context.checkpoint("once", op(2)));
            let (first, second): (i64, i64) = (first?, second?);
            let (a, b) = tokio::join!(
                context.sleep("pause", Duration::from_secs(60)),
                context.sleep("pause", Duration::from_secs(120)),
            );
            let conflicted = [a, b]
                .into_iter()
                .filter_map(Result::err)
                .any(|error| matches!(error, Error::Conflict { operation: Operation::Sleep, .. }));
            Ok(json!([first, second, conflicted]))
        }
    });
    harness.run_once().await;
    // The second sleep conflicted and the first suspended, so the handler still returned.
    assert_eq!(operations.load(Ordering::SeqCst), 1);
    harness.wake(task).await;
    harness.run_once().await;
    let result = harness.result(task).await.unwrap();
    assert_eq!(result[0], result[1]);
    assert_eq!(result[2], json!(true), "a different concurrent sleep request did not conflict");
    assert_eq!(operations.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn batch_members_checkpoint_and_report_progress_independently() {
    let Some(harness) = harness("durable_batch").await else { return };
    let mut tasks = Vec::new();
    for payload in [1, 2] {
        tasks.push(harness.enqueue("batch", json!(payload)).await);
    }
    let options = BatchOptions::new(2, Duration::from_millis(500));
    harness.worker.handle_batch("batch", options, |items: Vec<BatchItem<i64>>| async move {
        let mut results = Vec::new();
        for item in items {
            let (payload, context) = (item.payload, item.context);
            let saved = context.checkpoint("scaled", || async move { Ok(payload * 10) }).await;
            let progress = context.set_progress(&json!({ "item": payload })).await;
            results.push(match (saved, progress) {
                (Ok(saved), Ok(())) => BatchResult::Succeeded(saved),
                (Err(error), _) => BatchResult::Failed(error),
                (_, Err(error)) => BatchResult::Failed(error.into()),
            });
        }
        results
    });
    let (stop, running) = harness.run();
    for task in &tasks {
        harness.wait_for(*task, TaskState::Succeeded).await;
    }
    stop.send(()).unwrap();
    running.await.unwrap().unwrap();
    for (task, payload) in tasks.into_iter().zip([1, 2]) {
        let saved = harness.admin.get_checkpoint(task, "scaled").await.unwrap().unwrap();
        assert_eq!(saved.value, json!(payload * 10));
        let progress = harness.admin.get_progress(task).await.unwrap().unwrap();
        assert_eq!(progress.value, json!({ "item": payload }));
    }
}

#[tokio::test]
async fn invalid_requests_fail_before_reaching_postgresql() {
    let Some(harness) = harness("durable_validation").await else { return };
    let task = harness.enqueue("validate", Value::Null).await;
    harness.worker.handle("validate", |_: Value, context: HandlerContext| async move {
        let invalid = |error: &Error| matches!(error, Error::InvalidArgument(_));
        let far = Utc::now() + chrono::Duration::days(400);
        let large = json!("x".repeat(70_000));
        let many = (0..101).map(|n| child(&format!("c{n}"), "noop", Value::Null)).collect();
        let twins = vec![child("same", "noop", Value::Null), child("same", "noop", Value::Null)];
        let mut keyed = children_options();
        keyed.idempotency = Some(workhorse::Idempotency::new("key"));
        let checks = [
            context.sleep("", HOUR).await.is_err_and(|e| invalid(&e)),
            context.sleep("zero", Duration::ZERO).await.is_err_and(|e| invalid(&e)),
            context
                .sleep("fraction", Duration::from_micros(1500))
                .await
                .is_err_and(|e| invalid(&e)),
            context.sleep_until("far", far).await.is_err_and(|e| invalid(&e)),
            context.wait_for_signal::<Value>(" padded", None).await.is_err_and(|e| invalid(&e)),
            context
                .wait_for_human::<_, Value>("big", &large, None)
                .await
                .is_err_and(|e| invalid(&e)),
            context.run_children(twins).await.is_err_and(|e| invalid(&e)),
            matches!(
                context.run_children(many).await,
                Err(Error::LimitExceeded { operation: Operation::RunChildren, .. })
            ),
            context
                .run_child::<_, Value>("keyed", "noop", &Value::Null, keyed)
                .await
                .is_err_and(|e| invalid(&e)),
        ];
        Ok(json!(checks))
    });
    harness.run_once().await;
    assert_eq!(harness.result(task).await, Some(Value::Array(vec![json!(true); 9])));
    // Nothing reached PostgreSQL, so no wait and no child exists.
    assert!(harness.admin.list_waits(task).await.unwrap().is_empty());
}

#[tokio::test]
async fn single_child_rename_and_second_child() {
    for second in [false, true] {
        let Some(harness) = harness("durable_child_rename").await else { return };
        let parent = harness.enqueue("rename-parent", Value::Null).await;
        let runs = Arc::new(AtomicUsize::new(0));
        harness.worker.handle("rename-parent", move |_: Value, context: HandlerContext| {
            let runs = runs.clone();
            async move {
                let name = if runs.fetch_add(1, Ordering::SeqCst) == 0 { "a" } else { "b" };
                if second {
                    let _: Value = context
                        .run_child("a", "rename-child", &Value::Null, children_options())
                        .await?;
                }
                let result: Result<Value, Error> =
                    context.run_child(name, "rename-child", &Value::Null, children_options()).await;
                if name == "a" {
                    return Ok(result?);
                }
                let error = result.expect_err("a renamed call must be refused");
                let kind = match &error {
                    Error::Conflict { .. } => "conflict",
                    Error::LimitExceeded { .. } => "limit",
                    _ => "other",
                };
                Ok(json!({"kind": kind, "message": error.to_string()}))
            }
        });
        // Only the parent is registered until it has actually suspended.
        let (stop, running) = harness.run();
        harness.wait_for(parent, TaskState::Blocked).await;
        harness.worker.handle("rename-child", |_: Value, _| async { Ok(Value::Null) });
        harness.wait_for(parent, TaskState::Succeeded).await;
        stop.send(()).unwrap();
        running.await.unwrap().unwrap();
        let result = harness.result(parent).await.unwrap();
        assert_eq!(result["kind"], if second { "limit" } else { "conflict" });
        if !second {
            assert!(result["message"]
                .as_str()
                .unwrap()
                .contains("stored child \"a\", requested child \"b\""));
        }
        assert_eq!(
            harness
                .database
                .connect()
                .await
                .query_one(
                    "SELECT count(*) FROM workhorse.task_child WHERE parent_task_id = $1",
                    &[&parent]
                )
                .await
                .unwrap()
                .get::<_, i64>(0),
            1
        );
    }
}

/// A handler replays the same child calls on each attempt, so each child limit refusal ends the task
/// with no retry (SM-2025).
#[tokio::test]
async fn child_limit_refusals_and_a_changed_set() {
    for (shape, state, attempt, name) in [
        ("second-set", "failed", 1, "Error"),
        ("second-single", "failed", 1, "Error"),
        ("large-set", "failed", 1, "Error"),
        ("changed-set", "failed", 1, "ChildConflictError"),
    ] {
        let Some(harness) = harness("durable_child_limits").await else { return };
        let mut options = EnqueueOptions::default();
        options.max_attempts = 5;
        let parent =
            harness.queue.enqueue("agent-loop", &Value::Null, options).await.unwrap().task_id;
        let value = Arc::new(AtomicUsize::new(1));
        let seen = Arc::clone(&value);
        harness.worker.handle("agent-loop", move |_: Value, context: HandlerContext| {
            let seen = Arc::clone(&seen);
            async move {
                match shape {
                    "large-set" => {
                        let children =
                            (0..101).map(|index| child(&format!("t{index}"), "tool", json!(1)));
                        let _ = context.run_children(children.collect()).await?;
                    }
                    "second-single" => {
                        let _: Value = context
                            .run_child("research", "tool", &json!(1), children_options())
                            .await?;
                        let _: Value = context
                            .run_child("calculate", "tool", &json!(2), children_options())
                            .await?;
                    }
                    _ => {
                        let payload = json!(seen.load(Ordering::SeqCst));
                        let _ =
                            context.run_children(vec![child("research", "tool", payload)]).await?;
                        if shape == "second-set" {
                            let _ = context
                                .run_children(vec![child("calculate", "tool", json!(2))])
                                .await?;
                        }
                    }
                }
                Ok(Value::Null)
            }
        });
        harness.worker.handle("tool", |input: Value, _| async move { Ok(input) });
        harness.run_once().await;
        if shape != "large-set" {
            harness.run_once().await;
            if shape == "changed-set" {
                value.store(2, Ordering::SeqCst);
            }
            harness.run_once().await;
        }
        let row = harness
            .database
            .connect()
            .await
            .query_one(
                "SELECT COALESCE(o.state, r.state), COALESCE(o.current_attempt, r.current_attempt), \
                        COALESCE(o.error, r.error)->>'name' \
                   FROM workhorse.task t \
                   LEFT JOIN workhorse.task_runtime r ON r.task_id = t.id \
                   LEFT JOIN workhorse.task_outcome o ON o.task_id = t.id WHERE t.id = $1",
                &[&parent],
            )
            .await
            .unwrap();
        assert_eq!(
            (row.get::<_, String>(0), row.get::<_, i32>(1), row.get::<_, String>(2)),
            (state.to_owned(), attempt, name.to_owned()),
            "{shape}"
        );
    }
}

/// tokio-postgres sends a `DateTime<Utc>` as whole microseconds from 2000-01-01, cut toward that
/// date. After 2000 the cut is a truncation: .1239996 s reaches PostgreSQL as .123999, which
/// schedule_wait_v2 compares as .123. Before 2000 the cut moves the time up: .1239996 s reaches
/// PostgreSQL as .124000, so a replay of that instant at .123 from another SDK is a conflict.
#[tokio::test]
async fn sleep_until_sends_microseconds_cut_toward_2000() {
    let Some(harness) = harness("durable_sleep_until_precision").await else { return };
    let task = harness.enqueue("precision", Value::Null).await;
    harness.worker.handle("precision", |_: Value, context: HandlerContext| async move {
        for (name, text) in [
            ("after-2000", "2026-01-01T12:00:00.1239996Z"),
            ("before-2000", "1999-12-31T23:59:59.1239996Z"),
        ] {
            let target = chrono::DateTime::parse_from_rfc3339(text).unwrap().with_timezone(&Utc);
            context.sleep_until(name, target).await?;
        }
        Ok(Value::Null)
    });
    harness.run_once().await;
    let rows = harness
        .database
        .connect()
        .await
        .query(
            "SELECT wait_name, to_char(requested_wake_at AT TIME ZONE 'UTC', 'SS.US') \
               FROM workhorse.task_wait WHERE task_id = $1 ORDER BY wait_name",
            &[&task],
        )
        .await
        .unwrap();
    let stored: Vec<(String, String)> = rows.iter().map(|row| (row.get(0), row.get(1))).collect();
    assert_eq!(
        stored,
        vec![
            ("after-2000".to_owned(), "00.123999".to_owned()),
            ("before-2000".to_owned(), "59.124000".to_owned()),
        ]
    );
}

#[tokio::test]
async fn a_callback_that_failed_to_enqueue_has_a_failure() {
    let Some(harness) = harness("durable_callback_failure").await else { return };
    let client = harness.database.connect().await;
    let group: Uuid = client
        .query_one(
            "SELECT DISTINCT group_id FROM workhorse.create_task_group_v1($1::text::jsonb, $2::text::jsonb, true)",
            &[
                &r#"{"onFinish": {"queue": "rust-lost-callbacks", "type": "done", "payload": {}, "concurrencyKey": "tenant-7"}}"#,
                &r#"[{"queue": "rust-lost-members", "type": "work", "payload": {}}]"#,
            ],
        )
        .await
        .unwrap()
        .get(0);
    client
        .batch_execute(
            "SELECT workhorse.set_queue_tier_v1('rust-lost-callbacks', 'fast', 'rust-test', 'test'); \
             SELECT workhorse.complete_v1(task_id, 'rust-member-worker', fence_token, 'null'::jsonb) \
               FROM workhorse.claim_v1('rust-lost-members', 'rust-member-worker', 30000);",
        )
        .await
        .unwrap();
    let occurred_at: chrono::DateTime<Utc> = client
        .query_one(
            "SELECT occurred_at FROM workhorse.task_group_event \
              WHERE group_id = $1 AND event_type = 'callback_failed'",
            &[&group],
        )
        .await
        .unwrap()
        .get(0);
    let snapshot = harness.queue.get_task_group(group).await.unwrap().unwrap();
    assert_eq!(snapshot.callbacks.len(), 1);
    assert_eq!(snapshot.callbacks[0].task_id, None);
    let failure = snapshot.callbacks[0].failure.clone().expect("a failure");
    assert_eq!(failure.code, "P1007");
    assert_eq!(
        failure.message,
        "fast-tier queue rust-lost-callbacks does not support concurrency keys"
    );
    assert_eq!(failure.failed_at, occurred_at);
}
