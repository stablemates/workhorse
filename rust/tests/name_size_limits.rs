//! ADR 0133: a task type and a queue name have at most 256 UTF-8 bytes. PostgreSQL refuses a
//! longer name, and the SDK refuses it first, with `Error::NameSizeLimit` and before any statement.
//! The names are the edge cases of protocol/v1/scenarios.json (name-byte-limits).

use std::collections::{BTreeMap, VecDeque};

use deadpool_postgres::{Manager, Pool};
use serde_json::{json, Value};
use tokio_postgres::NoTls;
use uuid::Uuid;
use workhorse::contracts::{TaskContractVersion, TaskTypeContracts};
use workhorse::{
    EnqueueBind, EnqueueClient, EnqueueOptions, EnqueueQuery, EnqueueRequest, EnqueueRow,
    EnqueueTransport, EnqueueValue, Error, Queue, ScheduleDefinition, ScheduledTask,
    TaskGroupCallbacks, Worker, WorkerOptions,
};

/// 256 bytes: 253 ASCII bytes and one three-byte character.
fn at_the_limit() -> String {
    format!("{}€", "a".repeat(253))
}

/// 257 bytes in 255 characters, so a check that counts characters accepts it.
fn past_the_limit() -> String {
    format!("{}€", "a".repeat(254))
}

fn assert_name_size_limit(error: Error, expected_kind: &str) {
    match &error {
        Error::NameSizeLimit { kind, actual_bytes, max_bytes } => {
            assert_eq!((*kind, *actual_bytes, *max_bytes), (expected_kind, 257, 256));
        }
        other => panic!("expected Error::NameSizeLimit, got {other:?}"),
    }
    assert_eq!(
        error.to_string(),
        format!("{expected_kind} must contain at most 256 UTF-8 bytes, but it contains 257")
    );
}

/// A transport that answers from a script, and fails a statement that the script lacks.
struct Scripted {
    replies: VecDeque<Vec<EnqueueRow>>,
    documents: Vec<Value>,
    calls: usize,
}

impl Scripted {
    fn new(replies: Vec<Vec<EnqueueRow>>) -> Self {
        Self { replies: replies.into(), documents: vec![], calls: 0 }
    }
}

impl EnqueueTransport for Scripted {
    async fn query(&mut self, query: EnqueueQuery<'_>) -> Result<Vec<EnqueueRow>, Error> {
        self.calls += 1;
        if let [EnqueueBind::Json(document)] = query.binds() {
            self.documents.push((*document).clone());
        }
        Ok(self.replies.pop_front().expect("a refused name must send no statement"))
    }
}

fn row(fields: &[(&str, EnqueueValue)]) -> EnqueueRow {
    fields.iter().map(|(name, value)| ((*name).into(), value.clone())).collect()
}

fn compatible() -> Vec<EnqueueRow> {
    vec![
        row(&[
            ("kind", EnqueueValue::Text("schema".into())),
            ("version", EnqueueValue::Int(workhorse::MIN_SCHEMA_VERSION)),
        ]),
        row(&[
            ("kind", EnqueueValue::Text("protocol".into())),
            ("version", EnqueueValue::Int(workhorse::CLIENT_PROTOCOL_VERSION)),
        ]),
    ]
}

/// A pool that never connects: each call below must refuse its input before it needs one.
fn unused_pool() -> Pool {
    let manager = Manager::new("postgres://unused@127.0.0.1:1/unused".parse().unwrap(), NoTls);
    Pool::builder(manager).max_size(4).build().unwrap()
}

#[test]
fn the_edge_names_measure_256_and_257_utf8_bytes() {
    assert_eq!(at_the_limit().len(), 256);
    assert_eq!(past_the_limit().len(), 257);
    assert_eq!(past_the_limit().chars().count(), 255);
}

