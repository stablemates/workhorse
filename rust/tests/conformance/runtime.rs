//! Executors for the `failures` and `runtime` fixtures, which drive the Rust worker.
//!
//! Each fixture runs in its own scratch database and mirrors the Go lane's executor for the same
//! fixture kind. A database stall that PostgreSQL controls stands in for a timing assumption
//! wherever the fixture measures ordering or cadence.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::Instant;
use tokio_postgres::{Client, NoTls};
use uuid::Uuid;
use workhorse::policies::{BudgetDefinition, RateLimit, RateLimitPolicyDefinition};
use workhorse::{
    Admin, AdminAudit, BatchItem, BatchOptions, BatchResult, CancelReason, CancelStatus,
    EnqueueOptions, Error, HandlerContext, HandlerError, Queue, QueueTier, Worker, WorkerOptions,
};

use super::super::support::{scratch_database, ScratchDatabase};
use super::database::describe;
use super::ledger::Outcome;

const FIXTURE_TIMEOUT: Duration = Duration::from_secs(30);
const WAIT: Duration = Duration::from_secs(10);

pub(crate) type Checked<T = ()> = Result<T, String>;

/// The `runtime` fixture kinds whose executors read worker state that the crate keeps private.
/// The crate compiles their executors into its own unit tests (`tests/crate_private`), so this
/// runner records them as [`Outcome::InCrate`].
pub(crate) const CRATE_PRIVATE_KINDS: &[&str] = &["heartbeat-cadence", "subscription-recovery"];

/// Runs one fixture from `failures.json` against the envelope the file declares.
pub async fn run_failure(fixture: &Value, envelope: &Value) -> Outcome {
    let name = format!("failure_{}", text(fixture, "id"));
    let Some(database) = scratch(&name).await else { return unset() };
    bounded(&name, failure(&database, fixture, envelope)).await
}

/// Runs one fixture from `runtime.json`.
pub async fn run_runtime(fixture: &Value) -> Outcome {
    let kind = text(fixture, "kind");
    match kind {
        #[cfg(not(feature = "opentelemetry"))]
        "trace-propagation" => {
            return Outcome::Skipped("the opentelemetry feature is off".into());
        }
        kind if CRATE_PRIVATE_KINDS.contains(&kind) => {
            return Outcome::InCrate(
                "it reads worker state that the crate keeps private, so the unit tests of the \
                 crate run it"
                    .into(),
            );
        }
        _ => {}
    }
    let name = format!("runtime_{}", text(fixture, "id"));
    let Some(database) = scratch(&name).await else { return unset() };
    let database = &database;
    let executor = async move {
        match kind {
            #[cfg(feature = "opentelemetry")]
            "trace-propagation" => trace::propagation(database, fixture).await,
            "suspension-replay" => suspension_replay(database, fixture).await,
            "suspension-race" => suspension_race(database, fixture).await,
            "replay-conflict" => replay_conflict(database, fixture).await,
            "lease-loss" => lease_loss(database, fixture).await,
            "refused-completion" => refused_completion(database, fixture).await,
            "batch" => batch(database, fixture).await,
            "cooperative-cancellation" => cooperative_cancellation(database, fixture).await,
            "expiration" => expiration(database, fixture).await,
            "poll-cadence" => poll_cadence(database, fixture).await,
            "graceful-drain" => graceful_drain(database, fixture).await,
            "slot-refill" => slot_refill(database, fixture).await,
            "queue-fairness" => queue_fairness(database, fixture).await,
            "queue-fairness-cost" => queue_fairness_cost(database, fixture).await,
            "budget-admission-race" => budget_admission_race(database, fixture).await,
            "missing-handler" => {
                without_type_filter(database, fixture, missing_handler(database, fixture)).await
            }
            "release-wait" => {
                without_type_filter(database, fixture, release_wait(database, fixture)).await
            }
            "release-run" => {
                without_type_filter(database, fixture, release_run(database, fixture)).await
            }
            "type-filtered-claim" => type_filtered_claim(database, fixture).await,
            "json-round-trip" => json_round_trip(database, fixture).await,
            "checkpoint-no-value" => checkpoint_no_value(database, fixture).await,
            "durable-script" => {
                super::durable_script::run_phase(database.url(), fixture, "all").await
            }
            "oversized-result" => oversized_result(database, fixture).await,
            "oversized-checkpoint" => oversized_checkpoint(database, fixture).await,
            "result-contract-failure" => result_contract_failure(database, fixture).await,
            "shutdown-cancellation" => shutdown_cancellation(database, fixture).await,
            "heartbeat-failure" => heartbeat_failure(database, fixture).await,
            "heartbeat-busy" => heartbeat_busy(database, fixture).await,
            "maintenance-phase-error" => maintenance_phase_error(database, fixture).await,
            other => Err(format!("the Rust runner does not know runtime kind {other}")),
        }
    };
    bounded(&name, Box::pin(executor)).await
}

pub(crate) async fn scratch(name: &str) -> Option<ScratchDatabase> {
    scratch_database(&name.replace('-', "_")).await
}

pub(crate) fn unset() -> Outcome {
    Outcome::Skipped("DATABASE_URL_TEST is unset".into())
}

/// Bounds an executor so a stall fails its fixture instead of hanging the runner.
pub(crate) async fn bounded(
    name: &str,
    executor: impl std::future::Future<Output = Checked>,
) -> Outcome {
    match tokio::time::timeout(FIXTURE_TIMEOUT, executor).await {
        Ok(Ok(())) => Outcome::Passed,
        Ok(Err(reason)) => Outcome::Failed(reason),
        Err(_) => Outcome::Failed(format!("{name} did not finish within {FIXTURE_TIMEOUT:?}")),
    }
}

pub(crate) fn text<'a>(fixture: &'a Value, field: &str) -> &'a str {
    fixture[field].as_str().unwrap_or_else(|| panic!("fixture field {field} is not a string"))
}

pub(crate) fn number(fixture: &Value, field: &str) -> i64 {
    fixture[field].as_i64().unwrap_or_else(|| panic!("fixture field {field} is not an integer"))
}

pub(crate) fn millis(fixture: &Value, field: &str) -> Duration {
    Duration::from_millis(u64::try_from(number(fixture, field)).expect("a positive duration"))
}

fn queue_name(fixture: &Value) -> String {
    format!("runtime-{}", text(fixture, "id"))
}

pub(crate) fn check(condition: bool, message: impl FnOnce() -> String) -> Checked {
    if condition {
        Ok(())
    } else {
        Err(message())
    }
}

pub(crate) fn driver(error: Error) -> String {
    error.to_string()
}

pub(crate) fn sql(error: tokio_postgres::Error) -> String {
    describe(&error)
}

pub(crate) async fn queue(database: &ScratchDatabase, fixture: &Value) -> Checked<Queue<Client>> {
    Queue::connect(database.url(), &queue_name(fixture)).await.map_err(driver)
}

pub(crate) fn worker(
    database: &ScratchDatabase,
    pool_size: usize,
    options: WorkerOptions,
) -> Checked<Worker> {
    let config = database.url().parse().map_err(sql)?;
    let manager = deadpool_postgres::Manager::new(config, NoTls);
    let pool = deadpool_postgres::Pool::builder(manager)
        .max_size(pool_size)
        .build()
        .map_err(|error| error.to_string())?;
    Worker::new(pool, options).map_err(driver)
}

pub(crate) fn options(fixture: &Value) -> WorkerOptions {
    {
        let mut worker_options = WorkerOptions::default();
        worker_options.queues = vec![queue_name(fixture)];
        worker_options.worker_name = Some(format!("rust-{}", text(fixture, "id")));
        worker_options.polling_only = true;
        worker_options.disable_registry = true;
        worker_options.poll_interval = Some(Duration::from_millis(5));
        worker_options
    }
}

pub(crate) fn lease_options(fixture: &Value) -> WorkerOptions {
    {
        let mut worker_options = options(fixture);
        worker_options.lease_duration = millis(fixture, "leaseMs");
        worker_options.heartbeat_interval = Some(millis(fixture, "heartbeatMs"));
        worker_options
    }
}

/// Runs `worker` in the background; sending on the returned channel starts its shutdown.
pub(crate) fn run(
    worker: &Worker,
) -> (oneshot::Sender<()>, tokio::task::JoinHandle<Result<(), Error>>) {
    let (stop, stopped) = oneshot::channel::<()>();
    let worker = worker.clone();
    let running = tokio::spawn(async move {
        worker
            .run(async move {
                let _ = stopped.await;
            })
            .await
    });
    (stop, running)
}

pub(crate) async fn run_once(worker: &Worker, expected: bool) -> Checked {
    let processed = worker.run_once().await.map_err(driver)?;
    check(processed == expected, || format!("run_once() processed={processed}, want {expected}"))
}

pub(crate) async fn eventually<F, Fut>(message: &str, predicate: F) -> Checked
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Checked<bool>>,
{
    eventually_within(WAIT, message, predicate).await
}

pub(crate) async fn eventually_within<F, Fut>(
    limit: Duration,
    message: &str,
    mut predicate: F,
) -> Checked
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Checked<bool>>,
{
    let deadline = Instant::now() + limit;
    while Instant::now() < deadline {
        if predicate().await? {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    Err(message.to_owned())
}

/// The state, attempt, and error name, wherever the task currently lives.
async fn task_state(client: &Client, task: Uuid) -> Checked<(String, i32, String)> {
    let row = client
        .query_one(
            "SELECT state::text, current_attempt, coalesce(error->>'name', '')
               FROM workhorse.task_runtime WHERE task_id = $1
             UNION ALL
             SELECT state::text, current_attempt, coalesce(error->>'name', '')
               FROM workhorse.task_outcome WHERE task_id = $1",
            &[&task],
        )
        .await
        .map_err(sql)?;
    Ok((row.get(0), row.get(1), row.get(2)))
}

pub(crate) async fn assert_state(client: &Client, task: Uuid, expected: &Value) -> Checked {
    let (state, attempt, error) = task_state(client, task).await?;
    let want_state = text(expected, "state");
    let want_attempt = number(expected, "attempt");
    check(state == want_state && i64::from(attempt) == want_attempt, || {
        format!("task {task} is {state}/{attempt}, want {want_state}/{want_attempt}")
    })?;
    match expected["errorName"].as_str() {
        Some(name) if !name.is_empty() => {
            check(error == name, || format!("task {task} failed with {error:?}, want {name:?}"))
        }
        _ => Ok(()),
    }
}

async fn attempt_outcomes(client: &Client, task: Uuid) -> Checked<Vec<String>> {
    let rows = client
        .query(
            "SELECT outcome::text FROM workhorse.attempt_history WHERE task_id = $1 ORDER BY attempt",
            &[&task],
        )
        .await
        .map_err(sql)?;
    Ok(rows.iter().map(|row| row.get(0)).collect())
}

async fn assert_outcomes(client: &Client, task: Uuid, expected: &[&str]) -> Checked {
    let outcomes = attempt_outcomes(client, task).await?;
    check(outcomes == expected, || format!("attempt outcomes {outcomes:?}, want {expected:?}"))
}

fn strings(value: &Value) -> Vec<&str> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).collect()
}

async fn failure(database: &ScratchDatabase, fixture: &Value, envelope: &Value) -> Checked {
    let client = database.connect().await;
    let queue = Queue::connect(database.url(), "failures").await.map_err(driver)?;
    let task_type = "protocol.failure";
    let mut options = EnqueueOptions::default();
    options.max_attempts = 1;
    let task = queue.enqueue(task_type, &json!({}), options).await.map_err(driver)?.task_id;
    let redacted = fixture["redactErrorDetails"].as_bool() == Some(true);
    if redacted {
        client
            .execute(
                "UPDATE workhorse.task SET payload_redact_keys = ARRAY['secret'] WHERE id = $1",
                &[&task],
            )
            .await
            .map_err(sql)?;
    }
    let declared = &fixture["error"];
    let message = fixture_message(&declared["message"])?;
    // The stack repeats the message, as a real stack does, so a stack that jsonb refuses fails here.
    let stack = format!("PaymentDeclined: {message}\n    at fixture");
    let mut error = HandlerError::new(message);
    error.name =
        (declared["declaresName"].as_bool() == Some(true)).then(|| "PaymentDeclined".into());
    error.stack = (declared["declaresStack"].as_bool() == Some(true)).then_some(stack);
    let worker = worker(database, 4, {
        let mut worker_options = options_without_queue();
        worker_options.queues = vec!["failures".into()];
        worker_options
    })?;
    worker.handle(task_type, move |_: Value, _| {
        let error = error.clone();
        async move { Err::<Value, _>(error) }
    });
    run_once(&worker, true).await?;
    let stored: Value = client
        .query_one("SELECT error FROM workhorse.task_outcome WHERE task_id = $1", &[&task])
        .await
        .map_err(sql)?
        .get(0);
    let fields = if redacted { &envelope["redactedFields"] } else { &envelope["fields"] };
    let mut want: Vec<&str> = strings(fields);
    let limits = &envelope["limits"];
    if fixture["envelope"]["truncated"] == Value::Bool(true) {
        want.push(text(limits, "truncatedField"));
        check(stored["truncated"] == Value::Bool(true), || {
            format!("envelope truncated {}, want true", stored["truncated"])
        })?;
    }
    want.sort_unstable();
    for field in ["name", "message", "stack"] {
        let limit = limits[field].as_u64().unwrap_or_default();
        if let Some(value) = stored[field].as_str() {
            check(value.len() as u64 <= limit, || {
                format!("envelope {field} has {} bytes, above its limit of {limit}", value.len())
            })?;
        }
    }
    let mut keys: Vec<&str> =
        stored.as_object().into_iter().flatten().map(|(key, _)| key.as_str()).collect();
    keys.sort_unstable();
    check(keys == want, || format!("envelope fields {keys:?}, want {want:?}"))?;
    let expected = &fixture["envelope"];
    let mut name = text(expected, "name");
    if name == "$generic" {
        name = text(&envelope["genericName"], "rust");
    }
    check(stored["name"] == name, || format!("envelope name {}, want {name}", stored["name"]))?;
    let expected_message = fixture_message(&expected["message"])?;
    check(stored["message"].as_str() == Some(expected_message.as_str()), || {
        format!("envelope message {}, want {}", stored["message"], expected["message"])
    })?;
    match expected["stack"].as_str() {
        Some("string") => {
            check(stored["stack"].as_str().is_some_and(|stack| !stack.is_empty()), || {
                format!("envelope stack {} is not a string", stored["stack"])
            })?
        }
        Some("stringOrNull") => {
            check(stored["stack"].is_null() || stored["stack"].is_string(), || {
                format!("envelope stack {} is neither a string nor null", stored["stack"])
            })?
        }
        _ => {}
    }
    let recorded = stored["name"].as_str().unwrap_or_default();
    for character in strings(&envelope["forbiddenNameCharacters"]) {
        check(!recorded.contains(character), || {
            format!("envelope name {recorded:?} contains {character:?}")
        })?;
    }
    Ok(())
}

/// The message a failures fixture describes. A Rust `String` holds only UTF-8, so an unpaired
/// surrogate becomes the text that `String::from_utf8_lossy` makes from the byte 0xFF, which is the
/// nearest input a Rust handler can produce.
fn fixture_message(message: &Value) -> Checked<String> {
    if let Some(text) = message.as_str() {
        return Ok(text.to_owned());
    }
    let parts = message.as_array().ok_or_else(|| format!("message {message} is not text"))?;
    let mut built = String::new();
    for part in parts {
        match (part.as_str(), part["unpairedSurrogate"].as_str(), part["repeat"].as_str()) {
            (Some(text), _, _) => built.push_str(text),
            (None, Some(_), _) => built.push_str(&String::from_utf8_lossy(&[0xFF])),
            (None, None, Some(repeat)) => {
                let count =
                    part["count"].as_u64().ok_or_else(|| format!("part {part} has no count"))?;
                built.push_str(&repeat.repeat(usize::try_from(count).map_err(|e| e.to_string())?));
            }
            (None, None, None) => {
                return Err(format!("message part {part} is not text, a repeat, or a surrogate"));
            }
        }
    }
    Ok(built)
}

fn options_without_queue() -> WorkerOptions {
    {
        let mut worker_options = WorkerOptions::default();
        worker_options.worker_name = Some(format!("rust-failure-{}", Uuid::new_v4()));
        worker_options.polling_only = true;
        worker_options.disable_registry = true;
        worker_options.poll_interval = Some(Duration::from_millis(5));
        worker_options
    }
}

#[cfg(feature = "opentelemetry")]
mod trace {
    use std::sync::OnceLock;

