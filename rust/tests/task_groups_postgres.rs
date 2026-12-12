//! Task groups (ADR 0095) against a real PostgreSQL schema, one scratch database per test.
mod support;

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use support::{scratch_database, ScratchDatabase};
use tokio_postgres::{Client, NoTls};
use uuid::Uuid;
use workhorse::contracts::{TaskContractVersion, TaskTypeContracts};
use workhorse::{
    Admin, AdminAudit, BatchItem, BatchOptions, BatchResult, EnqueueOptions, EnqueueRequest, Error,
    HandlerContext, Idempotency, Queue, QueueTier, TaskGroupCallbackKind, TaskGroupCallbacks,
    TaskGroupEventType, TaskGroupLink, TaskGroupMemberOutcome, TaskGroupMemberQuery,
    TaskGroupResult, TaskGroupRole, TaskGroupState, Throttle, Worker, WorkerOptions,
};

const QUEUE: &str = "rust-groups";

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
    fn worker(&self) -> Worker {
        self.worker_serving(&[QUEUE])
    }

    fn worker_serving(&self, queues: &[&str]) -> Worker {
        let manager = deadpool_postgres::Manager::new(self.database.url().parse().unwrap(), NoTls);
        let pool = deadpool_postgres::Pool::builder(manager).max_size(6).build().unwrap();
        let mut options = WorkerOptions::default();
        options.queues = queues.iter().map(|queue| queue.to_string()).collect();
        options.worker_name = Some(format!("rust-groups-{}", Uuid::new_v4()));
        options.polling_only = true;
        options.poll_interval = Some(Duration::from_millis(20));
        Worker::new(pool, options).unwrap()
    }
}

fn request(task_type: &str, payload: Value) -> EnqueueRequest {
    EnqueueRequest::new(task_type, payload).with_options({
        let mut enqueue_options = EnqueueOptions::default();
        enqueue_options.max_attempts = 1;
        enqueue_options
    })
}

fn audit() -> AdminAudit {
    AdminAudit { actor: "ops".into(), reason: "stop the import".into(), request_id: "req-1".into() }
}

fn closed_reason(error: Error) -> String {
    match error {
        Error::TaskGroupClosed { details } => details.reason,
        other => panic!("expected a closed task group, got {other:?}"),
    }
}

