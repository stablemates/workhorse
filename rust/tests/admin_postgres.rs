//! The operator client against a real PostgreSQL schema, one scratch database per test.
mod support;

use chrono::{Duration, Utc};
use std::sync::{Arc, Mutex};
use std::time::Duration as StdDuration;

use serde_json::{json, Value};
use support::{scratch_database, worker};
use tokio_postgres::{Client, NoTls};
use uuid::Uuid;
use workhorse::{
    Admin, AdminAudit, BulkRedriveOptions, DeadLetterFilter, DeadLetterQuery, EnqueueOptions,
    Error, ExternalWaitQuery, HandlerContext, HumanOutcome, PayloadStatus, Queue, RedriveStatus,
    RetryPolicy, SignalOutcome, TaskListQuery, TaskPayloadProjection, TaskState, TaskTimelineEntry,
    TaskTimelineQuery, WaitMode,
};

const WORKER: &str = "rust-admin-test";

fn audit(request_id: &str) -> AdminAudit {
    AdminAudit { actor: "ops".into(), reason: "incident 42".into(), request_id: request_id.into() }
}

/// Claims the next task on `queue` and returns its identity and fence.
async fn claim(client: &Client, queue: &str) -> (Uuid, i64) {
    let row = client
        .query_one(
            "SELECT task_id, fence_token FROM workhorse.claim_v1($1, $2, 30000)",
            &[&queue, &WORKER],
        )
        .await
        .expect("a claimable task");
    (row.get(0), row.get(1))
}

/// Enqueues a single-attempt task on `queue`, claims it, and fails it into a dead letter.
async fn dead_letter(queue: &Queue<Client>, observer: &Client, name: &str) -> Uuid {
    let options = {
        let mut enqueue_options = EnqueueOptions::default();
        enqueue_options.max_attempts = 1;
        enqueue_options.tags = vec!["rust".into()];
        enqueue_options
    };
    queue.enqueue("admin.fail", &json!({"n": name}), options).await.unwrap();
    let (task_id, fence) = claim(observer, "rust-admin").await;
    let state: String = observer
        .query_one(
            "SELECT workhorse.fail_v1($1, $2, $3, $4::jsonb)",
            &[&task_id, &WORKER, &fence, &json!({"name": name, "message": "boom"})],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(state, "failed");
    task_id
}

async fn register_worker(client: &Client, worker_id: &str) {
    client
        .execute(
            "SELECT workhorse.register_worker_v1($1, $2, 'rust-host', 42, $3, '{}', 1, 30000,
                    10000, 250, 1000, 60000, 5000, 0, false, NULL, NULL, NULL)",
            &[&worker_id, &Uuid::new_v4(), &vec!["rust-admin"]],
        )
        .await
        .unwrap();
}

async fn queue_paused(client: &Client, queue: &str) -> Option<bool> {
    client
        .query_opt("SELECT paused FROM workhorse.queue_control WHERE queue_name = $1", &[&queue])
        .await
        .unwrap()
        .map(|row| row.get(0))
}