    use opentelemetry::context::FutureExt;
    use opentelemetry::trace::{Span, TraceContextExt, Tracer, TracerProvider};
    use opentelemetry::Context;
    use opentelemetry_sdk::trace::{InMemorySpanExporter, SdkTracerProvider};
    use serde_json::{json, Value};
    use tracing_subscriber::layer::SubscriberExt;

    use super::ScratchDatabase;
    use super::{check, driver, options, queue, run_once, sql, text, worker, Checked};

    struct Telemetry {
        provider: SdkTracerProvider,
        exporter: InMemorySpanExporter,
    }

    /// One process-wide subscriber that exports the worker's spans to memory.
    fn telemetry() -> &'static Telemetry {
        static TELEMETRY: OnceLock<Telemetry> = OnceLock::new();
        TELEMETRY.get_or_init(|| {
            let exporter = InMemorySpanExporter::default();
            let provider =
                SdkTracerProvider::builder().with_simple_exporter(exporter.clone()).build();
            let layer = tracing_opentelemetry::layer().with_tracer(provider.tracer("workhorse"));
            tracing::subscriber::set_global_default(tracing_subscriber::registry().with(layer))
                .expect("the conformance runner installs the only global subscriber");
            Telemetry { provider, exporter }
        })
    }

    pub(super) async fn propagation(database: &ScratchDatabase, fixture: &Value) -> Checked {
        let telemetry = telemetry();
        let queue = queue(database, fixture).await?;
        let task_type = text(fixture, "taskType");
        let caller = telemetry.provider.tracer("runtime-fixture").start("caller");
        let caller_context = caller.span_context().clone();
        let context = Context::current_with_span(caller);
        let task = queue
            .enqueue(task_type, &json!({}), Default::default())
            .with_context(context.clone())
            .await
            .map_err(driver)?
            .task_id;
        context.span().end();
        let stored: Option<Value> = database
            .connect()
            .await
            .query_one("SELECT trace_context FROM workhorse.task WHERE id = $1", &[&task])
            .await
            .map_err(sql)?
            .get(0);
        let parent = stored
            .as_ref()
            .and_then(|stored| stored["traceparent"].as_str())
            .ok_or_else(|| format!("the task stored no traceparent: {stored:?}"))?
            .to_owned();
        let parts: Vec<&str> = parent.split('-').collect();
        check(parts.len() == 4, || format!("stored traceparent is invalid: {parent:?}"))?;

        let worker = worker(database, 4, options(fixture))?;
        worker.handle(task_type, |_: Value, _| async { Ok(Value::Null) });
        run_once(&worker, true).await?;
        let spans = telemetry.exporter.get_finished_spans().map_err(|error| error.to_string())?;
        let span = spans
            .iter()
            .find(|span| {
                span.name == "workhorse.handler"
                    && span.span_context.trace_id() == caller_context.trace_id()
            })
            .ok_or("the worker exported no workhorse.handler span in the caller's trace")?;
        check(span.parent_span_id.to_string() == parts[2], || {
            format!(
                "handler parent {} does not match stored span {}",
                span.parent_span_id, parts[2]
            )
        })
    }
}

async fn batch(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let mut tasks = Vec::new();
    for task in fixture["tasks"].as_array().ok_or("the fixture declares no tasks")? {
        let key = text(task, "key").to_owned();
        let mut retry = serde_json::Map::new();
        retry.insert("type".into(), json!("fixed"));
        retry.insert("delayMs".into(), json!(0));
        let mut options = EnqueueOptions::default();
        options.priority =
            i32::try_from(number(task, "priority")).map_err(|error| error.to_string())?;
        options.max_attempts =
            i32::try_from(number(task, "maxAttempts")).map_err(|error| error.to_string())?;
        options.retry_policy = json!({ "type": "fixed", "delayMs": 0 }).as_object().cloned();
        let payload = json!({"key": key, "outcome": task["outcome"]});
        let id = queue.enqueue(task_type, &payload, options).await.map_err(driver)?.task_id;
        tasks.push((key, id));
    }
    let concurrency = usize::try_from(number(fixture, "concurrency")).unwrap_or(1);
    let max_size = usize::try_from(number(fixture, "batchMaxSize")).unwrap_or(1);
    // SM-1800: the worker keeps the default lease. In the second run the retry task waits alone
    // for the whole linger. If the host stalls a heartbeat round, a short lease can expire.
    // PostgreSQL then refuses the completion and leaves the task active.
    let worker = worker(database, 6, {
        let mut worker_options = options(fixture);
        worker_options.concurrency = concurrency;
        worker_options
    })?;
    let order = Arc::new(Mutex::new(Vec::<String>::new()));
    let stopper = Arc::new(Mutex::new(None::<oneshot::Sender<()>>));
    let (recorded, stop) = (Arc::clone(&order), Arc::clone(&stopper));
    worker.handle_batch(
        task_type,
        BatchOptions::new(max_size, Duration::from_secs(1)),
        move |items: Vec<BatchItem<Value>>| {
            let results = items
                .iter()
                .map(|item| {
                    let key = item.payload["key"].as_str().unwrap_or_default().to_owned();
                    let succeeds =
                        item.payload["outcome"] == "succeed" || item.context.task().attempt > 1;
                    recorded.lock().unwrap().push(key.clone());
                    if succeeds {
                        BatchResult::Succeeded(json!({"key": key}))
                    } else {
                        BatchResult::Failed(HandlerError::named("BatchFixture", key))
                    }
                })
                .collect::<Vec<_>>();
            if let Some(stop) = stop.lock().unwrap().take() {
                let _ = stop.send(());
            }
            async move { results }
        },
    );
    for expectation in ["expectedAfterFirstRun", "expectedAfterSecondRun"] {
        let (sender, running) = run(&worker);
        *stopper.lock().unwrap() = Some(sender);
        running.await.map_err(|error| error.to_string())?.map_err(driver)?;
        for (key, id) in &tasks {
            assert_state(&client, *id, &fixture[expectation][key.as_str()])
                .await
                .map_err(|error| format!("{expectation} {key}: {error}"))?;
        }
    }
    let order = order.lock().unwrap().clone();
    let expected = strings(&fixture["expectedHandlerOrder"]);
    check(order.len() > expected.len() && order[..expected.len()] == expected[..], || {
        format!("batch handler order {order:?}, want {expected:?} first")
    })
}

async fn cooperative_cancellation(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let task = queue.enqueue(task_type, &json!({}), Default::default()).await.map_err(driver)?;
    let worker = worker(database, 4, lease_options(fixture))?;
    let (started, mut handler_started) = mpsc::unbounded_channel();
    let reason = Arc::new(Mutex::new(None));
    let observed = Arc::clone(&reason);
    worker.handle(task_type, move |_: Value, context: HandlerContext| {
        let (started, observed) = (started.clone(), Arc::clone(&observed));
        async move {
            let _ = started.send(());
            context.cancellation().cancelled().await;
            *observed.lock().unwrap() = context.cancellation().reason();
            Err::<Value, _>(HandlerError::new("cancelled"))
        }
    });
    let running = {
        let worker = worker.clone();
        tokio::spawn(async move { worker.run_once().await })
    };
    handler_started.recv().await.ok_or("the handler never started")?;
    let cancel = queue
        .cancel(task.task_id, Some("rust-runtime-fixture"), Some(text(fixture, "cancelReason")))
        .await
        .map_err(driver)?;
    check(cancel.status == CancelStatus::CancelRequested, || {
        format!("cancel returned {:?}, want CancelRequested", cancel.status)
    })?;
    let processed = running.await.map_err(|error| error.to_string())?.map_err(driver)?;
    check(processed, || "run_once() processed nothing".into())?;
    let reason = *reason.lock().unwrap();
    check(reason == Some(abort_reason(text(fixture, "expectedAbortReason"))?), || {
        format!("the handler observed {reason:?}")
    })?;
    assert_state(&client, task.task_id, &fixture["expectedState"]).await?;
    assert_outcomes(&client, task.task_id, &[text(fixture, "expectedAttemptOutcome")]).await
}

fn abort_reason(name: &str) -> Checked<CancelReason> {
    Ok(match name {
        "CancellationRequestedError" => CancelReason::Requested,
        "DeadlineExceededError" => CancelReason::DeadlineExceeded,
        "ExecutionTimeoutError" => CancelReason::ExecutionTimeout,
        "LeaseLostError" => CancelReason::LeaseLost,
        other => return Err(format!("no Rust cancel reason corresponds to {other}")),
    })
}

/// Does what a maintenance tick does with `timeout_owned_v1` for an overdue attempt, after it waits
/// until PostgreSQL's clock reaches the attempt timeout.
const TIME_OUT_WHEN_DUE: &str = "WITH due AS (
       SELECT task_id, worker_id, fence_token,
              pg_sleep(GREATEST(0, EXTRACT(EPOCH FROM attempt_timeout_at - clock_timestamp())) + 0.01)
         FROM workhorse.task_runtime
        WHERE task_id = $1 AND state = 'active'
     )
     SELECT workhorse.timeout_owned_v1(task_id, worker_id, fence_token) FROM due";

/// Puts a wrapper in front of `expire_owned_telemetry_v1`. The wrapper writes each answer to
/// `workhorse.test_expiry_answers`, so the test can read what the worker got.
const RECORD_EXPIRY_ANSWERS: &str =
    "ALTER FUNCTION workhorse.expire_owned_telemetry_v1(uuid, text, bigint)
       RENAME TO expire_owned_telemetry_v1_recorded;
     CREATE TABLE workhorse.test_expiry_answers (answered bigserial PRIMARY KEY, fence_token bigint, status text);
     DO $$
     BEGIN
       EXECUTE format(
         'CREATE FUNCTION workhorse.expire_owned_telemetry_v1(p_task_id uuid, p_worker_id text, '
           || 'p_fence_token bigint) RETURNS %s LANGUAGE sql AS %L',
         pg_get_function_result(
           'workhorse.expire_owned_telemetry_v1_recorded(uuid, text, bigint)'::regprocedure),
         'WITH answer AS (SELECT * FROM workhorse.expire_owned_telemetry_v1_recorded('
           || 'p_task_id, p_worker_id, p_fence_token)), '
           || 'recorded AS (INSERT INTO workhorse.test_expiry_answers (fence_token, status) '
           || 'SELECT p_fence_token, answer.status FROM answer) SELECT * FROM answer');
     END
     $$";

const FIRST_EXPIRY_ANSWER: &str =
    "SELECT status FROM workhorse.test_expiry_answers ORDER BY answered LIMIT 1";

/// Reads the first answer of each attempt, in attempt order. Each claim takes a new fence token, so
/// the token names the attempt.
const FIRST_EXPIRY_ANSWER_OF_EACH_ATTEMPT: &str = "SELECT DISTINCT ON (fence_token) status
       FROM workhorse.test_expiry_answers ORDER BY fence_token, answered";

/// Holds the database's expiry `localClockLeadMs` away from the one the worker was told, so the
/// local timer and PostgreSQL disagree about when the attempt ends.
async fn expiration(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let duration = number(fixture, "durationMs");
    let deadline = text(fixture, "mode") == "deadline";
    let mut retry = serde_json::Map::new();
    retry.insert("type".into(), json!("fixed"));
    retry.insert("delayMs".into(), json!(0));
    let mut options = EnqueueOptions::default();
    options.max_attempts = i32::try_from(number(fixture, "maxAttempts")).unwrap_or(1);
    options.retry_policy = json!({ "type": "fixed", "delayMs": 0 }).as_object().cloned();
    if deadline {
        // The deadline is anchored to the claim, so the enqueue carries only a distant bound.
        client
            .batch_execute(&format!(
                "CREATE FUNCTION workhorse.test_anchor_deadline_at_claim() RETURNS trigger
                 LANGUAGE plpgsql AS $$
                 BEGIN
                   -- A fixture with a following task claims that task too. It has no deadline.
                   IF OLD.state = 'ready' AND NEW.state = 'active' AND OLD.deadline_at IS NOT NULL THEN
                     NEW.deadline_at := clock_timestamp() + ({duration} * interval '1 millisecond');
                     UPDATE workhorse.task SET deadline_at = NEW.deadline_at WHERE id = NEW.task_id;
                   END IF;
                   RETURN NEW;
                 END
                 $$;
                 CREATE TRIGGER test_anchor_deadline_at_claim BEFORE UPDATE ON workhorse.task_runtime
                   FOR EACH ROW EXECUTE FUNCTION workhorse.test_anchor_deadline_at_claim()"
            ))
            .await
            .map_err(sql)?;
        options.deadline = Some(chrono::Utc::now() + chrono::Duration::hours(1));
    } else {
        // A late local timer starts from a longer timeout, and the handler moves the database copy
        // back by the lead. Thus the database timeout still falls `durationMs` after the claim.
        options.execution_timeout_ms =
            Some(duration + number(fixture, "localClockLeadMs").min(0).abs());
    }
    let task = queue.enqueue(task_type, &json!({}), options).await.map_err(driver)?.task_id;
    let column = if deadline { "deadline_at" } else { "attempt_timeout_at" };
    let lead = number(fixture, "localClockLeadMs") as f64;
    let times_out_first = fixture["databaseTimesOutFirst"] == json!(true);
    if times_out_first || lead > 0.0 {
        client.batch_execute(RECORD_EXPIRY_ANSWERS).await.map_err(sql)?;
    }
    let reasons = Arc::new(Mutex::new(Vec::new()));
    let observed = Arc::clone(&reasons);
    // Whether PostgreSQL's clock had reached the expiry it held when each handler observed its
    // cancellation. Both times come from the database clock.
    let after_expiry = Arc::new(Mutex::new(Vec::new()));
    let compared = Arc::clone(&after_expiry);
    // The cancellation token of each attempt.
    let tokens = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&tokens);
    let url = database.url().to_owned();
    // A maintenance tick could settle the expiry first and turn the next heartbeat into `stale`, so
    // only the worker's own request settles it here.
    let options = {
        let mut worker_options = lease_options(fixture);
        worker_options.maintenance_interval = Duration::from_secs(3600);
        worker_options
    };
    let worker = worker(database, 4, options)?;
    worker.handle(task_type, move |_: Value, context: HandlerContext| {
        let (url, observed, compared) = (url.clone(), Arc::clone(&observed), Arc::clone(&compared));
        recorded.lock().unwrap().push(context.cancellation().clone());
        async move {
            let (client, connection) = tokio_postgres::connect(&url, NoTls).await?;
            tokio::spawn(connection);
            let statement = format!(
                "UPDATE workhorse.task_runtime SET {column} = {column} + ($2 * interval '1 millisecond')
                  WHERE task_id = $1 RETURNING {column}"
            );
            let expiry: chrono::DateTime<chrono::Utc> =
                client.query_one(&statement, &[&context.task().id, &lead]).await?.get(0);
            if times_out_first {
                let timed_out: bool =
                    client.query_one(TIME_OUT_WHEN_DUE, &[&context.task().id]).await?.get(0);
                if !timed_out {
                    return Err(HandlerError::new("PostgreSQL did not time out the attempt first"));
                }
            }
            context.cancellation().cancelled().await;
            let after: bool =
                client.query_one("SELECT clock_timestamp() >= $1", &[&expiry]).await?.get(0);
            compared.lock().unwrap().push(after);
            observed.lock().unwrap().push(context.cancellation().reason());
            Ok(Value::Null)
        }
    });
    let failed_request = fixture.get("injection").is_some();
    if failed_request {
        worker.handle(text(fixture, "followingTaskType"), |_: Value, _: HandlerContext| async {
            Ok(Value::Null)
        });
    }
    let attempts = async {
        for (run, expected) in
            fixture["expectedAfterRuns"].as_array().into_iter().flatten().enumerate()
        {
            run_once(&worker, true).await?;
            assert_state(&client, task, expected)
                .await
                .map_err(|error| format!("run {run}: {error}"))?;
        }
        Checked::Ok(())
    };
    if failed_request {
        // The first expiry request fails. The worker asks again, and the runner holds that request
        // until it has seen that the handler still runs. The run then ends without an error.
        let injection = &fixture["injection"];
        let want = number(fixture, "expectedMinimumExpiryRequests");
        with_injected_body(&client, injection, async {
            let (attempts, held) = tokio::join!(attempts, async {
                let message = "the worker did not ask again after the failed expiry request";
                let asked = eventually(message, || async {
                    let requests: i64 = client
                        .query_one(text(injection, "callsQuery"), &[])
                        .await
                        .map_err(sql)?
                        .get(0);
                    Ok(requests >= want)
                })
                .await;
                let running = asked.and_then(|()| {
                    let tokens = tokens.lock().unwrap();
                    check(tokens.len() == 1 && !tokens[0].is_cancelled(), || {
                        "a cancellation before PostgreSQL confirms the expiry".into()
                    })
                });
                let released = client.batch_execute(text(injection, "release")).await.map_err(sql);
                running.and(released)
            });
            held?;
            attempts
        })
        .await?;
        // The same worker claims the next task and completes it.
        let following = queue
            .enqueue(text(fixture, "followingTaskType"), &json!({}), Default::default())
            .await
            .map_err(driver)?
            .task_id;
        run_once(&worker, true).await?;
        assert_state(&client, following, &fixture["expectedFollowingState"]).await?;
    } else {
        attempts.await?;
    }
    let reasons = reasons.lock().unwrap().clone();
    let expected = strings(&fixture["expectedAbortReasons"])
        .into_iter()
        .map(|name| abort_reason(name).map(Some))
        .collect::<Checked<Vec<_>>>()?;
    check(reasons == expected, || format!("handler abort reasons {reasons:?}, want {expected:?}"))?;
    let after_expiry = after_expiry.lock().unwrap().clone();
    let cancelled_after = fixture["expectedCancelledAfterDatabaseExpiry"] == json!(true);
    check(after_expiry == vec![cancelled_after; reasons.len()], || {
        format!("cancellation after the database expiry {after_expiry:?}")
    })?;
    // An attempt that PostgreSQL timed out first leaves the late local timer no active attempt.
    if times_out_first {
        let first: Option<String> =
            client.query_opt(FIRST_EXPIRY_ANSWER, &[]).await.map_err(sql)?.map(|row| row.get(0));
        check(first.as_deref() == Some("stale"), || {
            format!("the first expiry answer {first:?}, want stale")
        })?;
    }
    // A local timer that leads the database asks before the expiry, so PostgreSQL first answers
    // `not_due`. Without that answer, the fixture does not prove that the worker asks again.
    if lead > 0.0 {
        let first_answers: Vec<String> = client
            .query(FIRST_EXPIRY_ANSWER_OF_EACH_ATTEMPT, &[])
            .await
            .map_err(sql)?
            .iter()
            .map(|row| row.get(0))
            .collect();
        check(first_answers == vec!["not_due"; reasons.len()], || {
            format!("the first expiry answer of each attempt {first_answers:?}, want not_due")
        })?;
    }
    assert_outcomes(&client, task, &strings(&fixture["expectedAttemptOutcomes"])).await
}