#[tokio::test]
async fn a_sealed_group_runs_its_callback_after_a_member_adds_a_task() {
    let Some(harness) = harness("task_groups_block").await else { return };
    let worker = harness.worker();
    worker.handle("import", |payload: Value, context: HandlerContext| async move {
        if payload["spawn"] == json!(true) {
            let added = context
                .task_group()
                // The request names its queue.
                .add(vec![request("import", json!({ "spawn": false })).with_options({
                    let mut enqueue_options = EnqueueOptions::default();
                    enqueue_options.queue = Some(QUEUE.into());
                    enqueue_options.max_attempts = 1;
                    enqueue_options
                })])
                .await?;
            assert_eq!(added.len(), 1);
        }
        Ok(json!({ "imported": true }))
    });
    let seen: Arc<Mutex<Option<TaskGroupLink>>> = Arc::default();
    let reported = Arc::clone(&seen);
    worker.handle("report", move |_: Value, context: HandlerContext| {
        let reported = Arc::clone(&reported);
        async move {
            let link = context.task_group().get().await?;
            // A callback task is not a member, so it cannot add to its group.
            assert!(context.task_group().add(vec![request("import", json!({}))]).await.is_err());
            *reported.lock().unwrap() = link;
            Ok(json!(null))
        }
    });

    let mut callbacks = TaskGroupCallbacks::default();
    callbacks.on_finish = Some(request("report", json!({ "report": true })));
    callbacks.on_failure = Some(request("report", json!({ "report": false })));
    let block = harness
        .queue
        .task_group(callbacks, vec![request("import", json!({ "spawn": true }))])
        .await
        .unwrap();
    let group = block.group;
    assert_eq!(group.state, TaskGroupState::Sealed);
    assert_eq!((group.counts.total, group.counts.pending), (1, 1));
    assert_eq!(block.tasks.len(), 1);
    let kinds: Vec<_> = group.callbacks.iter().map(|callback| callback.kind).collect();
    assert_eq!(kinds, [TaskGroupCallbackKind::OnFinish, TaskGroupCallbackKind::OnFailure]);
    assert!(group.callbacks.iter().all(|callback| callback.task_id.is_none()));

    // After the seal, only a running member task can add.
    let refused =
        harness.queue.add_to_task_group(group.id, vec![request("import", json!({}))]).await;
    assert_eq!(closed_reason(refused.unwrap_err()), "sealed");

    // The first member, the member it added, then the onFinish callback.
    for _ in 0..3 {
        assert!(worker.run_once().await.unwrap());
    }
    let finished = harness.queue.get_task_group(group.id).await.unwrap().unwrap();
    assert_eq!(finished.state, TaskGroupState::Finished);
    assert_eq!(finished.result, Some(TaskGroupResult::Succeeded));
    assert_eq!((finished.counts.total, finished.counts.succeeded), (2, 2));
    let on_finish = finished.callbacks[0].task_id.expect("the onFinish task");
    assert_eq!(finished.callbacks[1].task_id, None);

    let link = seen.lock().unwrap().clone().expect("the callback read its group");
    assert_eq!(link.role, TaskGroupRole::Callback);
    assert_eq!(link.callback, Some(TaskGroupCallbackKind::OnFinish));
    assert_eq!(link.group.id, group.id);
    let found = harness.queue.find_task_group(on_finish).await.unwrap().unwrap();
    assert_eq!(found.role, TaskGroupRole::Callback);

    let page = harness
        .queue
        .list_task_group_members(group.id, {
            let mut task_group_member_query = TaskGroupMemberQuery::default();
            task_group_member_query.after = 0;
            task_group_member_query.limit = 1;
            task_group_member_query
        })
        .await
        .unwrap();
    assert_eq!(page.members.len(), 1);
    assert_eq!(page.members[0].task_id, block.tasks[0].task_id);
    assert_eq!(page.members[0].outcome, Some(TaskGroupMemberOutcome::Succeeded));
    assert_eq!(page.next_after, Some(1));
    let rest = harness
        .admin
        .list_task_group_members(group.id, {
            let mut task_group_member_query = TaskGroupMemberQuery::default();
            task_group_member_query.after = 1;
            task_group_member_query.limit = 10;
            task_group_member_query
        })
        .await
        .unwrap();
    assert_eq!(rest.members.len(), 1);
    assert_eq!(rest.next_after, None);
    // When the member count is a multiple of the limit, the last full page has no next position.
    let exact = harness
        .queue
        .list_task_group_members(group.id, {
            let mut task_group_member_query = TaskGroupMemberQuery::default();
            task_group_member_query.after = 0;
            task_group_member_query.limit = 2;
            task_group_member_query
        })
        .await
        .unwrap();
    assert_eq!((exact.members.len(), exact.next_after), (2, None));
    let last = harness
        .admin
        .list_task_group_members(group.id, {
            let mut task_group_member_query = TaskGroupMemberQuery::default();
            task_group_member_query.after = 1;
            task_group_member_query.limit = 1;
            task_group_member_query
        })
        .await
        .unwrap();
    assert_eq!((last.members.len(), last.next_after), (1, None));
    let member = harness.queue.find_task_group(rest.members[0].task_id).await.unwrap().unwrap();
    assert_eq!((member.role, member.callback), (TaskGroupRole::Member, None));
}

