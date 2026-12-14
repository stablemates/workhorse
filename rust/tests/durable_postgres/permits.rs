use super::*;
use chrono::DateTime;
use futures_util::future::join_all;
use workhorse::CheckpointPermit;

fn provider() -> CheckpointPermit {
    CheckpointPermit::new("provider")
}

#[test]
fn a_permit_defaults_to_one_token_and_accepts_a_weight() {
    let mut permit = CheckpointPermit::new("provider");
    assert_eq!(permit.cost, 1);
    permit.cost = 2;
    assert_eq!(permit, provider().with_cost(2));
}

async fn probe_after_debit(client: &Client, probe: &str) {
    let definition: String = client
        .query_one("SELECT pg_get_functiondef('workhorse.checkpoint_permit_v1'::regproc)", &[])
        .await
        .unwrap()
        .get(0);
    let debit = "SET tokens = EXCLUDED.tokens, refilled_at = EXCLUDED.refilled_at;";
    assert_eq!(definition.matches(debit).count(), 1);
    client.batch_execute(&definition.replace(debit, &format!("{debit}\n{probe}"))).await.unwrap();
}

#[tokio::test]
async fn only_a_confirmed_rollback_can_repeat_admission() {
    let Some(harness) = harness("permit_rollback").await else { return };
    let client = budgets(&harness).await;
    probe_after_debit(
        &client,
        "
        IF currval('workhorse.test_permit_calls') = 1 THEN
            RAISE EXCEPTION USING ERRCODE = '40P01';
        END IF;
        IF p_checkpoint_name = 'broken' THEN worker_id := 'bad reply'; END IF;
    ",
    )
    .await;
    let task = harness.enqueue("request", Value::Null).await;
    let effects = Arc::new(AtomicUsize::new(0));
    let counted = effects.clone();
    harness.worker.handle("request", move |_: Value, context: HandlerContext| {
        let counted = counted.clone();
        async move {
            let effect = || async { Ok(counted.fetch_add(1, Ordering::SeqCst)) };
            context.checkpoint_with_permit("retried", provider(), effect).await?;
            let failed =
                context.checkpoint_with_permit("broken", provider(), effect).await.unwrap_err();
            let closed =
                context.checkpoint_with_permit("closed", provider(), effect).await.unwrap_err();
            assert_eq!(failed, closed);
            Ok(42)
        }
    });
    harness.run_once().await;
    assert_eq!(calls(&client).await, 3);
    assert_eq!(effects.load(Ordering::SeqCst), 1);
    let snapshot = harness.admin.get_task(task).await.unwrap().unwrap();
    assert!(matches!(snapshot.state, TaskState::Ready | TaskState::Scheduled));
    assert!(snapshot.error.unwrap()["message"].as_str().unwrap().contains("checkpoint_permit_v1"));
}

#[tokio::test]
async fn permit_conflicts_and_oversized_results_are_terminal_but_configuration_retries() {
    let mut worker = WorkerOptions::default();
    worker.retry_delay = Some(Arc::new(|_, _| Some(HOUR)));
    let Some(harness) = harness_with("permit_errors", worker).await else { return };
    let _client = budgets(&harness).await;
    harness.worker.handle("refused", |reason: String, context: HandlerContext| async move {
        let permit = match reason.as_str() {
            "own_budget" => CheckpointPermit::new("own"),
            "no_rate" => CheckpointPermit::new("slots"),
            "missing_budget" => CheckpointPermit::new("missing"),
            "over_burst" => provider().with_cost(6),
            "wrapped" => {
                return Err(Error::database(
                    None,
                    None,
                    Error::CheckpointPermitConfiguration {
                        name: "request".into(),
                        budget: "wrapped".into(),
                        cost: 1,
                        reason: "missing_budget".into(),
                    },
                )
                .into());
            }
            "named" => {
                return Err(HandlerError::named(
                    "CheckpointPermitConfigurationError",
                    "missing_budget",
                ))
            }
            _ => provider(),
        };
        context
            .checkpoint_with_permit("request", permit, || async {
                assert_eq!(reason, "oversized");
                Ok("x".repeat(1_048_576))
            })
            .await
    });
    for reason in
        ["own_budget", "oversized", "missing_budget", "no_rate", "over_burst", "wrapped", "named"]
    {
        let mut options = EnqueueOptions::default();
        options.max_attempts = 2;
        options.retry_policy = json!({"type":"fixed", "delayMs":0}).as_object().cloned();
        options.budget = Some("own".into());
        let task = harness.queue.enqueue("refused", &reason, options).await.unwrap().task_id;
        harness.run_once().await;
        let (expected, attempt) = match reason {
            "own_budget" => ("CheckpointPermitConflictError", 1),
            "oversized" => ("CheckpointValueSizeLimitError", 1),
            "named" => {
                let retry = harness.admin.get_task(task).await.unwrap().unwrap();
                assert_eq!(retry.state, TaskState::Scheduled);
                assert!(retry.run_at > Utc::now() + chrono::Duration::minutes(55));
                continue;
            }
            _ => {
                assert_eq!(harness.state(task).await, TaskState::Ready);
                harness.run_once().await;
                ("CheckpointPermitConfigurationError", 2)
            }
        };
        let failed = harness.admin.get_task(task).await.unwrap().unwrap();
        assert_eq!((failed.state, failed.current_attempt), (TaskState::Failed, attempt));
        let error = failed.error.unwrap();
        assert_eq!(error["name"], expected);
        if reason != "oversized" {
            assert!(error["message"].as_str().unwrap().contains(reason));
        }
    }
}