#[tokio::test]
async fn admin_lists_looks_up_and_times_tasks_across_pages() {
    let Some(database) = scratch_database("admin_tasks").await else { return };
    let queue = Queue::connect(database.url(), "rust-admin").await.unwrap();
    let admin = Admin::connect(database.url()).await.unwrap();
    let observer = database.connect().await;

    let mut enqueued = Vec::new();
    for n in 0..3 {
        let payload = json!({"n": n, "secret": "hide"});
        let mut options = EnqueueOptions::default();
        options.tags = vec!["rust".into()];
        enqueued.push(queue.enqueue("admin.list", &payload, options).await.unwrap().task_id);
    }
    let mut query = TaskListQuery::default();
    query.queue = Some("rust-admin".into());
    query.states = vec![TaskState::Ready];
    query.limit = 2;
    query.payload = {
        let mut task_payload_projection = TaskPayloadProjection::default();
        task_payload_projection.include = true;
        task_payload_projection.redact_keys = vec!["secret".into()];
        task_payload_projection
    };
    let first = admin.list_tasks(query.clone()).await.unwrap();
    assert_eq!(first.items.len(), 2);
    let cursor = first.next_cursor.clone().expect("a second page");
    let second = admin
        .list_tasks({
            let mut task_list_query = query;
            task_list_query.cursor = Some(cursor);
            task_list_query
        })
        .await
        .unwrap();
    assert_eq!(second.items.len(), 1);
    assert_eq!(second.next_cursor, None);
    let mut listed: Vec<Uuid> = first.items.iter().chain(&second.items).map(|t| t.id).collect();
    listed.sort();
    enqueued.sort();
    assert_eq!(listed, enqueued, "the pages cover every task once");
    let item = &first.items[0];
    assert_eq!(item.payload_status, PayloadStatus::Included);
    assert_ne!(item.payload.as_ref().unwrap()["secret"], json!("hide"));
    assert_eq!(item.tags, vec!["rust".to_string()]);

    let (task_id, fence) = claim(&observer, "rust-admin").await;
    observer
        .execute(
            "SELECT workhorse.complete_v1($1, $2, $3, $4::jsonb)",
            &[&task_id, &WORKER, &fence, &json!({"ok": true})],
        )
        .await
        .unwrap();
    let task = admin.get_task(task_id).await.unwrap().expect("the task");
    assert_eq!(task.state, TaskState::Succeeded);
    assert_eq!(task.result, Some(json!({"ok": true})));
    assert_eq!(task.fence_token, fence);
    assert_eq!(admin.get_task(Uuid::nil()).await.unwrap(), None);

    let mut entries = Vec::new();
    let mut timeline = TaskTimelineQuery::default();
    timeline.limit = 1;
    timeline.cursor = None;
    loop {
        let page = admin.get_task_timeline(task_id, timeline).await.unwrap();
        assert!(page.items.len() <= 1);
        entries.extend(page.items);
        match page.next_cursor {
            Some(cursor) => timeline.cursor = Some(cursor),
            None => break,
        }
    }
    assert!(entries.len() >= 2, "{entries:?}");
    assert!(entries.iter().any(|entry| matches!(
        entry,
        TaskTimelineEntry::Attempt(attempt) if attempt.worker_id == WORKER && attempt.fence_token == fence
    )));
    let mut foreign = TaskTimelineQuery::default();
    foreign.limit = 1;
    foreign.cursor = timeline.cursor;
    if foreign.cursor.is_some() {
        let rejected = admin.get_task_timeline(Uuid::nil(), foreign).await;
        assert!(matches!(rejected, Err(Error::InvalidArgument(_))), "{rejected:?}");
    }
}

#[tokio::test]
async fn admin_pauses_resumes_and_purges_a_queue() {
    let Some(database) = scratch_database("admin_queue_control").await else { return };
    let queue = Queue::connect(database.url(), "rust-admin").await.unwrap();
    let admin = Admin::connect(database.url()).await.unwrap();
    let observer = database.connect().await;

    admin.pause_queue("rust-admin", &audit("pause-1")).await.unwrap();
    assert_eq!(queue_paused(&observer, "rust-admin").await, Some(true));
    admin.resume_queue("rust-admin", &audit("resume-1")).await.unwrap();
    assert_eq!(queue_paused(&observer, "rust-admin").await, Some(false));

    for _ in 0..2 {
        queue.enqueue("admin.purge", &json!({}), EnqueueOptions::default()).await.unwrap();
    }
    assert_eq!(admin.purge_queue("rust-admin", &audit("purge-1")).await.unwrap(), 2);
    assert_eq!(admin.purge_queue("rust-admin", &audit("purge-1")).await.unwrap(), 2);
    let conflict = admin.purge_queue("rust-other", &audit("purge-1")).await;
    match conflict {
        Err(Error::PurgeIdempotencyConflict { details }) => {
            assert_eq!(details.queue, "rust-other");
            assert_eq!(details.conflicting_fields, vec!["queue".to_string()]);
        }
        other => panic!("expected a purge conflict, got {other:?}"),
    }
}