/// A create and an add check the options of every request before the first statement. Each call
/// puts a valid request before an invalid one. The queue has a closed connection, so a statement
/// before the refusal gives a connection error, not the refusal.
#[tokio::test]
async fn every_request_option_is_checked_before_any_statement() {
    let Some(harness) = harness("task_groups_option_order").await else { return };
    let (client, connection) =
        tokio_postgres::connect(harness.database.url(), NoTls).await.unwrap();
    drop(connection);
    let closed = Queue::new(client, QUEUE);
    let valid = request("member", json!({}));
    let invalid = request("member", json!({})).with_options({
        let mut enqueue_options = EnqueueOptions::default();
        enqueue_options.max_attempts = 101;
        enqueue_options
    });
    let refused = |result: Result<(), Error>| match result {
        Err(Error::InvalidArgument(message)) => {
            assert!(message.contains("max attempts must be between 1 and 100"), "got {message}");
        }
        other => panic!("expected a refusal before any statement, got {other:?}"),
    };
    let mut callbacks = TaskGroupCallbacks::default();
    callbacks.on_finish = Some(valid.clone());
    callbacks.on_success = Some(invalid.clone());
    refused(closed.create_task_group(callbacks).await.map(|_| ()));
    let mut callbacks = TaskGroupCallbacks::default();
    callbacks.on_finish = Some(valid.clone());
    let members = vec![valid.clone(), invalid.clone()];
    refused(closed.task_group(callbacks, members.clone()).await.map(|_| ()));
    refused(closed.add_to_task_group(Uuid::new_v4(), members.clone()).await.map(|_| ()));

    // The task is not a member. Its add is refused for the invalid option, so the membership read
    // did not run first.
    let worker = harness.worker();
    let seen: Arc<Mutex<Option<Result<(), Error>>>> = Arc::default();
    let reported = Arc::clone(&seen);
    worker.handle("lonely", move |_: Value, context: HandlerContext| {
        let reported = Arc::clone(&reported);
        let members = members.clone();
        async move {
            let added = context.task_group().add(members).await.map(|_| ());
            *reported.lock().unwrap() = Some(added);
            Ok(json!(null))
        }
    });
    harness.queue.enqueue("lonely", &json!({}), EnqueueOptions::default()).await.unwrap();
    assert!(worker.run_once().await.unwrap());
    refused(seen.lock().unwrap().take().expect("the handler ran"));
}

#[tokio::test]
async fn an_operator_cancel_finishes_an_open_group_with_its_failure_callback() {
    let Some(harness) = harness("task_groups_cancel").await else { return };
    let mut client = harness.database.connect().await;
    let transaction = client.transaction().await.unwrap();
    let queue = Queue::new(transaction, QUEUE);
    let mut callbacks = TaskGroupCallbacks::default();
    callbacks.on_success = Some(request("report", json!({})));
    callbacks.on_failure = Some(request("report", json!({})));
    let group = queue.create_task_group(callbacks).await.unwrap();
    assert_eq!(group.state, TaskGroupState::Open);
    let added = queue
        .add_to_task_group(
            group.id,
            vec![request("import", json!({ "row": 1 })), request("import", json!({ "row": 2 }))],
        )
        .await
        .unwrap();
    assert_eq!(added.len(), 2);
    queue.into_inner().commit().await.unwrap();
    assert_eq!(harness.queue.get_task_group(group.id).await.unwrap().unwrap().counts.total, 2);

    let canceled = harness.admin.cancel_task_group(group.id, &audit()).await.unwrap().unwrap();
    assert_eq!(canceled.state, TaskGroupState::Finished);
    assert_eq!(canceled.result, Some(TaskGroupResult::Failed));
    assert_eq!(canceled.counts.canceled, 2);
    assert_eq!(canceled.canceled_by.as_deref(), Some("ops"));
    // PostgreSQL stores the callbacks as jsonb, which puts `on_failure` before `on_success`. The
    // SDK keeps the documented order.
    let kinds: Vec<_> = canceled.callbacks.iter().map(|callback| callback.kind).collect();
    assert_eq!(kinds, [TaskGroupCallbackKind::OnSuccess, TaskGroupCallbackKind::OnFailure]);
    let on_failure = canceled.callbacks.iter().find(|c| c.kind == TaskGroupCallbackKind::OnFailure);
    assert!(on_failure.unwrap().task_id.is_some());
    let on_success = canceled.callbacks.iter().find(|c| c.kind == TaskGroupCallbackKind::OnSuccess);
    assert_eq!(on_success.unwrap().task_id, None);

    // A cancel of a finished group changes nothing, and a canceled group refuses every add.
    let again = harness.admin.cancel_task_group(group.id, &audit()).await.unwrap().unwrap();
    assert_eq!(again, canceled);
    let refused =
        harness.queue.add_to_task_group(group.id, vec![request("import", json!({}))]).await;
    assert_eq!(closed_reason(refused.unwrap_err()), "canceled");
    assert_eq!(harness.admin.cancel_task_group(Uuid::new_v4(), &audit()).await.unwrap(), None);
    assert_eq!(harness.admin.get_task_group(Uuid::new_v4()).await.unwrap(), None);

    let events = harness.admin.list_task_group_events(group.id, 1_000).await.unwrap();
    let types: Vec<_> = events.iter().map(|event| event.event_type).collect();
    for expected in [
        TaskGroupEventType::Created,
        TaskGroupEventType::Sealed,
        TaskGroupEventType::Canceled,
        TaskGroupEventType::Finished,
        TaskGroupEventType::CallbackEnqueued,
    ] {
        assert!(types.contains(&expected), "{expected:?} is missing from {types:?}");
    }
    assert!(harness.admin.list_task_group_drift(1_000).await.unwrap().is_empty());
    assert!(harness.admin.repair_task_group_drift(&audit(), 1_000).await.unwrap().is_empty());
    assert!(harness.admin.list_task_group_drift(0).await.is_err());
}