/// Holds each empty claim in PostgreSQL until the runner has counted it, then measures the
/// worker's backoff after the last empty claim.
///
/// The wrapper stamps each claim with PostgreSQL's clock, and the delay runs from the end of the
/// last empty claim to the start of the next claim. That span is the worker's own cadence. It
/// leaves out the enqueue, the claim that finds the task, and the dispatch to the handler, so a
/// slow runner or a slow database cannot charge that latency to the backoff.
/// Wraps `claim_many_v2` so each call records its start, its end, and whether it found a task in
/// `workhorse.runtime_poll_claims`. If `hold` is true, each empty claim waits at its end until the
/// test advances `workhorse.runtime_poll_released`. `runtime_poll_control` turns the hold off.
pub(crate) async fn record_claims(client: &Client, hold: bool) -> Checked {
    let row = client
        .query_one(
            "SELECT pg_get_function_arguments(oid), pg_get_function_result(oid), pronargs
               FROM pg_proc WHERE oid = 'workhorse.claim_many_v2'::regproc",
            &[],
        )
        .await
        .map_err(sql)?;
    let (arguments, result, count): (String, String, i16) = (row.get(0), row.get(1), row.get(2));
    let forwarded = (1..=count).map(|index| format!("${index}")).collect::<Vec<_>>().join(", ");
    client
        .batch_execute(&format!(
            "CREATE TABLE workhorse.runtime_poll_control (hold_claims boolean NOT NULL);
             INSERT INTO workhorse.runtime_poll_control VALUES ({hold});
             CREATE TABLE workhorse.runtime_poll_claims (
               started timestamptz NOT NULL,
               finished timestamptz NOT NULL,
               found boolean NOT NULL
             );
             CREATE SEQUENCE workhorse.runtime_poll_reached;
             CREATE SEQUENCE workhorse.runtime_poll_released;
             ALTER FUNCTION workhorse.claim_many_v2 RENAME TO claim_many_v2_inner;
             CREATE FUNCTION workhorse.claim_many_v2({arguments}) RETURNS {result}
               LANGUAGE plpgsql AS $$
             #variable_conflict use_column
             DECLARE
               v_started timestamptz := clock_timestamp();
               v_found boolean;
               v_reached bigint;
             BEGIN
               RETURN QUERY SELECT * FROM workhorse.claim_many_v2_inner({forwarded});
               v_found := FOUND;
               IF NOT v_found AND (SELECT hold_claims FROM workhorse.runtime_poll_control) THEN
                 v_reached := nextval('workhorse.runtime_poll_reached');
                 WHILE (SELECT CASE WHEN is_called THEN last_value ELSE 0 END
                          FROM workhorse.runtime_poll_released) < v_reached LOOP
                   PERFORM pg_sleep(0.005);
                 END LOOP;
               END IF;
               INSERT INTO workhorse.runtime_poll_claims
                 VALUES (v_started, clock_timestamp(), v_found);
             END
             $$;"
        ))
        .await
        .map_err(sql)
}

async fn poll_cadence(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    record_claims(&client, true).await?;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let worker = worker(database, 8, {
        let mut worker_options = options(fixture);
        worker_options.poll_interval = Some(millis(fixture, "pollMs"));
        worker_options
    })?;
    let (started, mut handler_started) = mpsc::unbounded_channel();
    worker.handle(task_type, move |_: Value, _| {
        let _ = started.send(());
        async { Ok(Value::Null) }
    });
    let (stop, running) = run(&worker);
    let polls = number(fixture, "emptyPollsBeforeEnqueue");
    for poll in 1..=polls {
        eventually(&format!("empty poll {poll} never reached PostgreSQL"), || async {
            let row = client
                .query_one(
                    "SELECT CASE WHEN is_called THEN last_value ELSE 0 END
                       FROM workhorse.runtime_poll_reached",
                    &[],
                )
                .await
                .map_err(sql)?;
            Ok(row.get::<_, i64>(0) >= poll)
        })
        .await?;
        if poll == polls {
            tokio::time::sleep(millis(fixture, "enqueueStallMs")).await;
            queue.enqueue(task_type, &json!({}), Default::default()).await.map_err(driver)?;
            client
                .execute("UPDATE workhorse.runtime_poll_control SET hold_claims = false", &[])
                .await
                .map_err(sql)?;
        }
        client
            .execute("SELECT nextval('workhorse.runtime_poll_released')", &[])
            .await
            .map_err(sql)?;
    }
    tokio::time::timeout(WAIT, handler_started.recv())
        .await
        .map_err(|_| "the worker never claimed the enqueued task".to_owned())?
        .ok_or("the handler never started")?;
    let _ = stop.send(());
    running.await.map_err(|error| error.to_string())?.map_err(driver)?;
    // The claim that found the task, the number of empty claims before it, and the time from the
    // end of the last of those to its start.
    let row = client
        .query_one(
            "WITH claims AS (
               SELECT started, found, lag(finished) OVER (ORDER BY started) AS previous_finished,
                      count(*) FILTER (WHERE NOT found) OVER (ORDER BY started) AS empty_before
                 FROM workhorse.runtime_poll_claims
             )
             SELECT empty_before,
                    (extract(epoch FROM started - previous_finished) * 1000000)::bigint
               FROM claims WHERE found ORDER BY started LIMIT 1",
            &[],
        )
        .await
        .map_err(sql)?;
    let (empty, micros): (i64, Option<i64>) = (row.get(0), row.get(1));
    check(empty == polls, || {
        format!("the worker claimed the task after {empty} empty polls, want {polls}")
    })?;
    let micros = micros.ok_or("the task was claimed without an empty poll before it")?;
    let delay = Duration::from_micros(u64::try_from(micros).map_err(|error| error.to_string())?);
    let (minimum, maximum) =
        (millis(fixture, "expectedMinimumDelayMs"), millis(fixture, "expectedMaximumDelayMs"));
    check(delay >= minimum && delay <= maximum, || {
        format!(
            "the claim after {polls} empty polls waited {delay:?}, want {minimum:?} to {maximum:?}"
        )
    })
}

async fn graceful_drain(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let mut tasks = Vec::new();
    for _ in 0..number(fixture, "taskCount") {
        tasks.push(
            queue.enqueue(task_type, &json!({}), Default::default()).await.map_err(driver)?.task_id,
        );
    }
    let concurrency = usize::try_from(number(fixture, "concurrency")).unwrap_or(1);
    // The default lease, as in `batch`: a held handler must not lose its lease to a host stall.
    let worker = worker(database, 6, {
        let mut worker_options = options(fixture);
        worker_options.concurrency = concurrency;
        worker_options
    })?;
    let active = Arc::new(AtomicUsize::new(0));
    let (release, released) = watch::channel(false);
    let counted = Arc::clone(&active);
    worker.handle(task_type, move |_: Value, _| {
        let (counted, mut released) = (Arc::clone(&counted), released.clone());
        counted.fetch_add(1, Ordering::SeqCst);
        async move {
            let _ = released.wait_for(|released| *released).await;
            Ok(Value::Null)
        }
    });
    let (stop, running) = run(&worker);
    let want_active = usize::try_from(number(fixture, "expectedActiveAtStop")).unwrap_or(0);
    eventually("the worker never filled its slots", || async {
        Ok(active.load(Ordering::SeqCst) >= want_active)
    })
    .await?;
    let _ = stop.send(());
    tokio::time::sleep(millis(fixture, "settleCheckMs")).await;
    check(!running.is_finished(), || "the drain returned before its handlers finished".into())?;
    let at_stop = active.load(Ordering::SeqCst);
    check(at_stop == want_active, || {
        format!("{at_stop} handlers ran at stop, want {want_active}")
    })?;
    let _ = release.send(true);
    running.await.map_err(|error| error.to_string())?.map_err(driver)?;
    let mut counts = std::collections::BTreeMap::<String, i64>::new();
    for task in tasks {
        *counts.entry(task_state(&client, task).await?.0).or_default() += 1;
    }
    let succeeded = counts.get("succeeded").copied().unwrap_or(0);
    let ready = counts.get("ready").copied().unwrap_or(0);
    let (want_succeeded, want_ready) =
        (number(fixture, "expectedSucceeded"), number(fixture, "expectedReady"));
    check(succeeded == want_succeeded && ready == want_ready, || {
        format!(
            "after the drain {counts:?}, want {want_succeeded} succeeded and {want_ready} ready"
        )
    })
}

/// Holds each handler until the runner finishes it, in the order the handlers started.
#[derive(Default)]
struct HandlerGate(Mutex<(bool, std::collections::VecDeque<oneshot::Sender<()>>)>);

impl HandlerGate {
    fn lock(
        &self,
    ) -> std::sync::MutexGuard<'_, (bool, std::collections::VecDeque<oneshot::Sender<()>>)> {
        self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Returns what the handler waits on, or `None` once the gate is open.
    fn enter(&self) -> Option<oneshot::Receiver<()>> {
        let mut state = self.lock();
        if state.0 {
            return None;
        }
        let (finish, finished) = oneshot::channel();
        state.1.push_back(finish);
        Some(finished)
    }

    fn waiting(&self) -> usize {
        self.lock().1.len()
    }

    fn finish_next(&self) {
        if let Some(finish) = self.lock().1.pop_front() {
            let _ = finish.send(());
        }
    }

    /// Finishes every waiting handler and lets later ones run straight through.
    fn open(&self) {
        let mut state = self.lock();
        state.0 = true;
        for finish in state.1.drain(..) {
            let _ = finish.send(());
        }
    }
}

/// The claims the `slot-refill` wrapper records the limit of.
const RECORDED_CLAIMS: usize = 8;

async fn sequence_value(client: &Client, sequence: &str) -> Checked<i64> {
    let row = client
        .query_one(
            &format!(
                "SELECT CASE WHEN is_called THEN last_value ELSE 0 END FROM workhorse.{sequence}"
            ),
            &[],
        )
        .await
        .map_err(sql)?;
    Ok(row.get(0))
}

/// Puts the hot and the cold queue of a queue-fairness fixture on the fast tier, enqueues the hot
/// backlog, and returns the queue client with the names of both queues.
async fn queue_fairness_queues(
    database: &ScratchDatabase,
    fixture: &Value,
) -> Checked<(Queue<Client>, String, String)> {
    let (hot, cold) =
        (format!("{}-hot", queue_name(fixture)), format!("{}-cold", queue_name(fixture)));
    let admin = Admin::connect(database.url()).await.map_err(driver)?;
    for name in [&hot, &cold] {
        let audit = AdminAudit {
            actor: "runtime-fixture".into(),
            reason: text(fixture, "id").into(),
            request_id: format!("{}-{name}", text(fixture, "id")),
        };
        admin.set_queue_tier(name, QueueTier::Fast, &audit).await.map_err(driver)?;
    }
    let queue = queue(database, fixture).await?;
    let mut on = EnqueueOptions::default();
    on.queue = Some(hot.clone());
    for sequence in 0..number(fixture, "hotTaskCount") {
        queue
            .enqueue(text(fixture, "taskType"), &json!({"sequence": sequence}), on.clone())
            .await
            .map_err(driver)?;
    }
    Ok((queue, hot, cold))
}