#[tokio::test]
async fn admin_lists_and_redrives_dead_letters() {
    let Some(database) = scratch_database("admin_dead_letters").await else { return };
    let queue = Queue::connect(database.url(), "rust-admin").await.unwrap();
    let admin = Admin::connect(database.url()).await.unwrap();
    let observer = database.connect().await;

    let mut failed = Vec::new();
    for name in ["First", "Second", "Third"] {
        failed.push(dead_letter(&queue, &observer, name).await);
    }
    let mut filter = DeadLetterFilter::default();
    filter.tags = vec!["rust".into()];
    let first = admin
        .list_dead_letters({
            let mut dead_letter_query = DeadLetterQuery::default();
            dead_letter_query.filter = filter.clone();
            dead_letter_query.limit = 2;
            dead_letter_query.cursor = None;
            dead_letter_query
        })
        .await
        .unwrap();
    assert_eq!(first.items.len(), 2);
    let second = admin
        .list_dead_letters({
            let mut dead_letter_query = DeadLetterQuery::default();
            dead_letter_query.filter = filter.clone();
            dead_letter_query.limit = 2;
            dead_letter_query.cursor = first.next_cursor;
            dead_letter_query
        })
        .await
        .unwrap();
    assert_eq!(second.items.len(), 1);
    assert_eq!(second.next_cursor, None);
    let mut named = filter.clone();
    named.error_name = Some("Second".into());
    let only = admin
        .list_dead_letters({
            let mut dead_letter_query = DeadLetterQuery::default();
            dead_letter_query.filter = named;
            dead_letter_query
        })
        .await
        .unwrap();
    assert_eq!(only.items.len(), 1);
    assert_eq!(only.items[0].task_id, failed[1]);
    assert_eq!(only.items[0].error["name"], json!("Second"));

    let redriven = admin.redrive(failed[0], &audit("redrive-1")).await.unwrap();
    assert_eq!(redriven.status, RedriveStatus::Redriven);
    assert_eq!(redriven.source_task_id, failed[0]);
    assert_eq!(redriven.target_state, Some(TaskState::Ready));
    let target = redriven.target_task_id.expect("a redrive target");
    let replayed = admin.redrive(failed[0], &audit("redrive-1")).await.unwrap();
    assert_eq!(replayed.status, RedriveStatus::Replayed);
    assert_eq!(replayed.target_task_id, Some(target));
    let different = AdminAudit { reason: "another incident".into(), ..audit("redrive-1") };
    match admin.redrive(failed[0], &different).await {
        Err(Error::RedriveIdempotencyConflict { details }) => {
            assert_eq!(details.source_task_id, failed[0].to_string());
            assert_eq!(details.conflicting_fields, vec!["reason".to_string()]);
        }
        other => panic!("expected a redrive conflict, got {other:?}"),
    }
    let missing = admin.redrive(Uuid::nil(), &audit("redrive-2")).await.unwrap();
    assert_eq!(missing.status, RedriveStatus::NotFound);

    let mut dry_run = BulkRedriveOptions::default();
    dry_run.limit = 1;
    dry_run.dry_run = true;
    dry_run.cursor = None;
    let preview = admin.redrive_many(filter.clone(), &audit("bulk-0"), dry_run).await.unwrap();
    assert_eq!(preview.results.len(), 1);
    assert_eq!(preview.results[0].status, RedriveStatus::Eligible);
    let mut options = BulkRedriveOptions::default();
    options.limit = 1;
    let mut sources = Vec::new();
    loop {
        let page = admin.redrive_many(filter.clone(), &audit("bulk-1"), options).await.unwrap();
        sources.extend(page.results.iter().map(|result| (result.source_task_id, result.status)));
        match page.next_cursor {
            Some(cursor) => options.cursor = Some(cursor),
            None => break,
        }
    }
    assert!(sources.contains(&(failed[1], RedriveStatus::Redriven)), "{sources:?}");
    assert!(sources.contains(&(failed[2], RedriveStatus::Redriven)), "{sources:?}");
}