#[tokio::test]
async fn a_caught_save_error_does_not_close_permit_admission() {
    let Some(harness) = harness("permit_save_error").await else { return };
    let client = budgets(&harness).await;
    client
        .batch_execute(
            r#"
        DO $probe$ BEGIN EXECUTE replace(
          pg_get_functiondef('workhorse.save_checkpoint_v3'::regproc),
          'v_value_bytes :=',
          'IF p_checkpoint_name = ''broken'' THEN RETURN; END IF; v_value_bytes :=');
        END $probe$;
    "#,
        )
        .await
        .unwrap();
    harness.worker.handle("save", |_: Value, context: HandlerContext| async move {
        let failed = context.checkpoint_with_permit("broken", provider(), || async { Ok(1) }).await;
        assert!(failed.unwrap_err().message.contains("save_checkpoint_v3"));
        context.checkpoint_with_permit("next", provider(), || async { Ok(2) }).await
    });
    let task = harness.enqueue("save", Value::Null).await;
    harness.run_once().await;
    assert_eq!(harness.result(task).await, Some(json!(2)));
    assert_eq!(calls(&client).await, 2);
}

#[tokio::test]
async fn an_ambiguous_permit_sqlstate_closes_admission_even_if_caught() {
    let Some(harness) = harness("permit_ambiguous").await else { return };
    let client = budgets(&harness).await;
    probe_after_debit(&client, "
        IF p_checkpoint_name <> 'next' THEN RAISE EXCEPTION USING ERRCODE = p_checkpoint_name; END IF;
    ").await;
    let effects = Arc::new(AtomicUsize::new(0));
    let counted = effects.clone();
    harness.worker.handle("request", move |_: Value, context: HandlerContext| {
        let counted = counted.clone();
        async move {
            let effect = || async { Ok(counted.fetch_add(1, Ordering::SeqCst)) };
            let _ = context.checkpoint_with_permit("22023", provider(), effect).await.unwrap_err();
            let mut ordinary = Box::pin(context.checkpoint("ordinary", || async { Ok(42) }));
            assert!(futures_util::poll!(&mut ordinary).is_pending());
            let failed =
                context.checkpoint_with_permit("08006", provider(), effect).await.unwrap_err();
            assert!(matches!(
                context.continue_as_new(&"next").await,
                Err(Error::InvalidArgument(_))
            ));
            assert_eq!(
                context.checkpoint_with_permit("next", provider(), effect).await,
                Err(failed)
            );
            ordinary.await
        }
    });
    let task = harness.enqueue("request", Value::Null).await;
    harness.run_once().await;
    assert_eq!(calls(&client).await, 2);
    assert_eq!(effects.load(Ordering::SeqCst), 0);
    assert_eq!(
        harness.admin.get_checkpoint(task, "ordinary").await.unwrap().unwrap().value,
        json!(42)
    );
    let retry = harness.admin.get_task(task).await.unwrap().unwrap();
    assert!(matches!(retry.state, TaskState::Ready | TaskState::Scheduled));
    assert!(retry.error.unwrap()["message"].as_str().unwrap().contains("postgres"));
}

#[tokio::test]
async fn a_permit_failure_does_not_replace_a_terminal_handler_error() {
    let Some(harness) = harness("permit_terminal").await else { return };
    let client = budgets(&harness).await;
    probe_after_debit(&client, "RAISE EXCEPTION USING ERRCODE = '08006';").await;
    harness.worker.handle("request", |_: Value, context: HandlerContext| async move {
        let conflict = context
            .checkpoint_with_permit("own", CheckpointPermit::new("task"), || async { Ok(1) })
            .await;
        let _ = context
            .checkpoint_with_permit("lost", provider(), || async { Ok(2) })
            .await
            .unwrap_err();
        conflict
    });
    let task = task_with_budget(&harness, "request").await;
    harness.run_once().await;
    assert_eq!(calls(&client).await, 2);
    let failed = harness.admin.get_task(task).await.unwrap().unwrap();
    assert_eq!(failed.state, TaskState::Failed);
    assert_eq!(failed.error.unwrap()["name"], "CheckpointPermitConflictError");
}

#[tokio::test]
async fn an_ambiguous_permit_reply_reconciles_ownership_before_retry() {
    let retries = Arc::new(AtomicUsize::new(0));
    let counted = retries.clone();
    let mut options = WorkerOptions::default();
    options.retry_delay = Some(Arc::new(move |_, _| {
        counted.fetch_add(1, Ordering::SeqCst);
        Some(HOUR)
    }));
    let Some(harness) = harness_with("permit_lost_suspension", options).await else { return };
    let client = budgets(&harness).await;
    client
        .batch_execute(
            r#"
        DO $probe$ BEGIN EXECUTE replace(
          pg_get_functiondef('workhorse.checkpoint_permit_v1'::regproc),
          'status := ''scheduled'';',
          'worker_id := ''bad reply''; status := ''scheduled'';');
        END $probe$;
    "#,
        )
        .await
        .unwrap();
    let (reply, mut replies) = mpsc::unbounded_channel();
    harness.worker.handle("schedule", move |_: Value, context: HandlerContext| {
        let reply = reply.clone();
        async move {
            context.cooldown("provider", HOUR).await?;
            let error = context
                .checkpoint_with_permit("request", provider(), || async { Ok(1) })
                .await
                .unwrap_err();
            reply.send(error.message).unwrap();
            Ok(42)
        }
    });
    let task = harness.enqueue("schedule", Value::Null).await;
    harness.run_once().await;
    assert!(replies.try_recv().unwrap().contains("checkpoint_permit_v1"));
    assert_eq!(harness.state(task).await, TaskState::Scheduled);
    assert_eq!(calls(&client).await, 1);
    assert_eq!(retries.load(Ordering::SeqCst), 0);
}

#[tokio::test]
async fn a_sibling_permit_failure_does_not_cancel_a_running_operation() {
    let Some(harness) = harness("permit_pending_sibling").await else { return };
    let client = budgets(&harness).await;
    probe_after_debit(
        &client,
        "IF p_checkpoint_name = 'broken' THEN worker_id := 'bad reply'; END IF;",
    )
    .await;
    let (result, mut results) = mpsc::unbounded_channel();
    harness.worker.handle("sibling", move |_: Value, context: HandlerContext| {
        let result = result.clone();
        async move {
            let (start, started) = oneshot::channel();
            let (release, released) = oneshot::channel();
            let (value, ()) = tokio::join!(biased;
                context.checkpoint_with_permit("pending", provider(), || async {
                    start.send(()).unwrap();
                    released.await.unwrap();
                    Ok(42)
                }),
                async {
                    started.await.unwrap();
                    let failed = context.checkpoint_with_permit("broken", provider(), || async { Ok(2) }).await.unwrap_err();
                    assert_eq!(context.checkpoint_with_permit("next", provider(), || async { Ok(3) }).await, Err(failed));
                    tokio::task::yield_now().await;
                    let _ = release.send(());
                }
            );
            result.send(value).unwrap();
            Ok(1)
        }
    });
    let task = harness.enqueue("sibling", Value::Null).await;
    tokio::time::timeout(WAIT, harness.run_once()).await.unwrap();
    assert_eq!(calls(&client).await, 2);
    assert_eq!(results.try_recv().unwrap(), Ok(42));
    assert_eq!(
        harness.admin.get_checkpoint(task, "pending").await.unwrap().unwrap().value,
        json!(42)
    );
    let retry = harness.admin.get_task(task).await.unwrap().unwrap();
    assert!(matches!(retry.state, TaskState::Ready | TaskState::Scheduled));
    assert!(retry.error.unwrap()["message"].as_str().unwrap().contains("checkpoint_permit_v1"));
}

#[tokio::test]
async fn a_sibling_permit_failure_preserves_the_result_of_an_active_save() {
    let Some(harness) = harness("permit_sibling").await else { return };
    let client = budgets(&harness).await;
    probe_after_debit(
        &client,
        "IF p_checkpoint_name = 'broken' THEN worker_id := 'bad reply'; END IF;",
    )
    .await;
    client.batch_execute("SELECT pg_advisory_lock(136)").await.unwrap();
    let (result, mut saved) = mpsc::unbounded_channel();
    harness.worker.handle("sibling", move |_: Value, context: HandlerContext| {
        let client = client.clone();
        let result = result.clone();
        async move {
            let (value, ()) = tokio::join!(
                context.checkpoint_with_permit("done", provider(), || async { Ok(42) }),
                async {
                    blocked(&client, 1).await;
                    let failed = context
                        .checkpoint_with_permit("broken", provider(), || async { Ok(2) })
                        .await;
                    client.batch_execute("SELECT pg_advisory_unlock(136)").await.unwrap();
                    assert!(failed.is_err());
                }
            );
            result.send(value).unwrap();
            Ok(42)
        }
    });
    let task = harness.enqueue("sibling", Value::Null).await;
    tokio::time::timeout(WAIT, harness.run_once()).await.unwrap();
    assert_eq!(saved.try_recv().unwrap(), Ok(42));
    assert!(matches!(harness.state(task).await, TaskState::Ready | TaskState::Scheduled));
    assert_eq!(harness.admin.get_checkpoint(task, "done").await.unwrap().unwrap().value, json!(42));
}

#[tokio::test]
async fn stale_permit_and_stale_save_reconcile_cancellation_without_another_callback() {
    let Some(harness) = harness("permit_stale").await else { return };
    let client = budgets(&harness).await;
    let queue = Arc::new(Queue::connect(harness.database.url(), QUEUE).await.unwrap());
    let effects = Arc::new(AtomicUsize::new(0));
    let counted = effects.clone();
    let (reply, mut replies) = mpsc::unbounded_channel();
    harness.worker.handle("stale", move |save: bool, context: HandlerContext| {
        let queue = queue.clone();
        let counted = counted.clone();
        let reply = reply.clone();
        async move {
            let mut ordinary = Box::pin(context.checkpoint("ordinary", || async {
                counted.fetch_add(1000, Ordering::SeqCst);
                Ok(42)
            }));
            assert!(futures_util::poll!(&mut ordinary).is_pending());
            if !save {
                queue.cancel(context.task().id, None, None).await?;
            }
            let result = context
                .checkpoint_with_permit("request", provider(), || async {
                    counted.fetch_add(1, Ordering::SeqCst);
                    queue.cancel(context.task().id, None, None).await?;
                    Ok(1)
                })
                .await;
            assert!(result.is_err());
            reply.send(ordinary.await).unwrap();
            assert!(context
                .checkpoint_with_permit("next", provider(), || async {
                    counted.fetch_add(100, Ordering::SeqCst);
                    Ok(2)
                })
                .await
                .is_err());
            Ok(Value::Null)
        }
    });
    for save in [false, true] {
        let task = harness.enqueue("stale", json!(save)).await;
        harness.run_once().await;
        assert_eq!(
            replies.try_recv().unwrap().unwrap_err().name.as_deref(),
            Some("LeaseLostError")
        );
        assert_eq!(harness.state(task).await, TaskState::Canceled);
        assert!(harness.admin.get_checkpoint(task, "request").await.unwrap().is_none());
        assert!(harness.admin.get_checkpoint(task, "ordinary").await.unwrap().is_none());
    }
    assert_eq!(effects.load(Ordering::SeqCst), 1);
    assert_eq!(calls(&client).await, 2);
}

#[tokio::test]
async fn shutdown_preserves_a_ready_permit_callback() {
    shutdown_with_permit_result(false).await;
}

#[tokio::test]
async fn shutdown_preserves_a_pending_permit_save() {
    shutdown_with_permit_result(true).await;
}

async fn shutdown_with_permit_result(during_save: bool) {
    let mut options = WorkerOptions::default();
    options.shutdown_grace_period = Duration::from_millis(100);
    let name = if during_save { "permit_shutdown_save" } else { "permit_shutdown_callback" };
    let Some(harness) = harness_with(name, options).await else { return };
    let client = budgets(&harness).await;
    if during_save {
        client.batch_execute("SELECT pg_advisory_lock(136)").await.unwrap();
    }
    let (started, mut callbacks) = mpsc::unbounded_channel();
    harness.worker.handle("shutdown", move |_: Value, context: HandlerContext| {
        let started = started.clone();
        async move {
            let value = context
                .checkpoint_with_permit("done", provider(), || async {
                    started.send(context.cancellation().clone()).unwrap();
                    if !during_save {
                        context.cancellation().cancelled().await;
                    }
                    Ok(42)
                })
                .await?;
            assert!(context
                .checkpoint_with_permit("next", provider(), || async { Ok(2) })
                .await
                .is_err());
            Ok(value)
        }
    });
    let task = harness.enqueue("shutdown", Value::Null).await;
    let (stop, running) = harness.run();
    tokio::time::timeout(WAIT, async {
        let token = callbacks.recv().await.unwrap();
        if during_save {
            blocked(&client, 1).await;
        }
        stop.send(()).unwrap();
        token.cancelled().await;
        assert_eq!(token.reason(), Some(workhorse::CancelReason::Shutdown));
        if during_save {
            client.batch_execute("SELECT pg_advisory_unlock(136)").await.unwrap();
        }
        running.await.unwrap().unwrap();
    })
    .await
    .unwrap();
    assert_eq!(calls(&client).await, 1);
    assert_eq!(harness.result(task).await, Some(json!(42)));
    assert_eq!(harness.admin.get_checkpoint(task, "done").await.unwrap().unwrap().value, json!(42));
}

#[tokio::test]
async fn shutdown_aborts_the_callback_drain_and_queued_turn() {
    let mut options = WorkerOptions::default();
    options.shutdown_grace_period = Duration::from_millis(150);
    let Some(harness) = harness_with("permit_abort", options).await else { return };
    let client = budgets(&harness).await;
    let task = harness.enqueue("abort", Value::Null).await;
    harness.worker.handle("abort", |_: Value, context: HandlerContext| async move {
        let (active, drain, queued) = tokio::join!(biased;
            context.checkpoint_with_permit::<i32, _, _>("active", provider().with_cost(5), std::future::pending),
            context.checkpoint_with_permit("drain", provider(), || async { Ok(2) }),
            context.checkpoint_with_permit("queued", provider(), || async { Ok(3) }),
        );
        assert!(active.is_err() && drain.is_err() && queued.is_err());
        active
    });
    let (stop, running) = harness.run();
    tokio::time::timeout(WAIT, async {
        while calls(&client).await < 2 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        stop.send(()).unwrap();
        running.await.unwrap().unwrap();
    })
    .await
    .unwrap();
    assert_eq!(calls(&client).await, 2);
    assert_eq!(harness.state(task).await, TaskState::Ready);
}

#[tokio::test]
async fn callback_drop_preserves_ordinary_takeover_only_for_ordinary_flights() {
    let Some(harness) = harness("permit_takeover").await else { return };
    let client = budgets(&harness).await;
    let task = harness.enqueue("takeover", Value::Null).await;
    harness.worker.handle("takeover", |_: Value, context: HandlerContext| async move {
        for (driver_permit, waiter_permit) in [(false, false), (true, false), (false, true)] {
            let name = format!("step-{driver_permit}-{waiter_permit}");
            let started = tokio::sync::Notify::new();
            let hang = || async {
                started.notify_one();
                std::future::pending::<Result<i32, HandlerError>>().await
            };
            let mut driver = Box::pin(async {
                if driver_permit {
                    context.checkpoint_with_permit(&name, provider(), hang).await
                } else {
                    context.checkpoint(&name, hang).await
                }
            });
            tokio::select! {
                result = &mut driver => panic!("unexpected result: {result:?}"),
                () = started.notified() => (),
            }
            let mut waiter = Box::pin(async {
                if waiter_permit {
                    context.checkpoint_with_permit(&name, provider(), || async { Ok(2) }).await
                } else {
                    context.checkpoint(&name, || async { Ok(2) }).await
                }
            });
            assert!(futures_util::poll!(&mut waiter).is_pending());
            drop(driver);
            assert_eq!(waiter.await.is_err(), driver_permit || waiter_permit);
        }
        Ok(42)
    });
    tokio::time::timeout(WAIT, harness.run_once()).await.unwrap();
    assert_eq!(harness.result(task).await, Some(json!(42)));
    assert_eq!(calls(&client).await, 1);
}

async fn budgets(harness: &Harness) -> Arc<Client> {
    let client = harness.database.connect().await;
    client
        .batch_execute(
            r#"
        SELECT * FROM workhorse.sync_budgets_v1('test', '[
          {"name":"provider","rate":{"limit":5,"intervalMs":60000,"burst":5}},
          {"name":"task","rate":{"limit":1,"intervalMs":60000,"burst":4}},
          {"name":"slots","maxActive":1}]');
        CREATE SEQUENCE workhorse.test_permit_calls;
        DO $probe$ BEGIN EXECUTE replace(
          pg_get_functiondef('workhorse.checkpoint_permit_v1'::regproc),
          'IF p_checkpoint_name IS NULL',
          'PERFORM nextval(''workhorse.test_permit_calls''); IF p_checkpoint_name IS NULL');
        END $probe$;
        DO $probe$ BEGIN EXECUTE replace(
          pg_get_functiondef('workhorse.save_checkpoint_v3'::regproc),
          'v_value_bytes :=',
          'PERFORM pg_advisory_xact_lock_shared(136); v_value_bytes :=');
        END $probe$;
    "#,
        )
        .await
        .unwrap();
    Arc::new(client)
}

async fn calls(client: &Client) -> i64 {
    client.query_one("SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM workhorse.test_permit_calls", &[]).await.unwrap().get(0)
}

async fn blocked(client: &Client, count: i64) {
    tokio::time::timeout(WAIT, async {
        loop {
            let locks: i64 = client
                .query_one(
                    "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()
                 AND wait_event = 'advisory' AND state = 'active' AND query LIKE '%checkpoint%'",
                    &[],
                )
                .await
                .unwrap()
                .get(0);
            if locks == count {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
}

async fn task_with_budget(harness: &Harness, task_type: &str) -> Uuid {
    let mut options = EnqueueOptions::default();
    options.max_attempts = 3;
    options.budget = Some("task".into());
    harness.queue.enqueue(task_type, &Value::Null, options).await.unwrap().task_id
}

async fn refill(client: &Client) {
    client.batch_execute("UPDATE workhorse.budget_bucket SET refilled_at = refilled_at - interval '60 seconds' WHERE budget_name = 'provider'").await.unwrap();
}

#[tokio::test]
async fn a_dropped_continuation_blocks_permits_and_handler_settlement() {
    dropped_continuation(false).await;
    dropped_continuation(true).await;
}

async fn dropped_continuation(wait_for_permit: bool) {
    let Some(harness) = harness("continue_drop").await else { return };
    let client = budgets(&harness).await;
    let task = harness.enqueue("report", Value::Null).await;
    let observer = client.clone();
    let effects = Arc::new(AtomicUsize::new(0));
    let counted = effects.clone();
    let (returned, mut receipt) = mpsc::unbounded_channel();
    harness.worker.handle("report", move |_: Value, context: HandlerContext| {
        let client = observer.clone();
        let returned = returned.clone();
        let counted = counted.clone();
        async move {
            client
                .query_one(
                    "SELECT pg_advisory_lock(hashtextextended('workhorse:queue-tier:' || $1, 0))",
                    &[&QUEUE],
                )
                .await?;
            let mut continuation = Box::pin(context.continue_as_new(&"next"));
            tokio::select! {
                result = &mut continuation => panic!("continuation did not block: {result:?}"),
                () = async {
                    loop {
                        let blocked: bool = client.query_one(
                            "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database()
                             AND query LIKE '%continue_as_new_v1%' AND wait_event = 'advisory'
                             AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))", &[],
                        ).await.unwrap().get(0);
                        if blocked {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                } => (),
            }
            drop(continuation);
            let mut permit = Box::pin(context.checkpoint_with_permit("late", provider(), || async {
                Ok(counted.fetch_add(1, Ordering::SeqCst))
            }));
            let pending = tokio::time::timeout(Duration::from_millis(200), &mut permit).await.is_err();
            returned.send(pending).unwrap();
            if pending && wait_for_permit {
                let refused = permit.await.is_err()
                    && context.cancellation().reason() == Some(workhorse::CancelReason::Suspended);
                returned.send(refused).unwrap();
            }
            Ok(42)
        }
    });
    let unlock = async {
        let pending = receipt.recv().await.unwrap();
        if !wait_for_permit {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let state = harness.state(task).await;
        client.batch_execute("SELECT pg_advisory_unlock_all()").await.unwrap();
        (pending, state)
    };
    let ((pending, state), ()) =
        tokio::time::timeout(WAIT, async { tokio::join!(unlock, harness.run_once()) })
            .await
            .unwrap();
    assert_eq!(effects.load(Ordering::SeqCst), 0);
    assert_eq!(calls(&client).await, 0);
    assert!(pending);
    if wait_for_permit {
        assert_eq!(receipt.try_recv(), Ok(true));
    }
    assert_eq!(state, TaskState::Active);
    assert_eq!(harness.state(task).await, TaskState::Succeeded);
    let successor = client
        .query_one(
            "SELECT payload FROM workhorse.task_continuation JOIN workhorse.task ON task_id = id
             WHERE predecessor_task_id = $1",
            &[&task],
        )
        .await
        .unwrap();
    assert_eq!(successor.get::<_, Value>(0), json!("next"));
}

#[tokio::test]
async fn only_a_known_continuation_refusal_reopens_permit_admission() {
    let Some(harness) = harness("continue_reply").await else { return };
    let client = budgets(&harness).await;
    let (saved, mut contexts) = mpsc::unbounded_channel();
    harness.worker.handle("report", move |unknown: bool, context: HandlerContext| {
        let saved = saved.clone();
        async move {
            saved.send(context.clone()).unwrap();
            drop(context.continue_as_new(&"not started"));
            let refusal = context.continue_as_new(&"next").await.unwrap_err();
            let permit =
                context.checkpoint_with_permit("send", provider(), || async { Ok(1) }).await;
            if unknown {
                assert!(matches!(refusal, Error::UnexpectedStatus { .. }));
                assert_eq!(permit.unwrap_err().message, refusal.to_string());
            } else {
                assert!(matches!(refusal, Error::InvalidArgument(_)));
                assert_eq!(permit.unwrap(), 1);
            }
            Ok(42)
        }
    });
    for unknown in [false, true] {
        if unknown {
            client
                .batch_execute(
                    "DO $probe$ BEGIN EXECUTE replace(
                       pg_get_functiondef('workhorse.continue_as_new_v1'::regproc),
                       '''unsupported''::text', '''unknown_reply''::text'); END $probe$;",
                )
                .await
                .unwrap();
        }
        let mut options = EnqueueOptions::default();
        options.max_attempts = 1;
        options.idempotency = Some(workhorse::Idempotency::new(unknown.to_string()));
        let task = harness.queue.enqueue("report", &unknown, options).await.unwrap().task_id;
        harness.run_once().await;
        let context = contexts.try_recv().unwrap();
        assert!(matches!(context.continue_as_new(&"late").await, Err(Error::InvalidArgument(_))));
        assert_eq!(calls(&client).await, 1);
        let snapshot = harness.admin.get_task(task).await.unwrap().unwrap();
        if unknown {
            assert_eq!(snapshot.state, TaskState::Failed);
            assert!(snapshot.error.unwrap()["message"].as_str().unwrap().contains("unknown_reply"));
        } else {
            assert_eq!(snapshot.state, TaskState::Succeeded);
        }
    }
}

#[tokio::test]
async fn a_dropped_sql_call_can_still_suspend_before_the_handler_settles() {
    let Some(harness) = harness("permit_settle").await else { return };
    let client = budgets(&harness).await;
    let task = harness.enqueue("early", Value::Null).await;
    let observer = client.clone();
    let (returned, mut receipt) = mpsc::unbounded_channel();
    harness.worker.handle("early", move |_: Value, context: HandlerContext| {
        let client = observer.clone();
        let returned = returned.clone();
        async move {
            context.cooldown("provider", HOUR).await?;
            client
                .batch_execute(
                    "SELECT pg_advisory_lock(hashtextextended('workhorse:budget:provider', 0))",
                )
                .await?;
            let mut call =
                Box::pin(context.checkpoint_with_permit("late", provider(), || async { Ok(1) }));
            assert!(futures_util::poll!(&mut call).is_pending());
            blocked(&client, 1).await;
            drop(call);
            returned.send(()).unwrap();
            Ok(42)
        }
    });
    let unlock = async {
        receipt.recv().await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(harness.state(task).await, TaskState::Active);
        client.batch_execute("SELECT pg_advisory_unlock_all()").await.unwrap();
    };
    tokio::time::timeout(WAIT, async { tokio::join!(unlock, harness.run_once()) }).await.unwrap();
    assert_eq!(harness.state(task).await, TaskState::Scheduled);
    assert_eq!(calls(&client).await, 1);
}

#[tokio::test]
async fn an_attempt_timeout_stops_a_self_join_and_a_nested_drain() {
    let Some(harness) = harness("permit_cycle").await else { return };
    let client = budgets(&harness).await;
    harness.worker.handle("cycle", |inner: String, context: HandlerContext| async move {
        context
            .checkpoint_with_permit("outer", provider().with_cost(5), || async {
                context.checkpoint_with_permit(&inner, provider(), || async { Ok(2) }).await
            })
            .await
    });
    for inner in ["outer", "inner"] {
        let mut options = EnqueueOptions::default();
        options.execution_timeout_ms = Some(500);
        options.max_attempts = 1;
        let task = harness.queue.enqueue("cycle", &inner, options).await.unwrap().task_id;
        tokio::time::timeout(WAIT, harness.run_once()).await.unwrap();
        assert_eq!(harness.state(task).await, TaskState::Failed);
        assert!(harness.admin.get_checkpoint(task, "outer").await.unwrap().is_none());
        refill(&client).await;
    }
    assert_eq!(calls(&client).await, 3);
}

#[tokio::test]
async fn dropped_drain_and_turn_waiters_do_not_block_another_permit() {
    let Some(harness) = harness("permit_waiter").await else { return };
    let client = budgets(&harness).await;
    let task = harness.enqueue("cancel", Value::Null).await;
    harness.worker.handle("cancel", move |_: Value, context: HandlerContext| {
        let client = client.clone();
        async move {
            let mut driver = Box::pin(context.checkpoint_with_permit::<i32, _, _>(
                "active",
                provider().with_cost(5),
                std::future::pending,
            ));
            let mut drain =
                Box::pin(context.checkpoint_with_permit("drain", provider(), || async { Ok(2) }));
            let mut queued =
                Box::pin(context.checkpoint_with_permit("queued", provider(), || async { Ok(3) }));
            tokio::select! {
                biased;
                result = &mut driver => panic!("driver ended: {result:?}"),
                result = &mut drain => panic!("drain ended: {result:?}"),
                result = &mut queued => panic!("queued ended: {result:?}"),
                () = async {
                    while calls(&client).await < 2 {
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                } => (),
            }
            drop(queued);
            drop(drain);
            refill(&client).await;
            let result =
                context.checkpoint_with_permit("next", provider(), || async { Ok(42) }).await;
            drop(driver);
            assert_eq!(calls(&client).await, 3);
            result
        }
    });
    tokio::time::timeout(WAIT, harness.run_once()).await.unwrap();
    assert_eq!(harness.result(task).await, Some(json!(42)));
}

#[tokio::test]
async fn permits_wait_for_parallel_saves_then_recheck_or_suspend_and_replay() {
    for replenish in [true, false] {
        let Some(harness) = harness("permit_parallel").await else { return };
        let client = budgets(&harness).await;
        client.batch_execute("SELECT pg_advisory_lock(136)").await.unwrap();
        let task = task_with_budget(&harness, "parallel").await;
        let effects = Arc::new(Mutex::new(Vec::new()));
        let counted = effects.clone();
        harness.worker.handle("parallel", move |_: Value, context: HandlerContext| {
            let counted = counted.clone();
            async move {
                let calls = (0..10).map(|index| {
                    let context = &context;
                    let counted = counted.clone();
                    async move {
                        context
                            .checkpoint_with_permit(
                                &format!("part-{index}"),
                                provider(),
                                || async {
                                    counted.lock().unwrap().push(index);
                                    Ok(index)
                                },
                            )
                            .await
                    }
                });
                let results: Result<Vec<_>, _> = join_all(calls).await.into_iter().collect();
                Ok(json!([context.task().attempt, context.task().fence_token, results?]))
            }
        });
        let hold = async {
            blocked(&client, 5).await;
            let beat = async || {
                client
                    .query_one(
                        "SELECT heartbeat_at FROM workhorse.task_runtime WHERE task_id = $1",
                        &[&task],
                    )
                    .await
                    .unwrap()
                    .get::<_, DateTime<Utc>>(0)
            };
            let first = beat().await;
            tokio::time::sleep(Duration::from_millis(350)).await;
            assert!(beat().await > first);
            assert_eq!(calls(&client).await, 6);
            assert_eq!(effects.lock().unwrap().len(), 5);
            assert_eq!(harness.state(task).await, TaskState::Active);
            if replenish {
                refill(&client).await;
            }
            client.batch_execute("SELECT pg_advisory_unlock(136)").await.unwrap();
        };
        tokio::time::timeout(WAIT, async { tokio::join!(hold, harness.run_once()) }).await.unwrap();
        if !replenish {
            assert_eq!(harness.state(task).await, TaskState::Scheduled);
            assert_eq!(calls(&client).await, 7);
            let row = client.query_one("SELECT fence_token, (SELECT count(*) FROM workhorse.task_checkpoint WHERE task_id=$1) FROM workhorse.task_permit_suspension WHERE task_id=$1", &[&task]).await.unwrap();
            assert_eq!(row.get::<_, i64>(1), 5);
            refill(&client).await;
            harness.wake(task).await;
            harness.run_once().await;
            let result = harness.result(task).await.unwrap();
            assert_ne!(result[1], row.get::<_, i64>(0));
            let paid_twice: bool = client
                .query_one(
                    "SELECT tokens < 3 FROM workhorse.budget_bucket WHERE budget_name = 'task'",
                    &[],
                )
                .await
                .unwrap()
                .get(0);
            assert!(paid_twice);
        }
        assert_eq!(harness.state(task).await, TaskState::Succeeded);
        let result = harness.result(task).await.unwrap();
        assert_eq!(result[0], 1);
        assert_eq!(result[2], json!([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
        let mut effects = effects.lock().unwrap();
        effects.sort();
        assert_eq!(*effects, (0..10).collect::<Vec<_>>());
    }
}

#[tokio::test]
async fn dropping_a_permit_during_admission_or_save_keeps_the_flight_and_accounting() {
    for save in [false, true] {
        let Some(harness) = harness("permit_drop").await else { return };
        let client = budgets(&harness).await;
        let task = harness.enqueue("drop", Value::Null).await;
        let observer = client.clone();
        harness.worker.handle("drop", move |_: Value, context: HandlerContext| {
            let client = observer.clone();
            async move {
                client
                    .batch_execute(if save {
                        "SELECT pg_advisory_lock(136)"
                    } else {
                        "SELECT pg_advisory_lock(hashtextextended('workhorse:budget:provider', 0))"
                    })
                    .await?;
                let called = AtomicUsize::new(0);
                let mut driver = Box::pin(context.checkpoint_with_permit(
                    "first",
                    provider().with_cost(5),
                    || async {
                        called.fetch_add(1, Ordering::SeqCst);
                        Ok(1)
                    },
                ));
                tokio::select! {
                    result = &mut driver => panic!("driver ended: {result:?}"),
                    () = blocked(&client, 1) => (),
                }
                let mut joiner = Box::pin(
                    context.checkpoint::<i32, _, _>("first", || async { panic!("takeover") }),
                );
                assert!(futures_util::poll!(&mut joiner).is_pending());
                drop(driver);
                let mut next =
                    Box::pin(
                        context.checkpoint_with_permit("second", provider(), || async { Ok(3) }),
                    );
                assert!(tokio::time::timeout(Duration::from_millis(150), &mut next).await.is_err());
                assert_eq!(calls(&client).await, if save { 2 } else { 1 });
                assert_eq!(called.load(Ordering::SeqCst), usize::from(save));
                client.batch_execute("SELECT pg_advisory_unlock_all()").await?;
                let (joined, next) = tokio::join!(joiner, next);
                assert!(joined.is_err());
                next
            }
        });
        tokio::time::timeout(WAIT, harness.run_once()).await.unwrap();
        assert_eq!(harness.state(task).await, TaskState::Scheduled);
        assert_eq!(harness.admin.get_checkpoint(task, "first").await.unwrap().is_some(), save);
        assert_eq!(calls(&client).await, if save { 3 } else { 2 });
    }
}

#[tokio::test]
async fn permit_hit_uses_sql_and_compatible_calls_share_the_initiator_policy() {
    let Some(harness) = harness("permit_mixed").await else { return };
    let client = budgets(&harness).await;
    let task = task_with_budget(&harness, "mixed").await;
    let observer = client.clone();
    harness.worker.handle("mixed", move |_: Value, context: HandlerContext| {
        let client = observer.clone();
        async move {
            let own = || CheckpointPermit::new("task");
            let other = || async { Ok(json!("wrong callback")) };
            let (plain, joined) = tokio::join!(biased;
                context.checkpoint_with_input("plain", &Value::Null, || async { Ok(Value::Null) }),
                context.checkpoint_with_permit("plain", own(), other)
            );
            assert_eq!((plain?, joined?), (Value::Null, Value::Null));
            assert_eq!(calls(&client).await, 0);
            client.batch_execute("SELECT pg_advisory_lock(hashtextextended('workhorse:budget:task', 0))").await?;
            let hit = context.checkpoint_with_input_and_permit("plain", &Value::Null, own(), other);
            let unlock = async {
                blocked(&client, 1).await;
                client.batch_execute("SELECT pg_advisory_unlock_all()").await.unwrap();
            };
            let (value, ()) = tokio::join!(hit, unlock);
            assert_eq!(value?, Value::Null);
            let (charged, plain, joined, conflict) = tokio::join!(biased;
                context.checkpoint_with_input_and_permit("paid", &1, provider().with_cost(2), || async {
                    let committed: bool = client.query_one("SELECT tokens = 3 FROM workhorse.budget_bucket WHERE budget_name = 'provider'", &[]).await?.get(0);
                    assert!(committed);
                    Ok(json!(42))
                }),
                context.checkpoint("paid", other),
                context.checkpoint_with_input_and_permit("paid", &1, own(), other),
                context.checkpoint_with_input_and_permit("paid", &2, provider(), other)
            );
            assert_eq!([charged?, plain?, joined?], [json!(42), json!(42), json!(42)]);
            assert_eq!(conflict.unwrap_err().name.as_deref(), Some("CheckpointInputConflictError"));
            assert_eq!(calls(&client).await, 2);
            context.checkpoint_with_input_and_permit("paid", &2, own(), other).await
        }
    });
    tokio::time::timeout(WAIT, harness.run_once()).await.unwrap();
    let failed = harness.admin.get_task(task).await.unwrap().unwrap();
    assert_eq!(failed.state, TaskState::Failed);
    assert_eq!(failed.current_attempt, 1);
    assert_eq!(failed.error.unwrap()["name"], "CheckpointInputConflictError");
    assert_eq!(calls(&client).await, 3);
    let saved = harness.admin.get_checkpoint(task, "plain").await.unwrap().unwrap();
    assert_eq!(saved.input_fingerprint, Some(checkpoint_input_fingerprint(&Value::Null).unwrap()));
}