/// A fused refill asks only its own queue. The task of the cold queue must still run before the
/// backlog of the hot queue ends (ADR 0076, rule 17).
async fn queue_fairness(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let (queue, hot, cold) = queue_fairness_queues(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let mut worker_options = options(fixture);
    worker_options.queues = vec![hot.clone(), cold.clone()];
    worker_options.concurrency = usize::try_from(number(fixture, "concurrency")).unwrap_or(1);
    let worker = worker(database, 16, worker_options)?;
    let started = Arc::new(Mutex::new(Vec::<String>::new()));
    let (recorded, hot_handler) = (Arc::clone(&started), millis(fixture, "hotHandlerMs"));
    let hot_queue = hot.clone();
    worker.handle(task_type, move |_: Value, context: HandlerContext| {
        let task_queue = context.task().queue.clone();
        recorded.lock().unwrap().push(task_queue.clone());
        let hot = task_queue == hot_queue;
        async move {
            if hot {
                tokio::time::sleep(hot_handler).await;
            }
            Ok(Value::Null)
        }
    });
    let (stop, running) = run(&worker);
    let outcome = async {
        // The cold task arrives while fused refills already hold the slots, so the result does
        // not depend on which queue the first plain claim asks.
        let hot_starts = usize::try_from(number(fixture, "coldEnqueueAfterHotStarts"))
            .map_err(|error| error.to_string())?;
        eventually_within(Duration::from_secs(7), "the worker never started its hot tasks", || {
            let count = started.lock().unwrap().len();
            async move { Ok(count >= hot_starts) }
        })
        .await?;
        let mut on = EnqueueOptions::default();
        on.queue = Some(cold.clone());
        queue.enqueue(task_type, &json!({"cold": true}), on).await.map_err(driver)?;
        eventually_within(Duration::from_secs(7), "the worker never ran the cold task", || async {
            Ok(started.lock().unwrap().contains(&cold))
        })
        .await?;
        let position = started.lock().unwrap().iter().position(|name| *name == cold).unwrap_or(0);
        let most = usize::try_from(number(fixture, "expectedMaximumHotTasksBeforeCold"))
            .map_err(|error| error.to_string())?;
        check(position <= most, || {
            format!("{position} hot tasks started before the cold task, want at most {most}")
        })
    }
    .await;
    let _ = stop.send(());
    running.await.map_err(|error| error.to_string())?.map_err(driver)?;
    outcome
}

/// A worker with a refill batch above 1 runs a hot backlog beside an empty cold queue. The
/// injection records and delays each plain claim. A completion during that delay must still refill
/// its own slot, or each plain claim after a fairness skip leaves free slots for the next one, and
/// the worker stays in plain claims (ADR 0076, SM-1833 amendment).
async fn queue_fairness_cost(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let (_queue, hot, cold) = queue_fairness_queues(database, fixture).await?;
    let mut worker_options = options(fixture);
    worker_options.queues = vec![hot, cold];
    worker_options.concurrency = usize::try_from(number(fixture, "concurrency")).unwrap_or(1);
    worker_options.poll_interval = Some(millis(fixture, "pollMs"));
    let worker = worker(database, 16, worker_options)?;
    let hot_starts = Arc::new(AtomicUsize::new(0));
    let (started, hot_handler) = (Arc::clone(&hot_starts), millis(fixture, "hotHandlerMs"));
    worker.handle(text(fixture, "taskType"), move |_: Value, _: HandlerContext| {
        started.fetch_add(1, Ordering::SeqCst);
        async move {
            tokio::time::sleep(hot_handler).await;
            Ok(Value::Null)
        }
    });
    let client = database.connect().await;
    let counts = || async {
        let row = client.query_one(text(fixture, "countsQuery"), &[]).await.map_err(sql)?;
        Ok::<_, String>((row.get::<_, i32>(0), row.get::<_, i32>(1)))
    };
    let measured = with_injected_body(&client, &fixture["injection"], async {
        let (stop, running) = run(&worker);
        let window = async {
            // A slow start must not count: the window starts once every slot ran a hot task.
            let slots = usize::try_from(number(fixture, "concurrency")).unwrap_or(1);
            eventually_within(
                Duration::from_secs(7),
                "the worker never started its hot tasks",
                || {
                    let started = hot_starts.load(Ordering::SeqCst);
                    async move { Ok(started >= slots) }
                },
            )
            .await?;
            let before = counts().await?;
            let starts_before = hot_starts.load(Ordering::SeqCst);
            tokio::time::sleep(millis(fixture, "measureMs")).await;
            // A completion after the stop claims nothing, so the counts come before it.
            let after = counts().await?;
            let started = hot_starts.load(Ordering::SeqCst);
            check(started > starts_before, || "no hot task started during the measurement".into())?;
            let total = usize::try_from(number(fixture, "hotTaskCount")).unwrap_or(0);
            // The hot backlog must outlast the run, or the plain claims at its end would count too.
            check(started < total, || format!("all {total} hot tasks started before the counts"))?;
            Ok((after.0, after.0 - before.0, after.1 - before.1))
        }
        .await;
        let _ = stop.send(());
        running.await.map_err(|error| error.to_string())?.map_err(driver)?;
        window
    })
    .await?;
    let (total, plain_claims, zero_limit_completions) = measured;
    // The injection recorded the first claim at least.
    check(total > 0, || "the injection recorded no plain claim".into())?;
    let most_plain = number(fixture, "expectedMaximumPlainClaims");
    check(i64::from(plain_claims) <= most_plain, || {
        format!("{plain_claims} plain claims, want at most {most_plain}")
    })?;
    let most_zero = number(fixture, "expectedMaximumZeroLimitCompletions");
    check(i64::from(zero_limit_completions) <= most_zero, || {
        format!("{zero_limit_completions} limit-0 completions, want at most {most_zero}")
    })
}

/// Wraps `claim_many_v2` so every claim records its limit and in-flight count in sequences, which
/// the runner reads while a claim is still open, and can be held before it claims anything.
async fn slot_refill(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let row = client
        .query_one(
            "SELECT pg_get_function_arguments(oid), pg_get_function_result(oid), pronargs
               FROM pg_proc WHERE oid = 'workhorse.claim_many_v2'::regproc",
            &[],
        )
        .await
        .map_err(sql)?;
    let (arguments, result, count): (String, String, i16) = (row.get(0), row.get(1), row.get(2));
    let forwarded = (1..=count).map(|index| format!("${index}")).collect::<Vec<_>>().join(", ");
    let limit_sequences = (1..=RECORDED_CLAIMS)
        .map(|claim| format!("CREATE SEQUENCE workhorse.runtime_slot_limit_{claim};"))
        .collect::<String>();
    client
        .batch_execute(&format!(
            "CREATE TABLE workhorse.runtime_slot_control (hold_claims boolean NOT NULL);
             INSERT INTO workhorse.runtime_slot_control VALUES (false);
             CREATE SEQUENCE workhorse.runtime_slot_entered;
             CREATE SEQUENCE workhorse.runtime_slot_left;
             CREATE SEQUENCE workhorse.runtime_slot_most_in_flight;
             CREATE SEQUENCE workhorse.runtime_slot_with_tasks;
             {limit_sequences}
             ALTER FUNCTION workhorse.claim_many_v2 RENAME TO claim_many_v2_inner;
             CREATE FUNCTION workhorse.claim_many_v2({arguments}) RETURNS {result}
               LANGUAGE plpgsql AS $$
             #variable_conflict use_column
             DECLARE
               v_claim bigint;
               v_in_flight bigint;
               v_rows bigint;
             BEGIN
               PERFORM pg_advisory_lock(909);
               v_claim := nextval('workhorse.runtime_slot_entered');
               v_in_flight := v_claim - (SELECT CASE WHEN is_called THEN last_value ELSE 0 END
                                           FROM workhorse.runtime_slot_left);
               IF v_in_flight > (SELECT CASE WHEN is_called THEN last_value ELSE 0 END
                                   FROM workhorse.runtime_slot_most_in_flight) THEN
                 PERFORM setval('workhorse.runtime_slot_most_in_flight', v_in_flight);
               END IF;
               PERFORM pg_advisory_unlock(909);
               IF v_claim <= {RECORDED_CLAIMS} THEN
                 PERFORM setval(format('workhorse.runtime_slot_limit_%s', v_claim)::regclass, $3);
               END IF;
               WHILE (SELECT hold_claims FROM workhorse.runtime_slot_control) LOOP
                 PERFORM pg_sleep(0.005);
               END LOOP;
               RETURN QUERY SELECT * FROM workhorse.claim_many_v2_inner({forwarded});
               GET DIAGNOSTICS v_rows = ROW_COUNT;
               IF v_rows > 0 THEN
                 PERFORM nextval('workhorse.runtime_slot_with_tasks');
               END IF;
               PERFORM nextval('workhorse.runtime_slot_left');
             END
             $$;"
        ))
        .await
        .map_err(sql)?;
    let hold = |held: bool| {
        let client = &client;
        async move {
            client
                .execute("UPDATE workhorse.runtime_slot_control SET hold_claims = $1", &[&held])
                .await
                .map(drop)
                .map_err(sql)
        }
    };

    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let task_count = number(fixture, "taskCount");
    let mut tasks = Vec::new();
    for sequence in 0..task_count {
        let payload = json!({"sequence": sequence});
        tasks.push(
            queue.enqueue(task_type, &payload, Default::default()).await.map_err(driver)?.task_id,
        );
    }
    let concurrency = usize::try_from(number(fixture, "concurrency")).unwrap_or(1);
    let worker = worker(database, 16, {
        let mut worker_options = options(fixture);
        worker_options.concurrency = concurrency;
        worker_options
    })?;
    let gate = Arc::new(HandlerGate::default());
    let waiting = Arc::clone(&gate);
    worker.handle(task_type, move |_: Value, _| {
        let waiting = Arc::clone(&waiting);
        async move {
            if let Some(finished) = waiting.enter() {
                let _ = finished.await;
            }
            Ok(Value::Null)
        }
    });
    let claims_received = |want: i64| {
        let client = &client;
        async move {
            eventually(&format!("claim {want} never reached PostgreSQL"), || async {
                Ok(sequence_value(client, "runtime_slot_entered").await? >= want)
            })
            .await
        }
    };

    let (stop, running) = run(&worker);
    let outcome = async {
        eventually("the worker never filled its slots", || async {
            Ok(gate.waiting() == concurrency)
        })
        .await?;
        hold(true).await?;
        for finished in 1..=3 {
            gate.finish_next();
            if finished == 2 {
                // One more free slot is below the refill batch while the first refill is held.
                tokio::time::sleep(millis(fixture, "settleCheckMs")).await;
                let claims = sequence_value(&client, "runtime_slot_entered").await?;
                check(claims == 2, || {
                    format!("{claims} claims after one refill and one free slot, want 2")
                })?;
            } else {
                claims_received(if finished == 1 { 2 } else { 3 }).await?;
            }
        }
        let claims = sequence_value(&client, "runtime_slot_entered").await?;
        let recorded = usize::try_from(claims).unwrap_or(0).min(RECORDED_CLAIMS);
        let mut limits = Vec::new();
        for claim in 1..=recorded {
            limits.push(sequence_value(&client, &format!("runtime_slot_limit_{claim}")).await?);
        }
        let want_limits: Vec<i64> = fixture["expectedClaimLimits"]
            .as_array()
            .ok_or("fixture field expectedClaimLimits is not an array")?
            .iter()
            .filter_map(Value::as_i64)
            .collect();
        check(limits == want_limits, || {
            format!("the worker claimed with limits {limits:?}, want {want_limits:?}")
        })?;
        let overlapping = sequence_value(&client, "runtime_slot_most_in_flight").await?;
        let want_overlapping = number(fixture, "expectedOverlappingClaims");
        check(overlapping == want_overlapping, || {
            format!("{overlapping} claims were in flight at once, want {want_overlapping}")
        })?;

        hold(false).await?;
        gate.open();
        eventually("the worker never ran every task", || async {
            for task in &tasks {
                if task_state(&client, *task).await?.0 != "succeeded" {
                    return Ok(false);
                }
            }
            Ok(true)
        })
        .await?;
        let with_tasks = sequence_value(&client, "runtime_slot_with_tasks").await?;
        let per_task = with_tasks as f64 / task_count as f64;
        let maximum = fixture["expectedMaximumClaimsPerTask"]
            .as_f64()
            .ok_or("fixture field expectedMaximumClaimsPerTask is not a number")?;
        check(per_task <= maximum, || {
            format!("{with_tasks} claims leased {task_count} tasks ({per_task} per task), want at most {maximum}")
        })
    }
    .await;
    let _ = hold(false).await;
    gate.open();
    let _ = stop.send(());
    let stopped = running.await.map_err(|error| error.to_string())?.map_err(driver);
    outcome?;
    stopped
}

const CLAIM: &str = "SELECT * FROM workhorse.claim_v1($1::text, $2::text, $3::integer)";

async fn claims(client: &Client, queue: &str, worker: &str, lease: i32) -> Checked<usize> {
    Ok(client.query(CLAIM, &[&queue, &worker, &lease]).await.map_err(sql)?.len())
}

async fn waits_on_lock(client: &Client, pid: i32, lock: Option<&str>) -> Checked<bool> {
    let row = client
        .query_one(
            "SELECT EXISTS (
               SELECT 1 FROM pg_stat_activity
                WHERE pid = $1 AND wait_event_type = 'Lock' AND ($2::text IS NULL OR wait_event = $2)
             )",
            &[&pid, &lock],
        )
        .await
        .map_err(sql)?;
    Ok(row.get(0))
}

/// Commits a budgeted task on one queue while that queue's claim is past its first read, and holds
/// a second claim of the same budget open on another queue until the first admits or waits.
async fn budget_admission_race(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let name = queue_name(fixture);
    let (late_queue, holder_queue) = (format!("{name}-late"), format!("{name}-holder"));
    let lease = i32::try_from(number(fixture, "leaseMs")).map_err(|error| error.to_string())?;
    let queue = queue(database, fixture).await?;
    let max_active = i32::try_from(number(fixture, "maxActive")).ok();
    let mut budget = BudgetDefinition::new(name.clone());
    budget.max_active = max_active;
    budget.rate = None;
    queue.sync_budgets(&name, &[budget], false).await.map_err(driver)?;
    let rate = &fixture["queueRate"];
    let rate = RateLimit {
        limit: i32::try_from(number(rate, "limit")).unwrap_or(1),
        interval_ms: i32::try_from(number(rate, "intervalMs")).unwrap_or(1),
        burst: i32::try_from(number(rate, "burst")).unwrap_or(1),
    };
    let mut policy = RateLimitPolicyDefinition::new(late_queue.clone(), rate);
    policy.per_key = None;
    queue.sync_rate_limit_policies(&name, &[policy], false).await.map_err(driver)?;
    let task_type = text(fixture, "taskType");
    let on = |queue: &str, budget: Option<&str>| {
        let mut enqueue_options = EnqueueOptions::default();
        enqueue_options.queue = Some(queue.into());
        enqueue_options.budget = budget.map(Into::into);
        enqueue_options
    };
    // One unbudgeted start proves the late queue admits before the blocker parks its claim.
    queue
        .enqueue(task_type, &json!({"role": "bucket"}), on(&late_queue, None))
        .await
        .map_err(driver)?;
    let observer = database.connect().await;
    let bucket = claims(&observer, &late_queue, &format!("{name}-bucket"), lease).await?;
    check(bucket == 1, || "the late queue did not admit its unbudgeted start".into())?;
    queue
        .enqueue(task_type, &json!({"role": "holder"}), on(&holder_queue, Some(&name)))
        .await
        .map_err(driver)?;

    let blocker = database.connect().await;
    let late = database.connect().await;
    let holder = database.connect().await;
    let late_pid: i32 = late.query_one("SELECT pg_backend_pid()", &[]).await.map_err(sql)?.get(0);
    blocker.batch_execute("BEGIN").await.map_err(sql)?;
    blocker
        .execute(
            "SELECT pg_advisory_xact_lock(hashtextextended(
                      'workhorse:admission-shard:' || $1 || ':' || shard, 0))
               FROM generate_series(0, 7) AS shard",
            &[&late_queue],
        )
        .await
        .map_err(sql)?;
    let late_worker = format!("{name}-late");
    let late_claim = {
        let late_queue = late_queue.clone();
        tokio::spawn(async move { claims(&late, &late_queue, &late_worker, lease).await })
    };
    eventually("the late claim never reached the admission shards", || {
        waits_on_lock(&observer, late_pid, None)
    })
    .await?;
    queue
        .enqueue(task_type, &json!({"role": "late"}), on(&late_queue, Some(&name)))
        .await
        .map_err(driver)?;
    holder.batch_execute("BEGIN").await.map_err(sql)?;
    let holder_claims = claims(&holder, &holder_queue, &format!("{name}-holder"), lease).await?;
    blocker.batch_execute("COMMIT").await.map_err(sql)?;
    eventually("the late claim neither finished nor waited for the budget", || async {
        Ok(late_claim.is_finished() || waits_on_lock(&observer, late_pid, Some("advisory")).await?)
    })
    .await?;
    holder.batch_execute("COMMIT").await.map_err(sql)?;
    let late_claims = late_claim.await.map_err(|error| error.to_string())??;
    let active: i32 = observer
        .query_one(
            "SELECT count(*)::integer FROM workhorse.task_runtime
              WHERE state = 'active' AND budget_name = $1",
            &[&name],
        )
        .await
        .map_err(sql)?
        .get(0);
    let expected = (
        number(fixture, "expectedHolderClaims"),
        number(fixture, "expectedLateClaims"),
        number(fixture, "expectedActive"),
    );
    let received = (holder_claims as i64, late_claims as i64, i64::from(active));
    check(received == expected, || {
        format!("budget admission (holder, late, active) = {received:?}, want {expected:?}")
    })
}

/// Runs a release fixture while `claim_many_v2` ignores its task-type list, as the
/// `unfilteredClaim` injection of the fixture states (SM-2085). A worker claims only the types of
/// its handlers, so only a claim without that list reaches the release path.
async fn without_type_filter(
    database: &ScratchDatabase,
    fixture: &Value,
    observe: impl std::future::Future<Output = Checked>,
) -> Checked {
    let client = database.connect().await;
    with_injected_body(&client, &fixture["unfilteredClaim"], observe).await
}

async fn missing_handler(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let task =
        queue.enqueue(task_type, &json!({}), Default::default()).await.map_err(driver)?.task_id;
    let worker = worker(database, 4, {
        let mut worker_options = options(fixture);
        worker_options.lease_duration = millis(fixture, "leaseMs");
        worker_options.poll_interval = Some(millis(fixture, "pollMs"));
        worker_options
    })?;
    worker.handle(text(fixture, "registeredTaskType"), |_: Value, _| async { Ok(Value::Null) });
    // A pass that released each task that it claimed made no progress, so it returns false.
    let released_pass_progress = text(fixture, "expectedReleasedPassOutcome") != "unprocessed";
    run_once(&worker, released_pass_progress).await?;
    assert_state(&client, task, &fixture["expectedAfterRelease"]).await?;
    let evidence = release_evidence(&client, task).await?;
    let expected = (number(fixture, "expectedAttempts"), number(fixture, "expectedReleaseEvents"));
    check(evidence == expected, || {
        format!("(attempts, release events) = {evidence:?}, want {expected:?}")
    })?;
    // The worker keeps no state between calls. The next call claims the ready task again at once,
    // inside the poll interval, releases it, and returns false again.
    run_once(&worker, released_pass_progress).await?;
    let evidence = release_evidence(&client, task).await?;
    let expected = (
        number(fixture, "expectedAttempts"),
        number(fixture, "expectedReleaseEventsAfterNextPass"),
    );
    check(evidence == expected, || {
        format!("after the next pass (attempts, release events) = {evidence:?}, want {expected:?}")
    })?;
    assert_state(&client, task, &fixture["expectedAfterRelease"]).await?;
    worker.handle(task_type, |_: Value, _| async { Ok(Value::Null) });
    run_once(&worker, true).await?;
    assert_state(&client, task, &fixture["expectedAfterHandled"]).await
}