#[tokio::test]
async fn admin_reads_checkpoints_waits_and_human_waits() {
    let Some(database) = scratch_database("admin_durable_reads").await else { return };
    let queue = Queue::connect(database.url(), "rust-admin").await.unwrap();
    let admin = Admin::connect(database.url()).await.unwrap();

    let worker = worker(&database, "rust-admin");
    let fence = Arc::new(Mutex::new(None));
    let seen = Arc::clone(&fence);
    worker.handle("admin.durable", move |_: Value, context: HandlerContext| {
        *seen.lock().unwrap() = Some(context.task().fence_token);
        async move {
            let rows: Value =
                context.checkpoint("fetched", || async { Ok(json!({"rows": 3})) }).await?;
            context.set_progress(&json!({"done": rows["rows"].as_i64().unwrap() - 2})).await?;
            context.sleep("cool-down", StdDuration::from_secs(60)).await?;
            Ok(Value::Null)
        }
    });
    worker.handle("admin.signal", |n: i64, context: HandlerContext| async move {
        let timeout = Some(StdDuration::from_secs(60));
        let signal: SignalOutcome<Value> =
            context.wait_for_signal(&format!("approved-{n}"), timeout).await?;
        Ok(signal.payload)
    });
    worker.handle("admin.human", |n: i64, context: HandlerContext| async move {
        let timeout = Some(StdDuration::from_secs(60));
        let human: HumanOutcome<Value> =
            context.wait_for_human("review", &json!({"n": n}), timeout).await?;
        Ok(human.result)
    });
    let task_id = queue
        .enqueue("admin.durable", &json!({}), EnqueueOptions::default())
        .await
        .unwrap()
        .task_id;
    assert!(worker.run_once().await.unwrap());
    let fence = fence.lock().unwrap().expect("the handler ran");

    let checkpoint = admin.get_checkpoint(task_id, "fetched").await.unwrap().expect("checkpoint");
    assert_eq!(checkpoint.value, json!({"rows": 3}));
    assert_eq!(checkpoint.fence_token, fence);
    assert_eq!(admin.list_checkpoints(task_id).await.unwrap(), vec![checkpoint]);
    assert_eq!(admin.get_checkpoint(task_id, "missing").await.unwrap(), None);
    let progress = admin.get_progress(task_id).await.unwrap().expect("progress");
    assert_eq!(progress.value, json!({"done": 1}));
    assert!(progress.worker_id.starts_with("rust-test-"), "{}", progress.worker_id);
    let wait = admin.get_wait(task_id, "cool-down").await.unwrap().expect("wait");
    assert_eq!(wait.mode, WaitMode::Relative);
    assert_eq!(wait.duration_ms, Some(60_000));
    assert_eq!(admin.list_waits(task_id).await.unwrap(), vec![wait]);

    let mut signals = Vec::new();
    let mut humans = Vec::new();
    for n in 0..2 {
        let options = EnqueueOptions::default();
        let task = queue.enqueue("admin.signal", &json!(n), options.clone()).await.unwrap();
        assert!(worker.run_once().await.unwrap());
        signals.push(task.task_id);
        let task = queue.enqueue("admin.human", &json!(n), options).await.unwrap();
        assert!(worker.run_once().await.unwrap());
        humans.push(task.task_id);
    }
    let first = admin
        .list_signal_waits({
            let mut external_wait_query = ExternalWaitQuery::default();
            external_wait_query.limit = 1;
            external_wait_query.cursor = None;
            external_wait_query
        })
        .await
        .unwrap();
    assert_eq!(first.items.len(), 1);
    let second = admin
        .list_signal_waits({
            let mut external_wait_query = ExternalWaitQuery::default();
            external_wait_query.limit = 1;
            external_wait_query.cursor = first.next_cursor.clone();
            external_wait_query
        })
        .await
        .unwrap();
    assert_eq!(second.next_cursor, None);
    let mut waiting: Vec<Uuid> =
        first.items.iter().chain(&second.items).map(|w| w.task_id).collect();
    waiting.sort();
    signals.sort();
    assert_eq!(waiting, signals);
    assert!(first.items[0].name.starts_with("approved-"));

    let first = admin
        .list_human_waits({
            let mut external_wait_query = ExternalWaitQuery::default();
            external_wait_query.limit = 1;
            external_wait_query.cursor = None;
            external_wait_query
        })
        .await
        .unwrap();
    let second = admin
        .list_human_waits({
            let mut external_wait_query = ExternalWaitQuery::default();
            external_wait_query.limit = 1;
            external_wait_query.cursor = first.next_cursor.clone();
            external_wait_query
        })
        .await
        .unwrap();
    assert_eq!(second.next_cursor, None);
    let mut waiting: Vec<Uuid> =
        first.items.iter().chain(&second.items).map(|w| w.task_id).collect();
    waiting.sort();
    humans.sort();
    assert_eq!(waiting, humans);
    assert_eq!(first.items[0].name, "review");
    assert!(first.items[0].context["n"].is_number(), "{:?}", first.items[0].context);
}

