use super::*;
use workhorse::{
    AdminAudit, CancelReason, CompensationStatus, CompensationTask, TaskUpdateClosedReason,
    TaskUpdateDecision, TaskUpdateDeliveryStatus, TaskUpdateRequestStatus, TaskUpdateStatus,
    TerminateTaskStatus,
};

#[tokio::test]
async fn retry_suspends_and_replays_a_saved_null_without_another_start() {
    let Some(harness) = harness("checkpoint_retry").await else { return };
    let task = harness.enqueue_inbox().await;
    let calls = Arc::new(AtomicUsize::new(0));
    let counted = calls.clone();
    harness.worker.handle_versioned(
        "inbox",
        INBOX_VERSION,
        move |_: Value, ctx: HandlerContext| {
            let counted = counted.clone();
            async move {
                let input = json!({"key": "charge-23"});
                let cleanup = CompensationTask::new(QUEUE, "refund", &"refund-23")?;
                let registration = ctx.register_compensation("charge", &input, &cleanup).await?;
                assert_eq!(registration.position, 1);
                let mismatch = ctx.checkpoint("charge", || async { Ok(true) }).await.unwrap_err();
                assert_eq!(mismatch.name.as_deref(), Some("CheckpointInputConflictError"));
                let charge = || async {
                    if counted.fetch_add(1, Ordering::SeqCst) == 0 {
                        Err(HandlerError::new("provider unavailable"))
                    } else {
                        Ok(Value::Null)
                    }
                };
                let value = ctx.retry_checkpoint("charge", &input, 2, HOUR, charge).await?;
                assert_eq!(registration.status, CompensationStatus::Existing);
                let replay = ctx.retry_checkpoint("charge", &input, 2, HOUR, charge).await?;
                for (changed, starts, expected) in [
                    (json!("changed"), 2, "CheckpointInputConflictError"),
                    (input.clone(), 3, "CheckpointRetryPolicyConflictError"),
                ] {
                    let error = ctx
                        .retry_checkpoint("charge", &changed, starts, HOUR, charge)
                        .await
                        .unwrap_err();
                    assert_eq!(error.name.as_deref(), Some(expected));
                }
                Ok(json!([value, replay, ctx.task().attempt]))
            }
        },
    );
    harness.run_once().await;
    assert_eq!(harness.state(task).await, TaskState::Scheduled);
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    harness.wake(task).await;
    harness.run_once().await;
    assert_eq!(harness.result(task).await, Some(json!([null, null, 1])));
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    let checkpoint = harness.admin.get_checkpoint(task, "charge").await.unwrap().unwrap();
    assert_eq!(
        checkpoint.input_fingerprint,
        Some(checkpoint_input_fingerprint(&json!({"key": "charge-23"})).unwrap())
    );
    assert!(!harness.worker.run_once().await.unwrap());
}