#[tokio::test]
async fn a_drifted_counter_is_listed_and_repaired() {
    let Some(harness) = harness("task_groups_drift").await else { return };
    let group = harness.queue.create_task_group(TaskGroupCallbacks::default()).await.unwrap();
    harness.queue.add_to_task_group(group.id, vec![request("import", json!({}))]).await.unwrap();
    harness.queue.seal_task_group(group.id).await.unwrap();
    // Make the recorded counter disagree with the one pending member. The counts of a group that
    // is not finished live in its shard rows (ADR 0096), and the member is in shard 0.
    let client = harness.database.connect().await;
    client
        .execute(
            "UPDATE workhorse.task_group_shard SET total_count = 2 WHERE group_id = $1 AND shard = 0",
            &[&group.id],
        )
        .await
        .unwrap();

    let drift = harness.admin.list_task_group_drift(10).await.unwrap();
    assert_eq!(drift.len(), 1);
    assert_eq!(
        (drift[0].group_id, drift[0].recorded.total, drift[0].counted.total),
        (group.id, 2, 1)
    );
    let repairs = harness.admin.repair_task_group_drift(&audit(), 10).await.unwrap();
    assert_eq!(repairs.len(), 1);
    assert_eq!((repairs[0].group_id, repairs[0].pending), (group.id, 1));
    assert!(harness.admin.list_task_group_drift(10).await.unwrap().is_empty());
}