/// Counts the attempts and the `released` events of a task.
async fn release_evidence(client: &Client, task: Uuid) -> Checked<(i64, i64)> {
    let row = client
        .query_one(
            "SELECT
               (SELECT count(*) FROM workhorse.attempt_history WHERE task_id = $1),
               (SELECT count(*) FROM workhorse.task_event
                 WHERE task_id = $1 AND event_type = 'released')",
            &[&task],
        )
        .await
        .map_err(sql)?;
    Ok((row.get(0), row.get(1)))
}

/// Runs a listening worker that has no handler for the one ready task. Each release wakes the
/// worker, so the gap between two releases shows its bound.
async fn release_wait(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let task = queue
        .enqueue(text(fixture, "taskType"), &json!({}), Default::default())
        .await
        .map_err(driver)?
        .task_id;
    let worker = release_worker(database, fixture)?;
    let (stop, running) = run(&worker);
    tokio::time::sleep(millis(fixture, "runMs")).await;
    // Without a listener, the worker gets no notification, and the fixture proves nothing.
    let listeners = client
        .query_one(
            "SELECT count(*) FROM pg_stat_activity
              WHERE datname = current_database() AND query = 'LISTEN workhorse_tasks'",
            &[],
        )
        .await
        .map(|row| row.get::<_, i64>(0));
    let _ = stop.send(());
    running.await.map_err(|error| error.to_string())?.map_err(driver)?;
    let listeners = listeners.map_err(sql)?;
    check(listeners > 0, || "no session listened while the worker ran".into())?;
    let times: Vec<f64> = client
        .query(
            "SELECT (extract(epoch FROM occurred_at) * 1000)::float8 FROM workhorse.task_event
              WHERE task_id = $1 AND event_type = 'released' ORDER BY occurred_at",
            &[&task],
        )
        .await
        .map_err(sql)?
        .iter()
        .map(|row| row.get(0))
        .collect();
    // A gap of at least the least wait is a release wait. The releases between two waits are one
    // release run: the claim that released the task and the claim that got it back.
    let least_gap = fixture["expectedMinimumReleaseGapMs"].as_f64().unwrap_or(f64::MAX);
    let mut runs: Vec<Vec<f64>> = Vec::new();
    for (index, time) in times.iter().enumerate() {
        if index == 0 || time - times[index - 1] >= least_gap {
            runs.push(Vec::new());
        }
        runs.last_mut().expect("a run").push(*time);
    }
    let waits = i64::try_from(runs.len()).unwrap_or(i64::MAX);
    let (least, most) =
        (number(fixture, "expectedMinimumWaits"), number(fixture, "expectedMaximumWaits"));
    check((least..=most).contains(&waits), || {
        format!("the worker made {waits} release runs while it ran: {runs:?}")
    })?;
    // The end of the window can cut the last run short.
    let per_wait = usize::try_from(number(fixture, "expectedReleasesPerWait")).unwrap_or(0);
    for (index, run) in runs.iter().enumerate() {
        check(run.len() == per_wait || (index + 1 == runs.len() && run.len() < per_wait), || {
            format!("release run {index} has {} releases: {runs:?}", run.len())
        })?;
    }
    Ok(())
}

/// A listening worker with the slots of the fixture and a handler only for `registeredTaskType`.
fn release_worker(database: &ScratchDatabase, fixture: &Value) -> Checked<Worker> {
    let worker = worker(database, 4, {
        let mut worker_options = options(fixture);
        worker_options.polling_only = false;
        worker_options.listen_config = Some(database.url().parse().map_err(sql)?);
        worker_options.concurrency =
            usize::try_from(number(fixture, "concurrency")).expect("a positive concurrency");
        worker_options.lease_duration = millis(fixture, "leaseMs");
        worker_options.poll_interval = Some(millis(fixture, "pollMs"));
        worker_options
    })?;
    worker.handle(text(fixture, "registeredTaskType"), |_: Value, _| async { Ok(Value::Null) });
    Ok(worker)
}

/// A worker with one slot reaches a task that it can run behind tasks that it cannot run. Each
/// release puts its task behind the others, so the worker claims again at once until the release
/// run reaches its limit.
async fn release_run(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let mut unhandled = Vec::new();
    for index in 0..number(fixture, "unhandledTasks") {
        let task = queue
            .enqueue(text(fixture, "taskType"), &json!({ "index": index }), Default::default())
            .await
            .map_err(driver)?
            .task_id;
        unhandled.push(task);
    }
    let handled = queue
        .enqueue(text(fixture, "registeredTaskType"), &json!({}), Default::default())
        .await
        .map_err(driver)?
        .task_id;
    let worker = release_worker(database, fixture)?;
    let (stop, running) = run(&worker);
    let want = text(&fixture["expectedAfterHandled"], "state").to_owned();
    let succeeded =
        eventually_within(Duration::from_secs(10), "the handled task did not succeed", || {
            let (client, want) = (&client, &want);
            async move { Ok(task_state(client, handled).await?.0 == *want) }
        })
        .await;
    let _ = stop.send(());
    running.await.map_err(|error| error.to_string())?.map_err(driver)?;
    succeeded?;
    // The releases before the handled task succeeded. The worker claims again after it, and the
    // runner ignores those releases.
    let releases: Vec<(Uuid, f64)> = client
        .query(
            "SELECT event.task_id, (extract(epoch FROM event.occurred_at) * 1000)::float8
               FROM workhorse.task_event event
              WHERE event.task_id = ANY($1) AND event.event_type = 'released'
                AND event.occurred_at < (
                  SELECT succeeded.occurred_at FROM workhorse.task_event succeeded
                   WHERE succeeded.task_id = $2 AND succeeded.event_type = 'succeeded'
                )
              ORDER BY event.occurred_at, event.task_id",
            &[&unhandled, &handled],
        )
        .await
        .map_err(sql)?
        .iter()
        .map(|row| (row.get(0), row.get(1)))
        .collect();
    // Each release put its task behind the others, so the worker released each task once.
    let mut released: Vec<Uuid> = releases.iter().map(|(task, _)| *task).collect();
    released.sort();
    let mut expected = unhandled.clone();
    expected.sort();
    check(released == expected, || {
        format!("the worker released {released:?} before the handled task, want each of {expected:?} once")
    })?;
    let limit = usize::try_from(number(fixture, "expectedReleasesBeforeWait")).unwrap_or(0);
    let most_run_gap = fixture["expectedMaximumRunGapMs"].as_f64().unwrap_or(0.0);
    let least_gap = fixture["expectedMinimumReleaseGapMs"].as_f64().unwrap_or(f64::MAX);
    for index in 1..releases.len() {
        let gap = releases[index].1 - releases[index - 1].1;
        check(index >= limit || gap < most_run_gap, || {
            format!("release {} of the run came {gap:.0} ms after the one before", index + 1)
        })?;
        check(index != limit || gap >= least_gap, || {
            format!("the release wait after the run lasted only {gap:.0} ms")
        })?;
    }
    for task in &unhandled {
        assert_state(&client, *task, &fixture["expectedAfterRelease"]).await?;
    }
    assert_state(&client, handled, &fixture["expectedAfterHandled"]).await
}

/// Each claim names the task types that the worker has handlers for. Thus the worker reaches the
/// tasks that it can run behind higher-priority tasks that it cannot run, and never claims those
/// (SM-2085). The fixture runs once on each tier that it names.
async fn type_filtered_claim(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let admin = Admin::connect(database.url()).await.map_err(driver)?;
    let (task_type, registered) = (text(fixture, "taskType"), text(fixture, "registeredTaskType"));
    let handled_tasks = number(fixture, "handledTasks");
    for tier in strings(&fixture["tiers"]) {
        let name = format!("{}-{tier}", queue_name(fixture));
        if tier == "fast" {
            let audit = AdminAudit {
                actor: "runtime-fixture".into(),
                reason: text(fixture, "id").into(),
                request_id: format!("{}-{name}", text(fixture, "id")),
            };
            admin.set_queue_tier(&name, QueueTier::Fast, &audit).await.map_err(driver)?;
        }
        for (count, task, priority) in [
            ("unhandledTasks", task_type, "unhandledPriority"),
            ("handledTasks", registered, "handledPriority"),
        ] {
            let mut on = EnqueueOptions::default();
            on.queue = Some(name.clone());
            on.priority = i32::try_from(number(fixture, priority)).map_err(|e| e.to_string())?;
            for index in 0..number(fixture, count) {
                queue
                    .enqueue(task, &json!({ "index": index }), on.clone())
                    .await
                    .map_err(driver)?;
            }
        }
        let worker = worker(database, 4, {
            let mut worker_options = options(fixture);
            worker_options.queues = vec![name.clone()];
            worker_options.worker_name = Some(format!("rust-{}-{tier}", text(fixture, "id")));
            worker_options.concurrency =
                usize::try_from(number(fixture, "concurrency")).expect("a positive concurrency");
            worker_options.lease_duration = millis(fixture, "leaseMs");
            worker_options.poll_interval = Some(millis(fixture, "pollMs"));
            worker_options
        })?;
        worker.handle(registered, |_: Value, _| async { Ok(Value::Null) });
        let (stop, running) = run(&worker);
        let succeeded = eventually_within(
            millis(fixture, "expectedHandledWithinMs"),
            &format!("the handled tasks of the {tier} tier did not succeed"),
            || {
                let (client, name) = (&client, &name);
                async move {
                    let row = client
                        .query_one(text(fixture, "succeededQuery"), &[name, &registered])
                        .await
                        .map_err(sql)?;
                    Ok(i64::from(row.get::<_, i32>("succeeded")) >= handled_tasks)
                }
            },
        )
        .await;
        if succeeded.is_ok() {
            tokio::time::sleep(millis(fixture, "observeAfterHandledMs")).await;
        }
        let _ = stop.send(());
        running.await.map_err(|error| error.to_string())?.map_err(driver)?;
        succeeded?;
        let row = client
            .query_one(text(fixture, "unhandledQuery"), &[&name, &task_type])
            .await
            .map_err(sql)?;
        let found = (i64::from(row.get::<_, i32>("claims")), i64::from(row.get::<_, i32>("ready")));
        let expected =
            (number(fixture, "expectedUnhandledClaims"), number(fixture, "expectedUnhandledReady"));
        check(found == expected, || {
            format!("the unhandled tasks of the {tier} tier have (claims, ready) = {found:?}, want {expected:?}")
        })?;
    }
    Ok(())
}

async fn json_round_trip(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let payload = &fixture["payload"];
    let task = queue.enqueue(task_type, payload, Default::default()).await.map_err(driver)?.task_id;
    let worker = worker(database, 4, options(fixture))?;
    let received = Arc::new(Mutex::new(None));
    let observed = Arc::clone(&received);
    worker.handle(task_type, move |payload: Value, _| {
        *observed.lock().unwrap() = Some(payload.clone());
        async move { Ok(payload) }
    });
    run_once(&worker, true).await?;
    let received = received.lock().unwrap().clone();
    check(received.as_ref() == Some(payload), || format!("the handler received {received:?}"))?;
    let row = client
        .query_one(
            "SELECT t.payload, o.result FROM workhorse.task t
               JOIN workhorse.task_outcome o ON o.task_id = t.id WHERE t.id = $1",
            &[&task],
        )
        .await
        .map_err(sql)?;
    let (stored, result): (Value, Value) = (row.get(0), row.get(1));
    check(&stored == payload && &result == payload, || {
        format!("stored payload {stored} and result {result} differ from {payload}")
    })?;
    assert_state(&client, task, &fixture["expectedState"]).await?;
    assert_outcomes(&client, task, &[text(fixture, "expectedAttemptOutcome")]).await?;
    for case in fixture["resultCases"].as_array().ok_or("resultCases is not an array")? {
        let case_type = text(case, "taskType");
        // Rust has two forms: `Value::Null` for JSON null, and `()` for no value.
        if text(case, "handlerReturns") == "null" {
            worker.handle(case_type, |_: Value, _| async { Ok(Value::Null) });
        } else {
            worker.handle(case_type, |_: Value, _| async { Ok(()) });
        }
        let id = queue.enqueue(case_type, &json!({}), Default::default()).await.map_err(driver)?;
        run_once(&worker, true).await?;
        let stored = stored_json_type(&client, "result", id.task_id).await?;
        let want = text(case, "expectedResultJsonType");
        check(stored.as_deref() == Some(want), || {
            format!("the {case_type} result is stored as JSON type {stored:?}, want {want}")
        })?;
        assert_state(&client, id.task_id, &fixture["expectedState"]).await?;
        assert_outcomes(&client, id.task_id, &[text(fixture, "expectedAttemptOutcome")]).await?;
    }
    Ok(())
}

/// The `jsonb_typeof` of a stored value, so that JSON null differs from SQL NULL.
async fn stored_json_type(
    client: &Client,
    value: &str,
    task: Uuid,
) -> Result<Option<String>, String> {
    let statement = if value == "result" {
        "SELECT jsonb_typeof(result) FROM workhorse.task_outcome WHERE task_id = $1"
    } else {
        "SELECT jsonb_typeof(checkpoint_value) FROM workhorse.task_checkpoint WHERE task_id = $1"
    };
    let row = client.query_one(statement, &[&task]).await.map_err(sql)?;
    Ok(row.get(0))
}

/// A checkpoint operation that returns `()` stores JSON null, so a retry does not run it again.
async fn checkpoint_no_value(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let admin = Admin::connect(database.url()).await.map_err(driver)?;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let mut retried = EnqueueOptions::default();
    retried.max_attempts =
        i32::try_from(number(fixture, "maxAttempts")).map_err(|e| e.to_string())?;
    retried.retry_policy = json!({ "type": "fixed", "delayMs": 0 }).as_object().cloned();
    let task = queue.enqueue(task_type, &json!({}), retried).await.map_err(driver)?.task_id;
    let worker = worker(database, 4, options(fixture))?;
    let (runs, operations) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let (counted, operated) = (Arc::clone(&runs), Arc::clone(&operations));
    let checkpoint = text(fixture, "checkpointName").to_owned();
    worker.handle(task_type, move |_: Value, context: HandlerContext| {
        let (counted, operated, checkpoint) =
            (Arc::clone(&counted), Arc::clone(&operated), checkpoint.clone());
        async move {
            let run = counted.fetch_add(1, Ordering::SeqCst) + 1;
            let () = context
                .checkpoint(&checkpoint, || async move {
                    operated.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                })
                .await?;
            if run == 1 {
                return Err(HandlerError::new("fail the first attempt after the checkpoint"));
            }
            Ok(json!({}))
        }
    });
    let settled = &fixture["expectedSettled"];
    // One pass may also run the immediate retry, so the runner passes until the task settles.
    for _ in 0..number(fixture, "maxAttempts") {
        let snapshot = admin.get_task(task).await.map_err(driver)?.ok_or("the task is gone")?;
        if snapshot.state.as_str() == text(settled, "state") {
            break;
        }
        run_once(&worker, true).await?;
    }
    let (operations, runs) = (operations.load(Ordering::SeqCst), runs.load(Ordering::SeqCst));
    let want =
        (number(fixture, "expectedCheckpointOperations"), number(fixture, "expectedHandlerRuns"));
    check((operations as i64, runs as i64) == want, || {
        format!("the operation ran {operations} times and the handler {runs} times, want {want:?}")
    })?;
    let stored = stored_json_type(&client, "checkpoint", task).await?;
    let want = text(fixture, "expectedCheckpointValueJsonType");
    check(stored.as_deref() == Some(want), || {
        format!("the checkpoint value is stored as JSON type {stored:?}, want {want}")
    })?;
    assert_state(&client, task, settled).await?;
    let outcomes: Vec<&str> = fixture["expectedAttemptOutcomes"]
        .as_array()
        .ok_or("expectedAttemptOutcomes is not an array")?
        .iter()
        .map(|outcome| outcome.as_str().unwrap_or_default())
        .collect();
    assert_outcomes(&client, task, &outcomes).await
}