#[tokio::test]
async fn exhausted_starts_survive_task_retries_and_preserve_the_last_operation_error() {
    let Some(harness) = harness("checkpoint_exhausted").await else { return };
    let task = harness.enqueue_inbox().await;
    let calls = Arc::new(AtomicUsize::new(0));
    let counted = calls.clone();
    harness.worker.handle_versioned(
        "inbox",
        INBOX_VERSION,
        move |_: Value, ctx: HandlerContext| {
            let counted = counted.clone();
            async move {
                ctx.retry_checkpoint("lookup", &42, 1, HOUR, || async {
                    counted.fetch_add(1, Ordering::SeqCst);
                    Err::<Value, _>(HandlerError::named("LookupError", "not found"))
                })
                .await
            }
        },
    );
    harness.run_once().await;
    let first = harness.admin.get_task(task).await.unwrap().unwrap();
    assert_eq!(first.error.unwrap()["name"], "LookupError");
    harness.wake(task).await;
    harness.run_once().await;
    let last = harness.admin.get_task(task).await.unwrap().unwrap();
    assert_eq!(last.state, TaskState::Failed);
    assert_eq!(last.error.unwrap()["name"], "CheckpointRetryExhaustedError");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn unversioned_tasks_cannot_register_cleanup_retry_or_publish_state() {
    let Some(harness) = harness("unversioned_lifecycle").await else { return };
    let task = harness.enqueue("inbox", Value::Null).await;
    harness.worker.handle_versioned(
        "inbox",
        INBOX_VERSION,
        |_: Value, ctx: HandlerContext| async move {
            let cleanup = CompensationTask::new(QUEUE, "refund", &17)?;
            assert!(matches!(ctx.register_compensation("charge", &17, &cleanup).await,
            Err(Error::DurableRefusal { status, .. }) if status == "unsupported"));
            let error = ctx
                .retry_checkpoint("charge", &17, 2, HOUR, || async { Ok(42) })
                .await
                .unwrap_err();
            assert!(error.message.contains("unsupported"));
            assert!(matches!(ctx.publish_task_state(&0).await, Err(Error::LeaseLost { .. })));
            Ok(true)
        },
    );
    harness.run_once().await;
    assert_eq!(harness.result(task).await, Some(json!(true)));
}

#[tokio::test]
async fn retry_does_not_schedule_on_cancellation_suspension_or_save_failure() {
    let Some(harness) = harness("checkpoint_controls").await else { return };
    let task = harness.enqueue_inbox().await;
    harness.worker.handle_versioned(
        "inbox",
        INBOX_VERSION,
        |_: Value, ctx: HandlerContext| async move {
            for (starts, delay) in [
                (0, HOUR),
                (101, HOUR),
                (2, Duration::ZERO),
                (2, Duration::from_nanos(1)),
                (2, Duration::from_secs(31_536_001)),
            ] {
                let error = ctx
                    .retry_checkpoint("bounds", &1, starts, delay, || async { Ok(0) })
                    .await
                    .unwrap_err();
                assert!(error.message.contains("must be"));
            }
            for (name, error) in [
                ("cancel", Error::Cancelled(CancelReason::Requested)),
                (
                    "lost",
                    Error::LeaseLost { task_id: ctx.task().id, operation: Operation::Checkpoint },
                ),
                ("suspend", Error::Suspended),
            ] {
                let expected = HandlerError::from(error);
                let failed = ctx
                    .retry_checkpoint(name, &1, 2, HOUR, || async {
                        Err::<Value, _>(expected.clone())
                    })
                    .await
                    .unwrap_err();
                assert_eq!(failed, expected);
                let duplicate =
                    ctx.retry_checkpoint(name, &1, 2, HOUR, || async { Ok(0) }).await.unwrap_err();
                assert!(duplicate.message.contains("in_flight"));
            }
            let failed = ctx
                .retry_checkpoint("large", &1, 2, HOUR, || async { Ok("x".repeat(1_048_576)) })
                .await
                .unwrap_err();
            assert_eq!(failed.name.as_deref(), Some("CheckpointValueSizeLimitError"));
            Ok(true)
        },
    );
    harness.run_once().await;
    assert_eq!(harness.result(task).await, Some(json!(true)));
}

#[tokio::test]
async fn updates_suspend_replay_and_commit_state_with_the_receipt() {
    use TaskUpdateRequestStatus as Request;
    let Some(harness) = harness("task_updates").await else { return };
    let task = harness.enqueue_inbox().await;
    let first = Uuid::new_v4();
    let second = Uuid::new_v4();
    let queue = &harness.queue;
    let input = json!({"requested_by": "fake", "request_id": second});
    assert!(queue.get_task_state(task).await.unwrap().is_none());
    assert!(queue.get_task_update(task, first).await.unwrap().is_none());
    let submit =
        |request, actor| queue.request_task_update(task, INBOX_VERSION, request, actor, &input);
    assert_eq!(submit(first, "ops").await.unwrap(), Request::Unavailable);
    let pool = harness.pool.clone();
    harness.worker.handle_versioned(
        "inbox",
        INBOX_VERSION,
        move |_: Value, ctx: HandlerContext| {
            let reader = Queue::new(pool.clone(), QUEUE);
            async move {
                ctx.publish_task_state(&"open").await?;
                let state = reader.get_task_state(task).await?.unwrap();
                assert_eq!(ctx.get_task_state().await?, Some(state.clone()));
                let delivery = ctx.receive_update("first").await?;
                assert_eq!(delivery.request_id, first);
                assert_eq!(delivery.requested_by, "ops");
                assert_eq!(delivery.input["requested_by"], "fake");
                if delivery.status == TaskUpdateDeliveryStatus::Delivered {
                    assert_eq!(state.revision, 0);
                    assert_eq!(state.state, "open");
                    assert!(matches!(ctx.receive_update("second").await,
                    Err(Error::DurableRefusal { status, .. }) if status == "out_of_order"));
                    let apply = |revision| {
                        ctx.acknowledge_update(
                            "first",
                            first,
                            revision,
                            TaskUpdateDecision::Apply(Value::Null),
                            &Value::Null,
                        )
                    };
                    assert!(matches!(apply(99).await, Err(Error::Conflict { .. })));
                    assert_eq!(apply(state.revision).await?, TaskUpdateStatus::Applied);
                    assert_eq!(apply(state.revision).await?, TaskUpdateStatus::Applied);
                } else {
                    assert_eq!(delivery.status, TaskUpdateDeliveryStatus::Applied);
                    assert_eq!(state.revision, 1);
                    assert_eq!(state.state, Value::Null);
                }
                let delivery = ctx.receive_update("second").await?;
                assert_eq!(delivery.request_id, second);
                assert_eq!(
                    ctx.acknowledge_update("second", second, 1, TaskUpdateDecision::Reject, &"no")
                        .await?,
                    TaskUpdateStatus::Rejected
                );
                assert_eq!(
                    ctx.receive_update("second").await?.status,
                    TaskUpdateDeliveryStatus::Rejected
                );
                let state = ctx.get_task_state().await?.unwrap();
                Ok(json!([state.revision, state.state]))
            }
        },
    );
    harness.run_once().await;
    assert_eq!(harness.state(task).await, TaskState::Scheduled);
    assert!(queue.get_task_state(task).await.unwrap().is_none());
    assert_eq!(
        queue.request_task_update(task, "wrong", first, "ops", &input).await.unwrap(),
        Request::Stale
    );
    assert_eq!(submit(first, "").await.unwrap(), Request::Invalid);
    assert_eq!(
        queue
            .request_task_update(task, INBOX_VERSION, first, "ops", &"x".repeat(65_535))
            .await
            .unwrap(),
        Request::Invalid
    );
    assert_eq!(submit(first, "ops").await.unwrap(), Request::Pending);
    assert_eq!(submit(first, "ops").await.unwrap(), Request::Pending);
    assert_eq!(submit(first, "other").await.unwrap(), Request::Conflict);
    let pending = queue.get_task_update(task, first).await.unwrap().unwrap();
    assert_eq!(pending.status, TaskUpdateStatus::Pending);
    assert_eq!(pending.result, None);
    harness.run_once().await;
    assert_eq!(harness.state(task).await, TaskState::Scheduled);
    let applied = queue.get_task_update(task, first).await.unwrap().unwrap();
    assert_eq!(applied.status, TaskUpdateStatus::Applied);
    assert_eq!(applied.result, Some(Value::Null));
    assert_eq!(submit(first, "ops").await.unwrap(), Request::Applied);
    assert_eq!(submit(second, "ops").await.unwrap(), Request::Pending);
    harness.run_once().await;
    assert_eq!(harness.result(task).await, Some(json!([1, null])));
    assert_eq!(submit(second, "ops").await.unwrap(), Request::Rejected);
    let rejected = queue.get_task_update(task, second).await.unwrap().unwrap();
    assert_eq!(rejected.status, TaskUpdateStatus::Rejected);
    assert_eq!(rejected.result, Some(json!("no")));
    assert!(queue.get_task_state(task).await.unwrap().is_none());
}

#[tokio::test]
async fn termination_fences_live_writes_closes_receipts_and_activates_cleanup() {
    use TerminateTaskStatus as Termination;
    let Some(harness) = harness("task_termination").await else { return };
    let task = harness.enqueue_inbox().await;
    let (started, mut active) = mpsc::channel(1);
    let release = Arc::new(tokio::sync::Notify::new());
    let resume = release.clone();
    harness.worker.handle_versioned(
        "inbox",
        INBOX_VERSION,
        move |_: Value, ctx: HandlerContext| {
            let started = started.clone();
            let resume = resume.clone();
            async move {
                let mut cleanup = CompensationTask::new(QUEUE, "refund", &"refund-17")?;
                cleanup.handler_version = Some("refund-v1".into());
                let registration = ctx.register_compensation("charge", &17, &cleanup).await?;
                assert_eq!(registration.status, CompensationStatus::Registered);
                assert!(matches!(
                    ctx.register_compensation("charge", &18, &cleanup).await,
                    Err(Error::Conflict { operation: Operation::RegisterCompensation, .. })
                ));
                cleanup.payload = json!("different");
                assert!(matches!(
                    ctx.register_compensation("charge", &17, &cleanup).await,
                    Err(Error::Conflict { .. })
                ));
                ctx.publish_task_state(&Value::Null).await?;
                started.send(ctx).await.unwrap();
                resume.notified().await;
                Ok(true)
            }
        },
    );
    let (refunds, mut received) = mpsc::channel(1);
    harness.worker.handle_versioned(
        "refund",
        "refund-v1",
        move |key: String, _: HandlerContext| {
            let refunds = refunds.clone();
            async move {
                refunds.send(key).await.unwrap();
                Ok(true)
            }
        },
    );
    let worker = harness.worker.clone();
    let running = tokio::spawn(async move { worker.run_once().await });
    let ctx = tokio::time::timeout(WAIT, active.recv()).await.unwrap().unwrap();
    let request = Uuid::new_v4();
    assert_eq!(
        harness
            .queue
            .request_task_update(task, INBOX_VERSION, request, "ops", &Value::Null)
            .await
            .unwrap(),
        TaskUpdateRequestStatus::Pending
    );
    let mut audit =
        AdminAudit { actor: "ops".into(), reason: "stop".into(), request_id: "stop-17".into() };
    let admin = &harness.admin;
    assert_eq!(admin.terminate_task(Uuid::nil(), &audit).await.unwrap(), Termination::NotFound);
    assert_eq!(admin.terminate_task(task, &audit).await.unwrap(), Termination::Terminated);
    assert!(matches!(ctx.publish_task_state(&Value::Null).await, Err(Error::LeaseLost { .. })));
    release.notify_one();
    assert!(tokio::time::timeout(WAIT, running).await.unwrap().unwrap().unwrap());
    assert_eq!(harness.state(task).await, TaskState::Canceled);
    assert_eq!(admin.terminate_task(task, &audit).await.unwrap(), Termination::Replayed);
    audit.reason = "changed".into();
    assert_eq!(admin.terminate_task(task, &audit).await.unwrap(), Termination::RequestConflict);
    audit.request_id = "another".into();
    assert_eq!(admin.terminate_task(task, &audit).await.unwrap(), Termination::AlreadyTerminal);
    let closed = harness.queue.get_task_update(task, request).await.unwrap().unwrap();
    assert_eq!(closed.status, TaskUpdateStatus::Closed);
    assert_eq!(closed.reason, Some(TaskUpdateClosedReason::Canceled));
    harness.run_once().await;
    assert_eq!(received.try_recv().unwrap(), "refund-17");
    assert!(!harness.worker.run_once().await.unwrap());
}