#[tokio::test]
async fn task_group_refusals_map_to_their_errors() {
    let Some(harness) = harness("task_groups_errors").await else { return };
    let queue = &harness.queue;
    let group = queue.create_task_group(TaskGroupCallbacks::default()).await.unwrap();

    // A callback cannot coalesce, and an add cannot debounce or throttle.
    let keyed = request("report", json!({})).with_options({
        let mut enqueue_options = EnqueueOptions::default();
        enqueue_options.idempotency = Some(Idempotency::new("report"));
        enqueue_options
    });
    let mut callbacks = TaskGroupCallbacks::default();
    callbacks.on_finish = Some(keyed);
    assert!(matches!(queue.create_task_group(callbacks).await, Err(Error::InvalidArgument(_))));
    let throttled = request("import", json!({})).with_options({
        let mut enqueue_options = EnqueueOptions::default();
        enqueue_options.throttle = Some(Throttle::new("t", 1_000));
        enqueue_options
    });
    let refused = queue.add_to_task_group(group.id, vec![throttled]).await;
    assert!(matches!(refused, Err(Error::InvalidArgument(_))));
    let too_many = vec![request("import", json!({})); 1_001];
    assert!(matches!(
        queue.add_to_task_group(group.id, too_many).await,
        Err(Error::InvalidArgument(_))
    ));

    // An idempotency hit that returns a task outside the group (P1010).
    let keyed = {
        let mut enqueue_options = EnqueueOptions::default();
        enqueue_options.idempotency = Some(Idempotency::new("row-7"));
        enqueue_options
    };
    let outside = queue.enqueue("import", &json!({ "row": 7 }), keyed.clone()).await.unwrap();
    let conflict = queue
        .add_to_task_group(
            group.id,
            vec![EnqueueRequest::new("import", json!({ "row": 7 })).with_options(keyed)],
        )
        .await
        .unwrap_err();
    match conflict {
        Error::TaskGroupMembershipConflict { details } => {
            assert_eq!(details.group_id, group.id.to_string());
            assert_eq!(details.task_id, outside.task_id.to_string());
            assert_eq!(details.member_of, None);
        }
        other => panic!("expected a membership conflict, got {other:?}"),
    }

    // A fast-tier member (P1007).
    harness.admin.set_queue_tier("rust-groups-fast", QueueTier::Fast, &audit()).await.unwrap();
    let fast = request("import", json!({})).with_options({
        let mut enqueue_options = EnqueueOptions::default();
        enqueue_options.queue = Some("rust-groups-fast".into());
        enqueue_options
    });
    match queue.add_to_task_group(group.id, vec![fast]).await.unwrap_err() {
        Error::FastTierUnsupported { feature, .. } => assert_eq!(feature, "task groups"),
        other => panic!("expected a fast-tier refusal, got {other:?}"),
    }

    // An add to an unknown group, and an empty add, which sends nothing.
    assert!(queue
        .add_to_task_group(Uuid::new_v4(), vec![request("import", json!({}))])
        .await
        .is_err());
    assert!(queue.add_to_task_group(Uuid::new_v4(), Vec::new()).await.unwrap().is_empty());

    // An empty group finishes at the seal.
    let sealed = queue.seal_task_group(group.id).await.unwrap();
    assert_eq!(sealed.state, TaskGroupState::Finished);
    assert_eq!(sealed.result, Some(TaskGroupResult::Succeeded));
    let refused = queue.add_to_task_group(group.id, vec![request("import", json!({}))]).await;
    assert_eq!(closed_reason(refused.unwrap_err()), "finished");
}

#[tokio::test]
async fn a_changed_contract_reloads_before_the_group_is_created() {
    let Some(harness) = harness("task_groups_contracts").await else { return };
    let mut contract = TaskTypeContracts::default();
    contract.current_version = "v1".into();
    contract.versions = BTreeMap::from([("v1".to_string(), {
        let mut task_contract_version = TaskContractVersion::default();
        task_contract_version.payload_schema = json!({ "type": "object", "required": ["row"] });
        task_contract_version
    })]);
    let contracts = BTreeMap::from([
        ("import".to_string(), contract.clone()),
        ("report".to_string(), contract),
    ]);
    harness.queue.sync_contracts(&contracts).await.unwrap();
    // This client has no cached contract, so PostgreSQL reports a mismatch and it retries once.
    let queue = Queue::connect(harness.database.url(), QUEUE).await.unwrap();
    let mut callbacks = TaskGroupCallbacks::default();
    callbacks.on_finish = Some(request("report", json!({ "row": 0 })));
    let block =
        queue.task_group(callbacks, vec![request("import", json!({ "row": 1 }))]).await.unwrap();
    assert_eq!(block.group.counts.total, 1);
    let snapshot = harness.admin.get_task(block.tasks[0].task_id).await.unwrap().unwrap();
    assert_eq!(snapshot.contract_version.as_deref(), Some("v1"));

    // The reloaded contract now rejects a payload before any round trip.
    let group = queue.create_task_group(TaskGroupCallbacks::default()).await.unwrap();
    let invalid = queue.add_to_task_group(group.id, vec![request("import", json!({}))]).await;
    assert!(matches!(invalid, Err(Error::ContractValidation { .. })));
    let other = Queue::connect(harness.database.url(), QUEUE).await.unwrap();
    let added =
        other.add_to_task_group(group.id, vec![request("import", json!({ "row": 2 }))]).await;
    assert_eq!(added.unwrap().len(), 1);
}