#[tokio::test]
async fn admin_pauses_and_resumes_a_registered_worker() {
    let Some(database) = scratch_database("admin_worker_pause").await else { return };
    let admin = Admin::connect(database.url()).await.unwrap();
    let observer = database.connect().await;
    register_worker(&observer, "rust-worker-1").await;

    let paused =
        admin.set_worker_paused("rust-worker-1", true, &audit("worker-1")).await.unwrap().unwrap();
    assert!(paused.paused);
    assert_eq!(paused.paused_by.as_deref(), Some("ops"));
    assert_eq!(paused.reason.as_deref(), Some("incident 42"));
    assert!(paused.paused_at.is_some());
    let workers = admin.list_workers().await.unwrap();
    assert_eq!(workers.len(), 1);
    assert_eq!(workers[0].worker_id, "rust-worker-1");
    assert_eq!(workers[0].queues, vec!["rust-admin".to_string()]);
    assert!(workers[0].paused);

    let resumed =
        admin.set_worker_paused("rust-worker-1", false, &audit("worker-2")).await.unwrap().unwrap();
    assert!(!resumed.paused);
    let missing = admin.set_worker_paused("nobody", true, &audit("worker-3")).await.unwrap();
    assert_eq!(missing, None);
}

#[tokio::test]
async fn admin_rejects_invalid_audits_and_limits_before_postgres() {
    let Some(database) = scratch_database("admin_validation").await else { return };
    let (client, connection) = tokio_postgres::connect(database.url(), NoTls).await.unwrap();
    // Without its connection task every PostgreSQL call fails as closed, so each
    // `InvalidArgument` below proves the check ran before the query.
    drop(connection);
    let admin = Admin::new(client);
    let invalid = |result: Result<(), Error>, message: &str| match result {
        Err(Error::InvalidArgument(actual)) => assert_eq!(actual, message),
        other => panic!("expected {message:?}, got {other:?}"),
    };

    let blank = |field: &str| {
        let mut audit = audit("r");
        match field {
            "actor" => audit.actor.clear(),
            "reason" => audit.reason.clear(),
            _ => audit.request_id.clear(),
        }
        audit
    };
    invalid(
        admin.pause_queue("q", &blank("actor")).await,
        "actor must contain between 1 and 200 characters",
    );
    invalid(
        admin.resume_queue("q", &blank("reason")).await,
        "reason must contain between 1 and 2000 characters",
    );
    invalid(
        admin.purge_queue("q", &blank("request_id")).await.map(drop),
        "request_id must contain between 1 and 512 UTF-8 bytes",
    );
    invalid(
        admin.redrive(Uuid::nil(), &blank("actor")).await.map(drop),
        "actor must contain between 1 and 200 characters",
    );
    let long = AdminAudit { request_id: "x".repeat(513), ..audit("r") };
    invalid(
        admin.set_worker_paused("w", true, &long).await.map(drop),
        "request_id must contain between 1 and 512 UTF-8 bytes",
    );
    invalid(
        admin
            .redrive_many(
                DeadLetterFilter::default(),
                &blank("reason"),
                BulkRedriveOptions::default(),
            )
            .await
            .map(drop),
        "reason must contain between 1 and 2000 characters",
    );
    let mut options = BulkRedriveOptions::default();
    options.limit = 1_001;
    invalid(
        admin.redrive_many(DeadLetterFilter::default(), &audit("r"), options).await.map(drop),
        "redrive_many limit must be an integer between 1 and 1000",
    );

    let tasks = |query: TaskListQuery| admin.list_tasks(query);
    invalid(
        tasks({
            let mut task_list_query = TaskListQuery::default();
            task_list_query.limit = 0;
            task_list_query
        })
        .await
        .map(drop),
        "list_tasks limit must be an integer between 1 and 1000",
    );
    let now = Utc::now();
    let mut reversed = TaskListQuery::default();
    reversed.created_after = Some(now);
    reversed.created_before = Some(now - Duration::seconds(1));
    invalid(tasks(reversed).await.map(drop), "created_after must be earlier than created_before");
    let mut repeated = TaskListQuery::default();
    repeated.states = vec![TaskState::Ready, TaskState::Ready];
    invalid(tasks(repeated).await.map(drop), "states must be unique");
    let projection = |payload| {
        let mut task_list_query = TaskListQuery::default();
        task_list_query.payload = payload;
        task_list_query
    };
    let oversized = {
        let mut task_payload_projection = TaskPayloadProjection::default();
        task_payload_projection.max_bytes = 1_048_577;
        task_payload_projection
    };
    invalid(tasks(projection(oversized)).await.map(drop), "payload max_bytes is out of range");
    let mut many = TaskPayloadProjection::default();
    many.redact_keys = (0..51).map(|n| n.to_string()).collect();
    invalid(
        tasks(projection(many)).await.map(drop),
        "payload redact_keys must contain at most 50 keys",
    );
    let mut duplicate = TaskPayloadProjection::default();
    duplicate.redact_keys = vec!["a".into(), "a".into()];
    invalid(tasks(projection(duplicate)).await.map(drop), "payload redact_keys must be unique");
    let mut empty = TaskPayloadProjection::default();
    empty.redact_keys = vec![String::new()];
    invalid(
        tasks(projection(empty)).await.map(drop),
        "payload redact_keys must contain strings of 1 to 200 characters",
    );

    invalid(
        admin
            .get_task_timeline(Uuid::nil(), {
                let mut task_timeline_query = TaskTimelineQuery::default();
                task_timeline_query.limit = 1_001;
                task_timeline_query.cursor = None;
                task_timeline_query
            })
            .await
            .map(drop),
        "get_task_timeline limit must be an integer between 1 and 1000",
    );
    invalid(
        admin
            .list_dead_letters({
                let mut dead_letter_query = DeadLetterQuery::default();
                dead_letter_query.limit = 0;
                dead_letter_query
            })
            .await
            .map(drop),
        "list_dead_letters limit must be an integer between 1 and 1000",
    );
    invalid(
        admin
            .list_signal_waits({
                let mut external_wait_query = ExternalWaitQuery::default();
                external_wait_query.limit = 0;
                external_wait_query.cursor = None;
                external_wait_query
            })
            .await
            .map(drop),
        "external wait limit must be an integer between 1 and 1000",
    );
    invalid(
        admin
            .list_human_waits({
                let mut external_wait_query = ExternalWaitQuery::default();
                external_wait_query.limit = 1_001;
                external_wait_query.cursor = None;
                external_wait_query
            })
            .await
            .map(drop),
        "external wait limit must be an integer between 1 and 1000",
    );
}