/// A checkpoint value above the checkpoint limit fails the task without a retry (SM-1982). The
/// operation returns an array of zeros, whose jsonb text is longer than its compact JSON.
async fn oversized_checkpoint(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let admin = Admin::connect(database.url()).await.map_err(driver)?;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let mut retried = EnqueueOptions::default();
    retried.max_attempts =
        i32::try_from(number(fixture, "maxAttempts")).map_err(|e| e.to_string())?;
    retried.retry_policy = json!({ "type": "fixed", "delayMs": 0 }).as_object().cloned();
    let zeros = number(fixture, "oversizedZeros");
    let task = queue.enqueue(task_type, &json!(zeros), retried).await.map_err(driver)?.task_id;
    let worker = worker(database, 4, options(fixture))?;
    let (runs, operations) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let (counted, operated) = (Arc::clone(&runs), Arc::clone(&operations));
    let checkpoint = text(fixture, "checkpointName").to_owned();
    worker.handle(task_type, move |zeros: usize, context: HandlerContext| {
        let (counted, operated, checkpoint) =
            (Arc::clone(&counted), Arc::clone(&operated), checkpoint.clone());
        async move {
            counted.fetch_add(1, Ordering::SeqCst);
            let _: Vec<i32> = context
                .checkpoint(&checkpoint, || async move {
                    operated.fetch_add(1, Ordering::SeqCst);
                    Ok(vec![0_i32; zeros])
                })
                .await?;
            Ok(json!({}))
        }
    });
    let settled = &fixture["expectedSettled"];
    for _ in 0..number(fixture, "maxAttempts") {
        let snapshot = admin.get_task(task).await.map_err(driver)?.ok_or("the task is gone")?;
        if snapshot.state.as_str() == text(settled, "state") {
            break;
        }
        run_once(&worker, true).await?;
    }
    let (operations, runs) = (operations.load(Ordering::SeqCst), runs.load(Ordering::SeqCst));
    let want =
        (number(fixture, "expectedCheckpointOperations"), number(fixture, "expectedHandlerRuns"));
    check((operations as i64, runs as i64) == want, || {
        format!("the operation ran {operations} times and the handler {runs} times, want {want:?}")
    })?;
    let snapshot = admin.get_task(task).await.map_err(driver)?.ok_or("the task is gone")?;
    let name = snapshot.error.as_ref().and_then(|error| error["name"].as_str());
    let error_name = text(&fixture["expectedErrorNames"], "rust");
    check(name == Some(error_name), || format!("task error {name:?}, want {error_name:?}"))?;
    let stored: i32 = client
        .query_one(
            "SELECT count(*)::int FROM workhorse.task_checkpoint WHERE task_id = $1",
            &[&task],
        )
        .await
        .map_err(sql)?
        .get(0);
    let want = number(fixture, "expectedStoredCheckpoints");
    check(i64::from(stored) == want, || {
        format!("the task stores {stored} checkpoints, want {want}")
    })?;
    assert_state(&client, task, settled).await?;
    let outcomes: Vec<&str> = fixture["expectedAttemptOutcomes"]
        .as_array()
        .ok_or("expectedAttemptOutcomes is not an array")?
        .iter()
        .map(|outcome| outcome.as_str().unwrap_or_default())
        .collect();
    assert_outcomes(&client, task, &outcomes).await
}

/// A result over the task's size limit fails its attempt through the retry policy. The handler
/// returns an array of zeros, whose jsonb text is longer than its compact JSON.
async fn oversized_result(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let admin = Admin::connect(database.url()).await.map_err(driver)?;
    if text(fixture, "tier") == "fast" {
        let audit = AdminAudit {
            actor: "runtime-fixture".into(),
            reason: text(fixture, "id").into(),
            request_id: text(fixture, "id").into(),
        };
        admin
            .set_queue_tier(&queue_name(fixture), QueueTier::Fast, &audit)
            .await
            .map_err(driver)?;
    }
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let mut retried = EnqueueOptions::default();
    retried.max_attempts =
        i32::try_from(number(fixture, "maxAttempts")).map_err(|e| e.to_string())?;
    retried.retry_policy = json!({ "type": "fixed", "delayMs": 0 }).as_object().cloned();
    let oversized = &fixture["oversizedZeros"];
    let task = queue.enqueue(task_type, oversized, retried).await.map_err(driver)?.task_id;
    let worker = worker(database, 4, options(fixture))?;
    worker.handle(task_type, |zeros: usize, _| async move { Ok(json!(vec![0; zeros])) });
    let settled = &fixture["expectedSettled"];
    let (want_state, want_attempt) = (text(settled, "state"), number(settled, "attempt"));
    // One pass may also run the immediate retry, so the runner passes until the task settles.
    for _ in 0..number(fixture, "maxAttempts") {
        let snapshot = admin.get_task(task).await.map_err(driver)?.ok_or("the task is gone")?;
        if snapshot.state.as_str() == want_state {
            break;
        }
        run_once(&worker, true).await?;
    }
    let snapshot = admin.get_task(task).await.map_err(driver)?.ok_or("the task is gone")?;
    let (state, attempt) = (snapshot.state.as_str(), i64::from(snapshot.current_attempt));
    let name = snapshot.error.as_ref().and_then(|error| error["name"].as_str());
    let error_name = text(&fixture["expectedErrorNames"], "rust");
    check(state == want_state && attempt == want_attempt && name == Some(error_name), || {
        format!(
            "task {task} is {state}/{attempt} with error {name:?}, \
             want {want_state}/{want_attempt} with {error_name:?}"
        )
    })?;
    let fitting = &fixture["fittingZeros"];
    let task = queue.enqueue(task_type, fitting, Default::default()).await.map_err(driver)?.task_id;
    run_once(&worker, true).await?;
    let snapshot = admin.get_task(task).await.map_err(driver)?.ok_or("the task is gone")?;
    let expected = &fixture["expectedFitting"];
    let (state, attempt) = (snapshot.state.as_str(), i64::from(snapshot.current_attempt));
    check(state == text(expected, "state") && attempt == number(expected, "attempt"), || {
        format!("the fitting result left task {task} {state}/{attempt}: {:?}", snapshot.error)
    })
}

/// A result that fails its result contract fails its attempt through the retry policy. The runner
/// syncs the contract, and the handler returns its payload. Rust keeps its own error names.
async fn result_contract_failure(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let definitions = json!([fixture["contract"]]).to_string();
    client
        .execute("SELECT workhorse.sync_contract_definitions_v1($1::text::jsonb)", &[&definitions])
        .await
        .map_err(sql)?;
    let admin = Admin::connect(database.url()).await.map_err(driver)?;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let mut retried = EnqueueOptions::default();
    retried.max_attempts =
        i32::try_from(number(fixture, "maxAttempts")).map_err(|e| e.to_string())?;
    retried.retry_policy = json!({ "type": "fixed", "delayMs": 0 }).as_object().cloned();
    let rejected = &fixture["rejectedResult"];
    let task = queue.enqueue(task_type, rejected, retried).await.map_err(driver)?.task_id;
    let worker = worker(database, 4, options(fixture))?;
    worker.handle(task_type, |payload: Value, _| async move { Ok(payload) });
    let settled = &fixture["expectedSettled"];
    let (want_state, want_attempt) = (text(settled, "state"), number(settled, "attempt"));
    // One pass may also run the immediate retry, so the runner passes until the task settles.
    for _ in 0..number(fixture, "maxAttempts") {
        let snapshot = admin.get_task(task).await.map_err(driver)?.ok_or("the task is gone")?;
        if snapshot.state.as_str() == want_state {
            break;
        }
        run_once(&worker, true).await?;
    }
    let snapshot = admin.get_task(task).await.map_err(driver)?.ok_or("the task is gone")?;
    let (state, attempt) = (snapshot.state.as_str(), i64::from(snapshot.current_attempt));
    let name = snapshot.error.as_ref().and_then(|error| error["name"].as_str());
    let error_name = text(&fixture["expectedErrorNames"], "rust");
    check(state == want_state && attempt == want_attempt && name == Some(error_name), || {
        format!(
            "task {task} is {state}/{attempt} with error {name:?}, \
             want {want_state}/{want_attempt} with {error_name:?}"
        )
    })?;
    let accepted = &fixture["acceptedResult"];
    let task =
        queue.enqueue(task_type, accepted, Default::default()).await.map_err(driver)?.task_id;
    run_once(&worker, true).await?;
    let snapshot = admin.get_task(task).await.map_err(driver)?.ok_or("the task is gone")?;
    let expected = &fixture["expectedAccepted"];
    let (state, attempt) = (snapshot.state.as_str(), i64::from(snapshot.current_attempt));
    check(
        state == text(expected, "state")
            && attempt == number(expected, "attempt")
            && snapshot.result.as_ref() == Some(accepted),
        || {
            format!(
                "the accepted result left task {task} {state}/{attempt} with {:?}: {:?}",
                snapshot.result, snapshot.error
            )
        },
    )
}

/// Stops the worker while its handler runs. Once the shutdown grace cancels the handler, it returns
/// an error or a value, as `handlerResult` says. One attempt makes a charged attempt fail the task
/// for good.
async fn shutdown_cancellation(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let behavior = text(&fixture["shutdownBehavior"], "rust");
    check(behavior == "cancel", || {
        format!("the fixture expects Rust shutdown behavior {behavior}")
    })?;
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let mut attempts = EnqueueOptions::default();
    attempts.max_attempts =
        i32::try_from(number(fixture, "maxAttempts")).map_err(|e| e.to_string())?;
    let task = queue.enqueue(task_type, &json!({}), attempts).await.map_err(driver)?.task_id;
    let worker = worker(database, 4, {
        let mut worker_options = options(fixture);
        worker_options.shutdown_grace_period = millis(fixture, "shutdownGraceMs");
        worker_options
    })?;
    // The handler answers its shutdown cancellation as `handlerResult` says (ADR 0117).
    let handler_result = text(fixture, "handlerResult").to_owned();
    let zeros = usize::try_from(fixture["resultZeros"].as_u64().unwrap_or(0)).unwrap_or(0);
    let (started, mut handler_started) = watch::channel(false);
    let reasons = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&reasons);
    worker.handle(task_type, move |_: Value, context: HandlerContext| {
        let (started, seen) = (started.clone(), Arc::clone(&seen));
        let handler_result = handler_result.clone();
        async move {
            let _ = started.send(true);
            context.cancellation().cancelled().await;
            seen.lock().unwrap().push(context.cancellation().reason());
            match handler_result.as_str() {
                "value" => Ok(json!({ "finished": true })),
                "application-error" => {
                    Err(HandlerError::named("CleanupTimeout", "the cleanup timed out"))
                }
                "oversized-value" => Ok(Value::Array(vec![json!(0); zeros])),
                "panic" => panic!("the unwind failed"),
                _ => Err(HandlerError::named("Cancelled", "the worker is shutting down")),
            }
        }
    });
    let (stop, running) = run(&worker);
    handler_started.wait_for(|started| *started).await.map_err(|error| error.to_string())?;
    let _ = stop.send(());
    running.await.map_err(|error| error.to_string())?.map_err(driver)?;
    let reasons = reasons.lock().unwrap().clone();
    check(reasons == [Some(CancelReason::Shutdown)], || {
        format!("the handler saw cancellation reasons {reasons:?}")
    })?;
    let expected = &fixture["expectedCancelled"];
    let (state, attempt, error) = task_state(&client, task).await?;
    let (want_state, want_attempt) = (text(expected, "state"), number(expected, "attempt"));
    check(state == want_state && i64::from(attempt) == want_attempt, || {
        format!("the stopped task is {state}/{attempt}, want {want_state}/{want_attempt}")
    })?;
    if let Some(name) = expected["errorNames"]["rust"].as_str() {
        check(error == name, || format!("the stopped task failed with {error:?}, want {name:?}"))?;
    }
    let events: Vec<String> = client
        .query(
            "SELECT event_type FROM workhorse.task_event WHERE task_id = $1
              ORDER BY occurred_at, event_id",
            &[&task],
        )
        .await
        .map_err(sql)?
        .iter()
        .map(|row| row.get(0))
        .collect();
    let want_events: Vec<&str> =
        expected["events"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    check(events == want_events, || {
        format!("the stopped task recorded events {events:?}, want {want_events:?}")
    })
}

/// Replaces one installed function with a raising body; the returned definition restores it.
async fn inject_failure(client: &Client, injection: &Value) -> Checked<String> {
    let original: String = client
        .query_one(
            "SELECT pg_get_functiondef($1::text::regprocedure)",
            &[&text(injection, "function")],
        )
        .await
        .map_err(sql)?
        .get(0);
    let mut count = String::new();
    if let Some(sequence) = injection["counterSequence"].as_str() {
        client
            .batch_execute(&format!("CREATE SEQUENCE {sequence} MINVALUE 0 START 0"))
            .await
            .map_err(sql)?;
        // The exception rolls the call back, so only a sequence carries the count out of it.
        count = format!("PERFORM nextval('{sequence}');");
    }
    client
        .batch_execute(&format!(
            "CREATE OR REPLACE FUNCTION {header} LANGUAGE plpgsql AS $injected$
             BEGIN
               {count}
               RAISE EXCEPTION '{message}' USING ERRCODE = '{code}';
             END;
             $injected$",
            header = text(injection, "header"),
            message = text(injection, "message"),
            code = text(injection, "errorCode"),
        ))
        .await
        .map_err(sql)?;
    Ok(original)
}

async fn lease_expiry(client: &Client, task: Uuid) -> Checked<chrono::DateTime<chrono::Utc>> {
    let row = client
        .query_one("SELECT expires_at FROM workhorse.task_runtime WHERE task_id = $1", &[&task])
        .await
        .map_err(sql)?;
    Ok(row.get(0))
}

async fn wait_for_renewal(
    client: &Client,
    task: Uuid,
    after: chrono::DateTime<chrono::Utc>,
    within: Duration,
) -> Checked<chrono::DateTime<chrono::Utc>> {
    let deadline = Instant::now() + within;
    while Instant::now() < deadline {
        let expiry = lease_expiry(client, task).await?;
        if expiry > after {
            return Ok(expiry);
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    Err(format!("the lease on {task} never renewed past {after}"))
}

async fn heartbeat_failure(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let task = queue.enqueue(task_type, &Value::Null, Default::default()).await.map_err(driver)?;
    let task = task.task_id;
    let worker = worker(database, 4, lease_options(fixture))?;
    let (started, mut handler_started) = mpsc::unbounded_channel();
    let (release, released) = watch::channel(false);
    let cancellations = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&cancellations);
    worker.handle(task_type, move |_: Value, context: HandlerContext| {
        let (started, mut released, counted) =
            (started.clone(), released.clone(), Arc::clone(&counted));
        async move {
            let _ = started.send(());
            let _ = released.wait_for(|released| *released).await;
            if context.cancellation().is_cancelled() {
                counted.fetch_add(1, Ordering::SeqCst);
            }
            Ok(Value::Null)
        }
    });
    let running = {
        let worker = worker.clone();
        tokio::spawn(async move { worker.run_once().await })
    };
    handler_started.recv().await.ok_or("the handler never started")?;
    let renewed = wait_for_renewal(&client, task, lease_expiry(&client, task).await?, WAIT).await?;
    let injection = &fixture["injection"];
    let original = inject_failure(&client, injection).await?;
    let sequence = text(injection, "counterSequence");
    let minimum = number(fixture, "expectedMinimumFailedRounds");
    let failed = eventually("too few heartbeat rounds failed", || async {
        let row = client
            .query_one(&format!("SELECT last_value FROM {sequence}"), &[])
            .await
            .map_err(sql)?;
        Ok(row.get::<_, i64>(0) >= minimum)
    })
    .await;
    let renewed = lease_expiry(&client, task).await.unwrap_or(renewed);
    client.batch_execute(&original).await.map_err(sql)?;
    client.batch_execute(&format!("DROP SEQUENCE {sequence}")).await.map_err(sql)?;
    failed?;
    // Once the rounds answer again the lease renews, so the failures cost the attempt nothing.
    wait_for_renewal(&client, task, renewed, WAIT).await?;
    let _ = release.send(true);
    let processed = running.await.map_err(|error| error.to_string())?.map_err(driver)?;
    check(processed, || "run_once() processed nothing".into())?;
    let cancelled = cancellations.load(Ordering::SeqCst) as i64;
    let expected = number(fixture, "expectedCancellations");
    check(cancelled == expected, || {
        format!("failed heartbeat rounds cancelled {cancelled} handlers")
    })?;
    assert_state(&client, task, &fixture["expectedState"]).await?;
    assert_outcomes(&client, task, &[text(fixture, "expectedAttemptOutcome")]).await
}

/// Replaces the heartbeat function with the fixture's body, which answers the first rounds `busy`.
/// The busy retries must send only the busy lease, sooner than the next regular round, and the
/// attempt must keep running until a later round renews its lease.
///
/// The retry gap runs from the return of a busy round to the start of the worker's next round, at
/// the worker's own socket (`RoundSocket`). That span is the worker's retry schedule. So the check
/// does not charge to the schedule a round that a loaded host stalls past the next regular slot. A
/// worker that waits for the regular round still fails. The worker connections do not wait for a
/// WAL flush at `COMMIT`. On a shared server, other databases can make that flush take seconds.
async fn heartbeat_busy(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let task = queue.enqueue(task_type, &json!({}), Default::default()).await.map_err(driver)?;
    let task = task.task_id;
    let (worker, sent) = recording_worker(database, 4, lease_options(fixture))?;
    let (started, mut handler_started) = mpsc::unbounded_channel();
    let (release, released) = watch::channel(false);
    let cancellations = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&cancellations);
    worker.handle(task_type, move |_: Value, context: HandlerContext| {
        let (started, mut released, counted) =
            (started.clone(), released.clone(), Arc::clone(&counted));
        async move {
            let _ = started.send(());
            let _ = released.wait_for(|released| *released).await;
            if context.cancellation().is_cancelled() {
                counted.fetch_add(1, Ordering::SeqCst);
            }
            Ok(Value::Null)
        }
    });
    let running = {
        let worker = worker.clone();
        tokio::spawn(async move { worker.run_once().await })
    };
    let observed = async {
        handler_started.recv().await.ok_or("the handler never started")?;
        let within = millis(fixture, "renewalTimeoutMs");
        wait_for_renewal(&client, task, lease_expiry(&client, task).await?, within).await?;
        with_injected_body(&client, &fixture["injection"], busy_rounds(&client, task, fixture))
            .await
    }
    .await;
    let _ = release.send(true);
    let rounds = observed?;
    let processed = running.await.map_err(|error| error.to_string())?.map_err(driver)?;
    check(processed, || "run_once() processed nothing".into())?;

    let expected = usize::try_from(number(fixture, "expectedBusyRounds")).expect("a count");
    let busy = &rounds[..expected];
    // Each retry sent only the busy lease, and came sooner than the next regular round.
    check(busy.iter().all(|leases| *leases == 1), || {
        format!("busy rounds sent {busy:?} leases, want 1 each")
    })?;
    // A busy round that ends after its deadline fails, and the worker schedules no retry. Its
    // next round is then the regular one. That round is due at most one interval minus the round
    // bound after the return, so the failed round cannot fail the check.
    let sent = sent.lock().unwrap().clone();
    let answers: Vec<usize> = (0..sent.len())
        .filter(|&index| sent[index].busy && sent[index].returned.is_some())
        .collect();
    check(answers.len() >= expected, || {
        format!("the worker saw {} busy rounds, want {expected}", answers.len())
    })?;
    let maximum = number(fixture, "maximumRetryGapMs") as f64;
    for &index in &answers[..expected - 1] {
        let next = sent.get(index + 1).ok_or("the worker sent no round after a busy round")?;
        let returned = sent[index].returned.expect("selected above");
        let gap = next.started.duration_since(returned).as_secs_f64() * 1e3;
        check(gap < maximum, || {
            format!("the worker started the next round {gap:.0} ms after a busy round, want < {maximum} ms")
        })?;
    }
    let cancelled = cancellations.load(Ordering::SeqCst) as i64;
    let expected = number(fixture, "expectedCancellations");
    check(cancelled == expected, || {
        format!("busy heartbeat rounds cancelled {cancelled} handlers")
    })?;
    assert_state(&client, task, &fixture["expectedState"]).await?;
    assert_outcomes(&client, task, &[text(fixture, "expectedAttemptOutcome")]).await
}