#[tokio::test]
async fn an_enqueue_refuses_a_task_type_or_a_queue_name_of_257_bytes_before_any_statement() {
    let client = EnqueueClient::new("default");
    let mut transport = Scripted::new(vec![]);

    let error = client
        .enqueue(&mut transport, &past_the_limit(), &json!({}), EnqueueOptions::default())
        .await
        .unwrap_err();
    assert_name_size_limit(error, "task type");

    let error = client
        .enqueue_many(
            &mut transport,
            vec![
                EnqueueRequest::new("ok", json!({})),
                EnqueueRequest::new(past_the_limit(), json!({})),
            ],
        )
        .await
        .unwrap_err();
    assert_name_size_limit(error, "task type");

    let mut options = EnqueueOptions::default();
    options.queue = Some(past_the_limit());
    let error = client.enqueue(&mut transport, "ok", &json!({}), options).await.unwrap_err();
    assert_name_size_limit(error, "queue name");

    let error = EnqueueClient::new(past_the_limit())
        .enqueue(&mut transport, "ok", &json!({}), EnqueueOptions::default())
        .await
        .unwrap_err();
    assert_name_size_limit(error, "queue name");

    let mut contract = TaskTypeContracts::default();
    contract.current_version = "v1".into();
    contract.versions.insert("v1".into(), TaskContractVersion::default());
    let contracts = BTreeMap::from([(past_the_limit(), contract)]);
    let error = client.sync_contracts(&mut transport, &contracts).await.unwrap_err();
    assert_name_size_limit(error, "task type");

    assert_eq!(transport.calls, 0);
}

#[tokio::test]
async fn an_enqueue_sends_a_task_type_of_256_bytes() {
    let client = EnqueueClient::new("default");
    let task_id = Uuid::new_v4();
    let mut transport = Scripted::new(vec![
        compatible(),
        vec![row(&[
            ("ordinal", EnqueueValue::Int(1)),
            ("task_id", EnqueueValue::Uuid(task_id)),
            ("outcome", EnqueueValue::Text("accepted".into())),
            ("reason", EnqueueValue::Null),
        ])],
    ]);
    let result = client
        .enqueue(&mut transport, &at_the_limit(), &json!({}), EnqueueOptions::default())
        .await
        .unwrap();
    assert_eq!(result.task_id, task_id);
    assert_eq!(transport.documents[0][0]["type"], at_the_limit());
}

#[tokio::test]
async fn a_schedule_refuses_a_task_type_or_a_queue_name_of_257_bytes() {
    let queue = Queue::new(unused_pool(), "default");

    let long_type = ScheduleDefinition::new(
        "nightly",
        "0 0 * * *",
        ScheduledTask::new(past_the_limit(), Value::Null),
    );
    assert_name_size_limit(
        queue.sync_schedules("app", vec![long_type], true).await.unwrap_err(),
        "task type",
    );

    let mut task = ScheduledTask::new("report", Value::Null);
    task.queue = Some(past_the_limit());
    let long_queue = ScheduleDefinition::new("nightly", "0 0 * * *", task);
    assert_name_size_limit(
        queue.sync_schedules("app", vec![long_queue], true).await.unwrap_err(),
        "queue name",
    );
}

#[tokio::test]
async fn worker_identity() {
    let make = |name: String| {
        let mut options = WorkerOptions::default();
        options.worker_name = Some(name);
        Worker::new(unused_pool(), options)
    };
    let first = make(at_the_limit()).unwrap();
    assert_ne!(first.worker_id(), make(at_the_limit()).unwrap().worker_id());
    let id = first.worker_id();
    assert!(id.len() <= 200);
    assert_eq!(Uuid::parse_str(&id[id.len() - 36..]).unwrap().get_version_num(), 4);
    for invalid in [String::new(), "\0".into(), format!("{}\0", past_the_limit())] {
        assert!(make(invalid).is_err());
    }
    assert_name_size_limit(make(past_the_limit()).err().unwrap(), "worker name");
}

#[tokio::test]
async fn a_worker_refuses_a_secondary_queue_name_of_257_bytes() {
    let mut options = WorkerOptions::default();
    options.worker_name = Some("names".into());
    options.queues = vec!["mail".into(), past_the_limit()];
    let Err(error) = Worker::new(unused_pool(), options) else {
        panic!("the worker must refuse the name");
    };
    assert_name_size_limit(error, "queue name");
}

#[tokio::test]
async fn a_task_group_checks_its_default_queue_before_the_first_callback_is_prepared() {
    // The callback names a valid queue, and the member uses the default queue. Each callback is
    // prepared with a compatibility query, so the default queue must be checked first.
    let queue = Queue::new(unused_pool(), past_the_limit());
    let mut options = EnqueueOptions::default();
    options.queue = Some("mail".into());
    let mut callbacks = TaskGroupCallbacks::default();
    callbacks.on_finish = Some(EnqueueRequest::new("notify", json!({})).with_options(options));
    let error = queue
        .task_group(callbacks, vec![EnqueueRequest::new("member", json!({}))])
        .await
        .err()
        .map(|error| error.to_string());
    assert_eq!(
        error.as_deref(),
        Some("queue name must contain at most 256 UTF-8 bytes, but it contains 257")
    );
}