#[tokio::test]
async fn admin_control_rolls_back_with_the_callers_transaction() {
    let Some(database) = scratch_database("admin_transaction").await else { return };
    let mut client = database.connect().await;
    let observer = database.connect().await;

    let transaction = client.transaction().await.unwrap();
    let admin = Admin::new(transaction);
    admin.pause_queue("rust-admin", &audit("tx-1")).await.unwrap();
    admin.into_inner().rollback().await.unwrap();
    assert_eq!(queue_paused(&observer, "rust-admin").await, None);

    let transaction = client.transaction().await.unwrap();
    let admin = Admin::new(transaction);
    admin.pause_queue("rust-admin", &audit("tx-2")).await.unwrap();
    admin.into_inner().commit().await.unwrap();
    assert_eq!(queue_paused(&observer, "rust-admin").await, Some(true));
}

fn retry_audit() -> AdminAudit {
    AdminAudit {
        actor: "rust-retry-policy-test".into(),
        reason: "set a queue default".into(),
        request_id: "retry-default".into(),
    }
}

fn policy(value: Value) -> RetryPolicy {
    match value {
        Value::Object(policy) => policy,
        other => panic!("not a policy: {other}"),
    }
}

async fn stored_policy(client: &tokio_postgres::Client, task_id: uuid::Uuid) -> Option<Value> {
    client
        .query_one("SELECT retry_policy FROM workhorse.task WHERE id = $1", &[&task_id])
        .await
        .unwrap()
        .get(0)
}