/// Waits for the fixture's busy rounds, then for a later round to renew the lease. Returns the
/// lease count of each recorded round.
async fn busy_rounds(client: &Client, task: Uuid, fixture: &Value) -> Checked<Vec<i32>> {
    let within = millis(fixture, "renewalTimeoutMs");
    let expected = usize::try_from(number(fixture, "expectedBusyRounds")).expect("a count");
    let query = text(&fixture["injection"], "roundsQuery");
    let deadline = Instant::now() + within;
    let rounds = loop {
        let rows = client.query(query, &[]).await.map_err(sql)?;
        let rounds: Vec<i32> = rows.iter().map(|row| row.get("lease_count")).collect();
        if rounds.len() >= expected {
            break rounds;
        }
        if Instant::now() >= deadline {
            return Err(format!("{} busy heartbeat rounds, want {expected}", rounds.len()));
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    };
    // The busy rounds renewed nothing. The next round reaches the real function and renews.
    wait_for_renewal(client, task, lease_expiry(client, task).await?, within).await?;
    Ok(rounds)
}

/// One heartbeat round at the worker's socket.
#[derive(Clone, Copy, Debug)]
struct SocketRound {
    /// When the worker wrote the first message of the round.
    started: Instant,
    /// When the idle `ReadyForQuery` after `COMMIT` or `ROLLBACK` arrived. A round whose
    /// connection closed first has none.
    returned: Option<Instant>,
    /// Whether a row of the round carried the status `busy`.
    busy: bool,
}

/// The heartbeat rounds of a worker pool, in the order they started. The worker sends one round
/// at a time, so a round starts only after the round before it ends.
type SocketRounds = Arc<Mutex<Vec<SocketRound>>>;

/// The start of the first message of each heartbeat round on the reserved connection. No other
/// statement of the worker contains it.
const ROUND_START: &[u8] = b"BEGIN; SELECT set_config('statement_timeout'";

/// A worker whose pool connects through `RoundSocket`, and the rounds that the sockets record.
/// The connections do not wait for a WAL flush at `COMMIT`.
fn recording_worker(
    database: &ScratchDatabase,
    pool_size: usize,
    options: WorkerOptions,
) -> Checked<(Worker, SocketRounds)> {
    let mut config: tokio_postgres::Config = database.url().parse().map_err(sql)?;
    config.options("-c synchronous_commit=off");
    let rounds = SocketRounds::default();
    let connect = RecordingConnect { rounds: Arc::clone(&rounds) };
    let manager = deadpool_postgres::Manager::from_connect(config, connect, Default::default());
    let pool = deadpool_postgres::Pool::builder(manager)
        .max_size(pool_size)
        .build()
        .map_err(|error| error.to_string())?;
    Ok((Worker::new(pool, options).map_err(driver)?, rounds))
}

/// Opens each pool connection over a `RoundSocket`.
struct RecordingConnect {
    rounds: SocketRounds,
}

type Connected = Result<(Client, tokio::task::JoinHandle<()>), tokio_postgres::Error>;

impl deadpool_postgres::Connect for RecordingConnect {
    fn connect(
        &self,
        config: &tokio_postgres::Config,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Connected> + Send + '_>> {
        let config = config.clone();
        Box::pin(async move {
            // With one host and one port, the socket and the driver use the same address.
            let ([tokio_postgres::config::Host::Tcp(host)], [port]) =
                (config.get_hosts(), config.get_ports())
            else {
                panic!("the test database must have one TCP host and one port");
            };
            let address = (host.clone(), *port);
            let stream = loop {
                match tokio::net::TcpStream::connect(address.clone()).await {
                    Ok(stream) => break stream,
                    // The driver has no public error for a socket. So if the socket does not
                    // open, the driver's own connection reports why. If that connection opens,
                    // it closes, and the socket tries again, so the pool gets only recorded
                    // connections.
                    Err(_) => drop(config.connect(NoTls).await?),
                }
            };
            let _ = stream.set_nodelay(true);
            let socket = RoundSocket {
                stream,
                rounds: Arc::clone(&self.rounds),
                open: None,
                received: None,
            };
            let (client, connection) = config.connect_raw(socket, NoTls).await?;
            Ok((client, tokio::spawn(async move { drop(connection.await) })))
        })
    }
}

/// A TCP stream that reads the PostgreSQL messages of the worker's heartbeat rounds. A round starts
/// when the worker writes `ROUND_START`, and it returns at the next idle `ReadyForQuery`.
struct RoundSocket {
    stream: tokio::net::TcpStream,
    rounds: SocketRounds,
    /// The index in `rounds` of the round that this connection has open.
    open: Option<usize>,
    /// The bytes from PostgreSQL that do not yet make a whole message. It is `None` until the
    /// first round starts, so the answers to the startup stay out.
    received: Option<Vec<u8>>,
}

impl RoundSocket {
    /// Reads each whole message in `received`. A message is a type byte, a length that counts
    /// itself, and a body.
    fn read_messages(&mut self) {
        let Some(received) = self.received.as_mut() else { return };
        while received.len() >= 5 {
            let length = u32::from_be_bytes(received[1..5].try_into().unwrap()) as usize;
            if received.len() < 1 + length {
                break;
            }
            let body = &received[5..1 + length];
            if let Some(open) = self.open {
                let mut rounds = self.rounds.lock().unwrap();
                match received[0] {
                    b'D' if carries_busy(body) => rounds[open].busy = true,
                    b'Z' if body == b"I" => {
                        rounds[open].returned = Some(Instant::now());
                        self.open = None;
                    }
                    _ => {}
                }
            }
            received.drain(..1 + length);
        }
    }
}

/// Whether a `DataRow` body has a column with the value `busy`. The body is a column count, then
/// a length and the bytes of each column. A length of -1 is a NULL.
fn carries_busy(row: &[u8]) -> bool {
    let mut columns = row.get(2..).unwrap_or_default();
    while let Some((length, rest)) = columns.split_first_chunk::<4>() {
        let length = usize::try_from(i32::from_be_bytes(*length)).unwrap_or(0);
        if rest.get(..length) == Some(b"busy".as_slice()) {
            return true;
        }
        columns = rest.get(length..).unwrap_or_default();
    }
    false
}

impl tokio::io::AsyncRead for RoundSocket {
    fn poll_read(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let this = self.get_mut();
        let before = buf.filled().len();
        let polled = std::pin::Pin::new(&mut this.stream).poll_read(cx, buf);
        if let Some(received) = this.received.as_mut() {
            received.extend_from_slice(&buf.filled()[before..]);
            this.read_messages();
        }
        polled
    }
}

impl tokio::io::AsyncWrite for RoundSocket {
    fn poll_write(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        let this = self.get_mut();
        if this.open.is_none() && buf.windows(ROUND_START.len()).any(|bytes| bytes == ROUND_START) {
            let mut rounds = this.rounds.lock().unwrap();
            this.open = Some(rounds.len());
            rounds.push(SocketRound { started: Instant::now(), returned: None, busy: false });
            this.received.get_or_insert_with(Vec::new);
        }
        std::pin::Pin::new(&mut this.stream).poll_write(cx, buf)
    }

    fn poll_flush(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.get_mut().stream).poll_flush(cx)
    }

    fn poll_shutdown(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.get_mut().stream).poll_shutdown(cx)
    }
}

/// Replaces one installed function with the fixture's body while `observe` runs. Afterwards it
/// restores the definition PostgreSQL reported and runs the teardown statements, whatever
/// `observe` returned.
async fn with_injected_body<T>(
    client: &Client,
    injection: &Value,
    observe: impl std::future::Future<Output = Checked<T>>,
) -> Checked<T> {
    let original: String = client
        .query_one(
            "SELECT pg_get_functiondef($1::text::regprocedure)",
            &[&text(injection, "function")],
        )
        .await
        .map_err(sql)?
        .get(0);
    let mut setup = Ok(());
    for statement in strings(&injection["setup"]) {
        setup = client.batch_execute(statement).await.map_err(sql);
        if setup.is_err() {
            break;
        }
    }
    let observed = match setup {
        Err(error) => Err(error),
        Ok(()) => {
            let replaced = client
                .batch_execute(&format!(
                    "CREATE OR REPLACE FUNCTION {header} LANGUAGE plpgsql AS $injected$ {body} $injected$",
                    header = text(injection, "header"),
                    body = text(injection, "body"),
                ))
                .await
                .map_err(sql);
            match replaced {
                Ok(()) => observe.await,
                Err(error) => Err(error),
            }
        }
    };
    let restored = client.batch_execute(&original).await.map_err(sql);
    let mut torn_down = Ok(());
    for statement in strings(&injection["teardown"]) {
        if let Err(error) = client.batch_execute(statement).await.map_err(sql) {
            torn_down = torn_down.and(Err(error));
        }
    }
    let observed = observed?;
    restored?;
    torn_down?;
    Ok(observed)
}

async fn attempt_count(client: &Client, task: Uuid) -> Checked<i64> {
    Ok(attempt_outcomes(client, task).await?.len() as i64)
}

async fn move_run_at(client: &Client, task: Uuid, offset: &str) -> Checked {
    let statement = format!(
        "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() + interval '{offset}' \
         WHERE task_id = $1"
    );
    client.execute(&statement, &[&task]).await.map_err(sql).map(drop)
}

/// The injected `schedule_wait_v1` keeps the request of the worker in flight. Meanwhile the runner
/// parks the task on its own connection, so the next heartbeat answers `stale`. Only then does the
/// runner release the `scheduled` answer. The handler must stop at the wait although another
/// outcome won first.
async fn suspension_race(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let task = queue.enqueue(task_type, &json!({}), Default::default()).await.map_err(driver)?;
    let task = task.task_id;
    let worker = worker(database, 4, {
        let mut worker_options = lease_options(fixture);
        worker_options.concurrency = 1;
        worker_options
    })?;
    let (started, mut handler_started) = mpsc::unbounded_channel();
    let runs_after_wait = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&runs_after_wait);
    let wait = text(fixture, "waitName").to_owned();
    let wait_for = millis(fixture, "waitMs");
    worker.handle(task_type, move |_: Value, context: HandlerContext| {
        let (started, counted, wait) = (started.clone(), Arc::clone(&counted), wait.clone());
        async move {
            let _ = started.send(context.cancellation().clone());
            context.sleep(&wait, wait_for).await?;
            counted.fetch_add(1, Ordering::SeqCst);
            Ok(Value::Null)
        }
    });
    let injection = &fixture["injection"];
    let limit = millis(fixture, "cancellationTimeoutMs");
    with_injected_body(&client, injection, async {
        let running = {
            let worker = worker.clone();
            tokio::spawn(async move { worker.run_once().await })
        };
        let observed = async {
            let cancellation = tokio::time::timeout(limit, handler_started.recv())
                .await
                .ok()
                .flatten()
                .ok_or("the handler never started")?;
            eventually_within(limit, "the wait request never reached PostgreSQL", || async {
                let requested: String = client
                    .query_one(text(injection, "requestedQuery"), &[])
                    .await
                    .map_err(sql)?
                    .get(0);
                Ok(requested == "true")
            })
            .await?;
            let committed: String =
                client.query_one(text(injection, "commit"), &[]).await.map_err(sql)?.get(0);
            check(committed == "scheduled", || {
                format!("the wait that the runner commits: {committed}")
            })?;
            tokio::time::timeout(limit, cancellation.cancelled())
                .await
                .map_err(|_| "no stale heartbeat cancelled the handler".to_owned())
        }
        .await;
        // The wait answer reaches the worker only after the stale heartbeat won.
        let released = client.batch_execute(text(injection, "release")).await.map_err(sql);
        observed?;
        released?;
        running.await.map_err(|error| error.to_string())?.map_err(driver)?;
        Ok(())
    })
    .await?;
    let runs = runs_after_wait.load(Ordering::SeqCst) as i64;
    let want = number(fixture, "expectedRunsAfterWait");
    check(runs == want, || format!("the code after the wait ran {runs} times, want {want}"))?;
    assert_state(&client, task, &fixture["expectedState"]).await?;
    let attempts = attempt_count(&client, task).await?;
    let want = number(fixture, "expectedAttempts");
    check(attempts == want, || format!("the task recorded {attempts} attempts, want {want}"))
}

async fn suspension_replay(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let (task_type, following_type) =
        (text(fixture, "taskType"), text(fixture, "followingTaskType"));
    let suspending =
        queue.enqueue(task_type, &Value::Null, Default::default()).await.map_err(driver)?;
    let following =
        queue.enqueue(following_type, &Value::Null, Default::default()).await.map_err(driver)?;
    let (suspending, following) = (suspending.task_id, following.task_id);
    let worker = worker(database, 4, {
        let mut worker_options = options(fixture);
        worker_options.concurrency = 1;
        worker_options
    })?;
    let order = Arc::new(Mutex::new(Vec::new()));
    let (runs, operations) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let checkpoint = text(fixture, "checkpointName").to_owned();
    let wait = text(fixture, "waitName").to_owned();
    let wait_for = millis(fixture, "waitMs");
    let (seen, counted, operated) =
        (Arc::clone(&order), Arc::clone(&runs), Arc::clone(&operations));
    worker.handle(task_type, move |_: Value, context: HandlerContext| {
        let (seen, counted, operated) =
            (Arc::clone(&seen), Arc::clone(&counted), Arc::clone(&operated));
        let (checkpoint, wait) = (checkpoint.clone(), wait.clone());
        async move {
            counted.fetch_add(1, Ordering::SeqCst);
            seen.lock().unwrap().push(format!("suspension:{}", context.task().attempt));
            let prepared: Value = context
                .checkpoint(&checkpoint, || async move {
                    Ok(json!({ "operation": operated.fetch_add(1, Ordering::SeqCst) + 1 }))
                })
                .await?;
            context.sleep(&wait, wait_for).await?;
            Ok(prepared)
        }
    });
    let seen = Arc::clone(&order);
    worker.handle(following_type, move |_: Value, context: HandlerContext| {
        let seen = Arc::clone(&seen);
        async move {
            seen.lock().unwrap().push(format!("following:{}", context.task().attempt));
            Ok(Value::Null)
        }
    });
    run_once(&worker, true).await?;
    move_run_at(&client, suspending, "30 seconds").await?;
    let expected = &fixture["expectedAfterSuspension"];
    assert_state(&client, suspending, &expected["suspension"]).await?;
    assert_state(&client, following, &expected["following"]).await?;
    let attempts = attempt_count(&client, suspending).await?;
    let want = number(fixture, "expectedAttemptsAfterSuspension");
    check(attempts == want, || format!("{attempts} attempts after suspension, want {want}"))?;
    // The suspension released the only slot, so the next pass runs the following task.
    run_once(&worker, true).await?;
    let expected = &fixture["expectedAfterSlotRelease"];
    assert_state(&client, suspending, &expected["suspension"]).await?;
    assert_state(&client, following, &expected["following"]).await?;
    move_run_at(&client, suspending, "-1 millisecond").await?;
    run_once(&worker, true).await?;
    let expected = &fixture["expectedAfterReplay"];
    assert_state(&client, suspending, &expected["suspension"]).await?;
    assert_state(&client, following, &expected["following"]).await?;
    let order = order.lock().unwrap().clone();
    let want = strings(&fixture["expectedHandlerOrder"]);
    check(order == want, || format!("handler order {order:?}, want {want:?}"))?;
    let runs = runs.load(Ordering::SeqCst) as i64;
    let want = number(fixture, "expectedHandlerRuns");
    check(runs == want, || format!("{runs} handler runs, want {want}"))?;
    let operations = operations.load(Ordering::SeqCst) as i64;
    let want = number(fixture, "expectedCheckpointOperations");
    check(operations == want, || format!("{operations} checkpoint operations, want {want}"))?;
    let attempts = attempt_count(&client, suspending).await?;
    let want = number(fixture, "expectedAttemptsAfterReplay");
    check(attempts == want, || format!("{attempts} attempts after replay, want {want}"))
}