#[tokio::test]
async fn a_success_callback_reads_the_counts_of_its_group() {
    let Some(harness) = harness("task_groups_success").await else { return };
    let worker = harness.worker();
    worker.handle("import", |_: Value, _: HandlerContext| async { Ok(json!(null)) });
    let seen: Arc<Mutex<Option<TaskGroupLink>>> = Arc::default();
    let reported = Arc::clone(&seen);
    worker.handle("report", move |_: Value, context: HandlerContext| {
        let reported = Arc::clone(&reported);
        async move {
            *reported.lock().unwrap() = context.task_group().get().await?;
            Ok(json!(null))
        }
    });
    let mut callbacks = TaskGroupCallbacks::default();
    callbacks.on_success = Some(request("report", json!({})));
    callbacks.on_failure = Some(request("report", json!({})));
    let members =
        vec![request("import", json!({ "row": 1 })), request("import", json!({ "row": 2 }))];
    let group = harness.queue.task_group(callbacks, members).await.unwrap().group;
    for _ in 0..3 {
        assert!(worker.run_once().await.unwrap());
    }
    let link = seen.lock().unwrap().clone().expect("the onSuccess callback ran");
    assert_eq!(
        (link.role, link.callback),
        (TaskGroupRole::Callback, Some(TaskGroupCallbackKind::OnSuccess))
    );
    assert_eq!(link.group.id, group.id);
    assert_eq!(link.group.result, Some(TaskGroupResult::Succeeded));
    let counts = &link.group.counts;
    let counted = (counts.total, counts.succeeded, counts.failed, counts.canceled, counts.pending);
    assert_eq!(counted, (2, 2, 0, 0, 0));
    let on_failure =
        link.group.callbacks.iter().find(|c| c.kind == TaskGroupCallbackKind::OnFailure);
    assert_eq!(on_failure.unwrap().task_id, None);
}

#[tokio::test]
async fn a_batch_member_adds_to_its_group() {
    let Some(harness) = harness("task_groups_batch").await else { return };
    let worker = harness.worker();
    worker.handle_batch(
        "batch-import",
        BatchOptions::new(1, Duration::ZERO),
        |items: Vec<BatchItem<Value>>| async move {
            let mut results = Vec::with_capacity(items.len());
            for item in &items {
                let group = item.context.task_group();
                let link = group.get().await.unwrap().expect("a member reads its group");
                assert_eq!(link.role, TaskGroupRole::Member);
                let extra = request("import", json!({})).with_options({
                    let mut enqueue_options = EnqueueOptions::default();
                    enqueue_options.queue = Some(QUEUE.into());
                    enqueue_options.max_attempts = 1;
                    enqueue_options
                });
                assert_eq!(group.add(vec![extra]).await.unwrap().len(), 1);
                results.push(BatchResult::Succeeded(json!(null)));
            }
            results
        },
    );
    worker.handle("import", |_: Value, _: HandlerContext| async { Ok(json!(null)) });
    let members = vec![request("batch-import", json!({ "row": 1 }))];
    let group =
        harness.queue.task_group(TaskGroupCallbacks::default(), members).await.unwrap().group;
    for _ in 0..2 {
        assert!(worker.run_once().await.unwrap());
    }
    let finished = harness.queue.get_task_group(group.id).await.unwrap().unwrap();
    assert_eq!(finished.state, TaskGroupState::Finished);
    assert_eq!((finished.counts.total, finished.counts.succeeded), (2, 2));
}