#[tokio::test]
async fn a_queue_default_retry_policy_is_copied_into_a_task_without_a_policy() {
    let Some(database) = scratch_database("queue_retry_default").await else { return };
    let queue = Queue::connect(database.url(), "rust-billing").await.unwrap();
    let admin = Admin::connect(database.url()).await.unwrap();
    let observer = database.connect().await;

    assert_eq!(admin.get_queue_retry_policy("rust-billing").await.unwrap(), None);
    let exponential = policy(json!({
        "type": "exponential",
        "initialDelayMs": 20000,
        "multiplier": 2,
        "maxDelayMs": 600000
    }));
    assert_eq!(
        admin
            .set_queue_retry_policy("rust-billing", Some(&exponential), &retry_audit())
            .await
            .unwrap(),
        Some(exponential.clone())
    );
    assert_eq!(
        admin.get_queue_retry_policy("rust-billing").await.unwrap(),
        Some(exponential.clone())
    );

    let defaulted =
        queue.enqueue("invoice", &json!({}), EnqueueOptions::default()).await.unwrap().task_id;
    let fixed = policy(json!({ "type": "fixed", "delayMs": 2000 }));
    let mut options = EnqueueOptions::default();
    options.retry_policy = Some(fixed.clone());
    let explicit = queue.enqueue("invoice", &json!({}), options).await.unwrap().task_id;
    assert_eq!(stored_policy(&observer, defaulted).await, Some(Value::Object(exponential.clone())));
    assert_eq!(stored_policy(&observer, explicit).await, Some(Value::Object(fixed)));

    assert_eq!(
        admin.set_queue_retry_policy("rust-billing", None, &retry_audit()).await.unwrap(),
        None
    );
    assert_eq!(admin.get_queue_retry_policy("rust-billing").await.unwrap(), None);
    assert_eq!(stored_policy(&observer, defaulted).await, Some(Value::Object(exponential.clone())));
    let later =
        queue.enqueue("invoice", &json!({}), EnqueueOptions::default()).await.unwrap().task_id;
    assert_eq!(stored_policy(&observer, later).await, None);
    match admin.get_queue_retry_policy("").await {
        Err(Error::InvalidArgument(message)) => {
            assert_eq!(message, "queue must be a non-empty string")
        }
        other => panic!("an empty queue name returned {other:?}"),
    }
    match admin.set_queue_retry_policy("", None, &retry_audit()).await {
        Err(Error::InvalidArgument(message)) => {
            assert_eq!(message, "queue must be a non-empty string")
        }
        other => panic!("an empty queue name in the setter returned {other:?}"),
    }

    let invalid = policy(json!({ "type": "fixed", "delayMs": 1, "multiplier": 2 }));
    let refused =
        admin.set_queue_retry_policy("rust-billing", Some(&invalid), &retry_audit()).await;
    assert!(matches!(refused, Err(Error::Postgres(_))), "got {refused:?}");
    // Exponential jitter waits for 2.0.0 (ADR 0130), so PostgreSQL rejects the key.
    let mut with_jitter = exponential.clone();
    with_jitter.insert("jitter".to_owned(), json!(true));
    let refused =
        admin.set_queue_retry_policy("rust-billing", Some(&with_jitter), &retry_audit()).await;
    match &refused {
        Err(Error::Postgres(error)) => assert!(
            format!("{error:?}").contains("exponential retryPolicy requires exactly type, initialDelayMs, multiplier, and maxDelayMs"),
            "got {refused:?}"
        ),
        other => panic!("a policy with jitter returned {other:?}"),
    }
    assert_eq!(admin.get_queue_retry_policy("rust-billing").await.unwrap(), None);
}