/// Tries every portable durable write after the lease is lost and names those it rejected.
async fn late_writes(context: &HandlerContext) -> Vec<&'static str> {
    let lost = |error: &Error| matches!(error, Error::LeaseLost { .. });
    let child = || workhorse::ChildTaskRequest::new("too-late", "protocol.child", &Value::Null);
    let late = json!({ "late": true });
    let checkpoint = context.checkpoint("too-late", || async { Ok(json!({ "late": true })) }).await;
    let writes = [
        (
            "checkpoint",
            checkpoint.err().and_then(|error| error.name).as_deref() == Some("LeaseLostError"),
        ),
        (
            "sleep",
            context.sleep("too-late", Duration::from_millis(1)).await.is_err_and(|e| lost(&e)),
        ),
        (
            "sleepUntil",
            context
                .sleep_until("too-late-until", chrono::Utc::now())
                .await
                .is_err_and(|e| lost(&e)),
        ),
        (
            "waitForSignal",
            context.wait_for_signal::<Value>("too-late", None).await.is_err_and(|e| lost(&e)),
        ),
        (
            "waitForHuman",
            context
                .wait_for_human::<_, Value>("too-late", &late, None)
                .await
                .is_err_and(|e| lost(&e)),
        ),
        (
            "runChild",
            context
                .run_child::<_, Value>(
                    "too-late",
                    "protocol.child",
                    &Value::Null,
                    Default::default(),
                )
                .await
                .is_err_and(|e| lost(&e)),
        ),
        (
            "runChildren",
            context.run_children(vec![child().unwrap()]).await.is_err_and(|e| lost(&e)),
        ),
    ];
    writes.into_iter().filter(|(_, rejected)| *rejected).map(|(name, _)| name).collect()
}

async fn lease_loss(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let queue = queue(database, fixture).await?;
    let task_type = text(fixture, "taskType");
    let mut options = EnqueueOptions::default();
    options.max_attempts =
        i32::try_from(number(fixture, "maxAttempts")).map_err(|e| e.to_string())?;
    options.retry_policy = json!({ "type": "fixed", "delayMs": 0 }).as_object().cloned();
    let task = queue.enqueue(task_type, &Value::Null, options).await.map_err(driver)?.task_id;
    let worker = worker(database, 4, lease_options(fixture))?;
    let (started, mut handler_started) = mpsc::unbounded_channel();
    let (report, mut reported) = mpsc::unbounded_channel();
    worker.handle(task_type, move |_: Value, context: HandlerContext| {
        let (started, report) = (started.clone(), report.clone());
        async move {
            let _ = started.send(());
            context.cancellation().cancelled().await;
            let reason = context.cancellation().reason();
            let _ = report.send((reason, late_writes(&context).await));
            Ok(json!({ "mustNotSettle": true }))
        }
    });
    let running = {
        let worker = worker.clone();
        tokio::spawn(async move { worker.run_once().await })
    };
    handler_started.recv().await.ok_or("the handler never started")?;
    let row = client
        .query_one("SELECT fence_token FROM workhorse.task_runtime WHERE task_id = $1", &[&task])
        .await
        .map_err(sql)?;
    let stale_fence: i64 = row.get(0);
    // One implicit transaction holds the row lock, so no heartbeat renews between the two.
    client
        .batch_execute(&format!(
            "UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() - interval '1 millisecond' \
               WHERE task_id = '{task}';
             SELECT * FROM workhorse.recover_expired_telemetry_v1(100, NULL);"
        ))
        .await
        .map_err(sql)?;
    let processed = running.await.map_err(|error| error.to_string())?.map_err(driver)?;
    check(processed, || "run_once() processed nothing".into())?;
    let (reason, rejected) = reported.recv().await.ok_or("the handler never reported")?;
    check(reason == Some(CancelReason::LeaseLost), || format!("cancellation reason {reason:?}"))?;
    let want = strings(&fixture["portableRejectedWrites"]);
    check(rejected == want, || format!("rejected writes {rejected:?}, want {want:?}"))?;
    assert_state(&client, task, &fixture["expectedState"]).await?;
    assert_outcomes(&client, task, &[text(fixture, "expectedAttemptOutcome")]).await?;
    let worker_id = format!("rust-{}", text(fixture, "id"));
    let accepted: bool = client
        .query_one(
            "SELECT workhorse.complete_v1($1, $2, $3, $4)",
            &[&task, &worker_id, &stale_fence, &json!({ "stale": true })],
        )
        .await
        .map_err(sql)?
        .get(0);
    check(!accepted, || "PostgreSQL accepted settlement under the stale fence".into())
}

/// The handler changes its task in PostgreSQL and returns at once, so PostgreSQL refuses the
/// completion write. Each case checks how the single run settles the cause of that refusal.
async fn refused_completion(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let admin = Admin::connect(database.url()).await.map_err(driver)?;
    let task_type = text(fixture, "taskType");
    for case in fixture["cases"].as_array().ok_or("the fixture declares no cases")? {
        let cause = text(case, "cause").to_owned();
        refused_completion_case(database, &client, &admin, fixture, task_type, &cause, case)
            .await
            .map_err(|error| format!("{cause}: {error}"))?;
    }
    Ok(())
}

async fn refused_completion_case(
    database: &ScratchDatabase,
    client: &Client,
    admin: &Admin<Client>,
    fixture: &Value,
    task_type: &str,
    cause: &str,
    case: &Value,
) -> Checked {
    let queue_name = format!("{}-{cause}", queue_name(fixture));
    let queue = Arc::new(Queue::connect(database.url(), &queue_name).await.map_err(driver)?);
    // The enqueued boundaries are far away, so the worker's own timers cannot reach them.
    let mut options = EnqueueOptions::default();
    options.max_attempts = 1;
    options.deadline = Some(chrono::Utc::now() + chrono::Duration::hours(1));
    options.execution_timeout_ms = Some(3_600_000);
    let task = queue.enqueue(task_type, &json!({}), options).await.map_err(driver)?.task_id;
    let worker = worker(database, 4, {
        let mut worker_options = lease_options(fixture);
        worker_options.queues = vec![queue_name.clone()];
        worker_options.worker_name = Some(format!("rust-{}-{cause}", text(fixture, "id")));
        // With an interval of one hour, only the tick before the claim runs. A later tick
        // could settle the changed boundary before the completion write.
        worker_options.maintenance_interval = Duration::from_secs(3600);
        worker_options
    })?;
    let statement = match cause {
        "deadline" | "attempt-timeout" => {
            let column = if cause == "deadline" { "deadline_at" } else { "attempt_timeout_at" };
            Some(format!(
                "UPDATE workhorse.task_runtime SET {column} = clock_timestamp() - interval '1 second'
                  WHERE task_id = $1"
            ))
        }
        "moved-fence" => Some(
            "UPDATE workhorse.task_runtime
                SET fence_token = fence_token + 1,
                    deadline_at = clock_timestamp() - interval '1 second'
              WHERE task_id = $1"
                .to_owned(),
        ),
        "cancellation" => None,
        other => return Err(format!("the Rust runner does not know cause {other}")),
    };
    let handled = Arc::new(AtomicUsize::new(0));
    let cancel_status = Arc::new(Mutex::new(None));
    let url = database.url().to_owned();
    {
        let (handled, cancel_status, queue) =
            (Arc::clone(&handled), Arc::clone(&cancel_status), Arc::clone(&queue));
        worker.handle(task_type, move |_: Value, context: HandlerContext| {
            let (handled, cancel_status, queue) =
                (Arc::clone(&handled), Arc::clone(&cancel_status), Arc::clone(&queue));
            let (url, statement) = (url.clone(), statement.clone());
            async move {
                handled.fetch_add(1, Ordering::SeqCst);
                let id = context.task().id;
                match statement {
                    Some(statement) => {
                        let (client, connection) = tokio_postgres::connect(&url, NoTls).await?;
                        tokio::spawn(connection);
                        client.execute(&statement, &[&id]).await?;
                    }
                    None => {
                        let cancel = queue.cancel(id, Some("rust-runtime-fixture"), None).await?;
                        *cancel_status.lock().unwrap() = Some(cancel.status);
                    }
                }
                Ok(json!({ "late": true }))
            }
        });
    }
    run_once(&worker, true).await?;
    let handled = handled.load(Ordering::SeqCst);
    check(handled == 1, || format!("the handler ran {handled} times, want 1"))?;
    if cause == "cancellation" {
        let status = *cancel_status.lock().unwrap();
        check(status == Some(CancelStatus::CancelRequested), || {
            format!("cancel returned {status:?}, want CancelRequested")
        })?;
    }
    // The attempt settled its cause before the run returned, without a maintenance pass.
    assert_state(client, task, &case["expectedState"]).await?;
    let snapshot = admin
        .get_task(task)
        .await
        .map_err(driver)?
        .ok_or_else(|| format!("task {task} is gone"))?;
    check(snapshot.result.as_ref().is_none_or(Value::is_null), || {
        format!("task {task} stored the refused result {:?}", snapshot.result)
    })?;
    assert_outcomes(client, task, &strings(&case["expectedAttemptOutcomes"])).await
}

async fn maintenance_phase_error(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    let injection = &fixture["injection"];
    let original = inject_failure(&client, injection).await?;
    let observed = async {
        // tick_v1 catches a phase failure and returns it as data, so a raising promote_v1 models a
        // lock timeout inside the promote phase.
        let phase = text(fixture, "expectedPhase");
        let row = client
            .query_one("SELECT error::text FROM workhorse.tick_v1() WHERE phase = $1", &[&phase])
            .await
            .map_err(sql)?;
        let error: Option<String> = row.get(0);
        let message = text(injection, "message");
        check(error.as_deref().is_some_and(|error| error.contains(message)), || {
            format!("the {phase} phase reported {error:?}")
        })?;
        let queue = queue(database, fixture).await?;
        let task_type = text(fixture, "taskType");
        let task =
            queue.enqueue(task_type, &Value::Null, Default::default()).await.map_err(driver)?;
        let worker = worker(database, 4, {
            let mut worker_options = options(fixture);
            worker_options.maintenance_interval = Duration::from_millis(100);
            worker_options
        })?;
        worker.handle(task_type, |_: Value, _| async { Ok(Value::Null) });
        // The failing phase runs on this pass, and the pass still claims and settles the task.
        run_once(&worker, true).await?;
        assert_state(&client, task.task_id, &fixture["expectedState"]).await
    }
    .await;
    client.batch_execute(&original).await.map_err(sql)?;
    observed
}

/// A plain handler error with a cause, for the `wrapped-checkpoint` conflict case.
#[derive(Debug)]
struct WrappedError(Error);

impl std::fmt::Display for WrappedError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("handler")
    }
}

impl std::error::Error for WrappedError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}

async fn replay_conflict(database: &ScratchDatabase, fixture: &Value) -> Checked {
    let client = database.connect().await;
    for entry in fixture["cases"].as_array().unwrap() {
        let queue_name = format!("{}-{}", queue_name(fixture), text(entry, "errorKind"));
        let queue = Queue::connect(database.url(), &queue_name).await.map_err(driver)?;
        let task_type = text(fixture, "taskType");
        let task = queue
            .enqueue(task_type, &json!({}), {
                let mut enqueue_options = EnqueueOptions::default();
                enqueue_options.max_attempts = number(fixture, "maxAttempts") as i32;
                enqueue_options
            })
            .await
            .map_err(driver)?
            .task_id;
        if entry["redactErrorDetails"] == true {
            client
                .execute(
                    "UPDATE workhorse.task SET payload_redact_keys = ARRAY['secret'] WHERE id=$1",
                    &[&task],
                )
                .await
                .map_err(sql)?;
        }
        let delay_calls = Arc::new(AtomicUsize::new(0));
        let calls = Arc::clone(&delay_calls);
        let subject = worker(database, 4, {
            let mut worker_options = options(fixture);
            worker_options.queues = vec![queue_name];
            worker_options.retry_delay = Some(Arc::new(move |_, _| {
                calls.fetch_add(1, Ordering::SeqCst);
                Some(Duration::from_secs(60))
            }));
            worker_options
        })?;
        let kind = text(entry, "errorKind").to_owned();
        subject.handle(task_type, move |_: Value, context: HandlerContext| {
            let kind = kind.clone();
            async move {
                if kind == "checkpoint-input" {
                    // The second call replays the saved checkpoint with another input, so the SDK
                    // returns its own input conflict.
                    let saved = || async { Ok(json!({ "saved": true })) };
                    let _: Value = context
                        .checkpoint_with_input("saved", &json!({ "version": 1 }), saved)
                        .await?;
                    let _: Value = context
                        .checkpoint_with_input("saved", &json!({ "version": 2 }), saved)
                        .await?;
                    return Err(HandlerError::new("the second checkpoint did not conflict"));
                }
                let operation = match kind.as_str() {
                    "checkpoint" | "wrapped-checkpoint" => workhorse::Operation::Checkpoint,
                    "wait" => workhorse::Operation::Sleep,
                    "child" | "redacted-child" | "child-limit" => workhorse::Operation::RunChild,
                    "child-set" => workhorse::Operation::RunChildren,
                    "human" => workhorse::Operation::WaitForHuman,
                    _ => workhorse::Operation::WaitForSignal,
                };
                let error = match kind.as_str() {
                    "transient" => HandlerError::new("transient"),
                    "child-limit" => {
                        Error::LimitExceeded { operation, name: "saved".into() }.into()
                    }
                    "child-result-limit" => {
                        Error::ChildResultLimitExceeded { result_bytes: 2048, limit_bytes: 1024 }
                            .into()
                    }
                    "signal-wait" => {
                        Error::AlreadyWaiting { operation, name: "saved".into() }.into()
                    }
                    "wrapped-checkpoint" => {
                        WrappedError(Error::Conflict { operation, name: "saved".into() }).into()
                    }
                    _ => Error::Conflict { operation, name: "saved".into() }.into(),
                };
                Err::<Value, _>(error)
            }
        });
        run_once(&subject, true).await?;
        let actual = task_state(&client, task).await?;
        let expected = (
            text(entry, "expectedState").to_owned(),
            number(entry, "expectedAttempt") as i32,
            text(&entry["expectedErrorNames"], "rust").to_owned(),
        );
        check(actual == expected, || format!("conflict state {actual:?}, want {expected:?}"))?;
        let terminal = entry["expectedState"] == "failed";
        check(delay_calls.load(Ordering::SeqCst) == if terminal { 0 } else { 1 }, || {
            "retry callback called for a terminal conflict".into()
        })?;
        let rows = client
            .query("SELECT outcome FROM workhorse.attempt_history WHERE task_id=$1", &[&task])
            .await
            .map_err(sql)?;
        let outcomes: Vec<String> = rows.iter().map(|row| row.get(0)).collect();
        check(outcomes == vec![if terminal { "failed" } else { "retry" }], || {
            format!("attempt outcomes {outcomes:?}")
        })?;
    }
    Ok(())
}