#[tokio::test]
async fn a_member_add_checks_the_current_contract() {
    let Some(harness) = harness("task_groups_member_contract").await else { return };
    let mut contract = TaskTypeContracts::default();
    contract.current_version = "v1".into();
    contract.versions = BTreeMap::from([("v1".to_string(), {
        let mut task_contract_version = TaskContractVersion::default();
        task_contract_version.payload_schema = json!({ "type": "object", "required": ["row"] });
        task_contract_version
    })]);
    harness.queue.sync_contracts(&BTreeMap::from([("child".to_string(), contract)])).await.unwrap();
    let worker = harness.worker();
    let outcomes: Arc<Mutex<Vec<String>>> = Arc::default();
    let record = Arc::clone(&outcomes);
    worker.handle("import", move |_: Value, context: HandlerContext| {
        let record = Arc::clone(&record);
        async move {
            let child = |payload| {
                request("child", payload).with_options({
                    let mut enqueue_options = EnqueueOptions::default();
                    enqueue_options.queue = Some(QUEUE.into());
                    enqueue_options
                })
            };
            // The member's first add holds no contract, so PostgreSQL reports a mismatch and the
            // add reloads the contract before it checks the payload.
            let invalid = context.task_group().add(vec![child(json!({}))]).await;
            record.lock().unwrap().push(format!("{:?}", invalid.map(|added| added.len())));
            let valid = context.task_group().add(vec![child(json!({ "row": 1 }))]).await?;
            record.lock().unwrap().push(format!("added {}", valid.len()));
            Ok(json!(null))
        }
    });
    let members = vec![request("import", json!({}))];
    let group =
        harness.queue.task_group(TaskGroupCallbacks::default(), members).await.unwrap().group;
    assert!(worker.run_once().await.unwrap());
    let outcomes = outcomes.lock().unwrap().clone();
    assert!(outcomes[0].contains("ContractValidation"), "{outcomes:?}");
    assert_eq!(outcomes[1], "added 1");
    let page = harness
        .queue
        .list_task_group_members(group.id, TaskGroupMemberQuery::default())
        .await
        .unwrap();
    assert_eq!(page.members.len(), 2);
    let added = harness.admin.get_task(page.members[1].task_id).await.unwrap().unwrap();
    assert_eq!(added.contract_version.as_deref(), Some("v1"));
}

#[tokio::test]
async fn a_member_add_without_a_queue_goes_to_the_queue_of_the_member() {
    let Some(harness) = harness("task_groups_member_default_queue").await else { return };
    // The first queue of this worker is not the queue of the member task.
    let worker = harness.worker_serving(&["rust-groups-first", QUEUE]);
    worker.handle("import", |payload: Value, context: HandlerContext| async move {
        if payload["spawn"] == json!(true) {
            // The request names no queue, so the added member goes to the queue of its member task.
            let added = context
                .task_group()
                .add(vec![request("import", json!({ "spawn": false }))])
                .await?;
            assert_eq!(added.len(), 1);
        }
        Ok(json!(null))
    });
    let members = vec![request("import", json!({ "spawn": true })).with_options({
        let mut enqueue_options = EnqueueOptions::default();
        enqueue_options.queue = Some(QUEUE.into());
        enqueue_options.max_attempts = 1;
        enqueue_options
    })];
    let group =
        harness.queue.task_group(TaskGroupCallbacks::default(), members).await.unwrap().group;
    assert!(worker.run_once().await.unwrap());

    let page = harness
        .queue
        .list_task_group_members(group.id, TaskGroupMemberQuery::default())
        .await
        .unwrap();
    assert_eq!(page.members.len(), 2);
    let first = harness.admin.get_task(page.members[0].task_id).await.unwrap().unwrap();
    assert_eq!(first.queue, QUEUE);
    let added = harness.admin.get_task(page.members[1].task_id).await.unwrap().unwrap();
    assert_eq!(added.queue, QUEUE);

    // The worker runs the added member and finishes the group.
    assert!(worker.run_once().await.unwrap());
    let finished = harness.queue.get_task_group(group.id).await.unwrap().unwrap();
    assert_eq!(finished.state, TaskGroupState::Finished);
    assert_eq!((finished.counts.total, finished.counts.succeeded), (2, 2));
}

const NAME_REFUSAL: &str =
    "task group name must contain between 1 and 200 characters after the trim";

fn name_refused(error: Error) {
    assert_eq!(error.sqlstate(), Some("P0001"), "got {error:?}");
    assert!(format!("{error:?}").contains(NAME_REFUSAL), "got {error:?}");
}

/// A group name (ADR 0095) reads back trimmed through each snapshot. PostgreSQL checks the name,
/// so a refused name creates no group.
#[tokio::test]
async fn a_group_name_reads_back_through_each_snapshot() {
    let Some(harness) = harness("task_groups_name").await else { return };
    let worker = harness.worker();
    let seen: Arc<Mutex<Option<TaskGroupLink>>> = Arc::default();
    let reported = Arc::clone(&seen);
    worker.handle("import", move |_: Value, context: HandlerContext| {
        let reported = Arc::clone(&reported);
        async move {
            *reported.lock().unwrap() = context.task_group().get().await?;
            Ok(json!(null))
        }
    });

    // The open form, with space characters around the name.
    let open = harness
        .queue
        .create_task_group(TaskGroupCallbacks::default().with_name(" \t nightly import\n\r"))
        .await
        .unwrap();
    assert_eq!(open.name.as_deref(), Some("nightly import"));
    let added =
        harness.queue.add_to_task_group(open.id, vec![request("import", json!({}))]).await.unwrap();
    let got = harness.queue.get_task_group(open.id).await.unwrap().unwrap();
    assert_eq!(got.name.as_deref(), Some("nightly import"));
    let admin_got = harness.admin.get_task_group(open.id).await.unwrap().unwrap();
    assert_eq!(admin_got.name.as_deref(), Some("nightly import"));
    let sealed = harness.queue.seal_task_group(open.id).await.unwrap();
    assert_eq!(sealed.name.as_deref(), Some("nightly import"));
    let found = harness.queue.find_task_group(added[0].task_id).await.unwrap().unwrap();
    assert_eq!(found.group.name.as_deref(), Some("nightly import"));
    assert!(worker.run_once().await.unwrap());
    let link = seen.lock().unwrap().take().expect("the member read its group");
    assert_eq!((link.role, link.group.id), (TaskGroupRole::Member, open.id));
    assert_eq!(link.group.name.as_deref(), Some("nightly import"));

    // The list form.
    let mut callbacks = TaskGroupCallbacks::default();
    callbacks.name = Some("block".into());
    let block =
        harness.queue.task_group(callbacks, vec![request("import", json!({}))]).await.unwrap();
    assert_eq!(block.group.name.as_deref(), Some("block"));
    assert!(worker.run_once().await.unwrap());
    let link = seen.lock().unwrap().take().expect("the member read its group");
    assert_eq!((link.group.id, link.group.name.as_deref()), (block.group.id, Some("block")));

    // The operator cancel.
    let to_cancel = harness
        .queue
        .create_task_group(TaskGroupCallbacks::default().with_name("to cancel"))
        .await
        .unwrap();
    let canceled = harness.admin.cancel_task_group(to_cancel.id, &audit()).await.unwrap().unwrap();
    assert_eq!(canceled.name.as_deref(), Some("to cancel"));

    // A group with no name.
    let unnamed = harness.queue.create_task_group(TaskGroupCallbacks::default()).await.unwrap();
    assert_eq!(unnamed.name, None);
    assert_eq!(harness.queue.get_task_group(unnamed.id).await.unwrap().unwrap().name, None);
    let unnamed_block = harness
        .queue
        .task_group(TaskGroupCallbacks::default(), vec![request("import", json!({}))])
        .await
        .unwrap();
    assert_eq!(unnamed_block.group.name, None);

    // A name that is empty after the trim, or longer than 200 characters, creates nothing.
    let client = harness.database.connect().await;
    let counts = || async {
        let row = client
            .query_one(
                "SELECT (SELECT count(*) FROM workhorse.task_group), (SELECT count(*) FROM workhorse.task)",
                &[],
            )
            .await
            .unwrap();
        (row.get::<_, i64>(0), row.get::<_, i64>(1))
    };
    let before = counts().await;
    for name in [" \t\n\r\u{c}\u{b}".to_owned(), String::new(), "x".repeat(201)] {
        let refused =
            harness.queue.create_task_group(TaskGroupCallbacks::default().with_name(&*name)).await;
        name_refused(refused.unwrap_err());
        let refused = harness
            .queue
            .task_group(
                TaskGroupCallbacks::default().with_name(name),
                vec![request("import", json!({}))],
            )
            .await;
        name_refused(refused.unwrap_err());
    }
    assert_eq!(counts().await, before);

    // PostgreSQL counts characters, not bytes, and trims before it counts.
    let longest = "é".repeat(200);
    let named = harness
        .queue
        .create_task_group(TaskGroupCallbacks::default().with_name(format!("  {longest}  ")))
        .await
        .unwrap();
    assert_eq!(named.name.as_deref(), Some(longest.as_str()));
}
