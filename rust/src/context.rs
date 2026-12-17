//! The durable handler context: fenced checkpoints, progress and suspension over PostgreSQL.
//!
//! PostgreSQL owns replay, idempotency and settlement. The context issues one protocol call per
//! durable operation and shares an in-flight call among concurrent callers of the same name.
use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use chrono::{DateTime, Utc};
use serde::de::DeserializeOwned;
use serde::{ser, Serialize};
use serde_json::Value;
use tokio::sync::{watch, OnceCell};
use tokio_postgres::Row;
use tokio_util::sync::CancellationToken as ProtectionSignal;

use crate::checkpoint_input::checkpoint_input_fingerprint;
use crate::enqueue::EnqueueClient;
use crate::fenced_write::fenced_rows;
use crate::queue::exactly_one;
use crate::queue::Rows as _;
use crate::sql_catalogue_generated as sql;
use crate::stdout_log::WorkerLog;
use crate::task_groups::{TaskGroupContext, TaskGroupLink};
use crate::{CancelReason, CancellationToken, ClaimedTask, Error, HandlerError, Operation};

mod permit;
mod retry;
pub use permit::CheckpointPermit;
pub use retry::{CompensationRegistration, CompensationStatus, CompensationTask};

/// The fenced task, its cancellation and its durable operations for one handler invocation.
///
/// It clones cheaply, so a handler can move it into spawned futures.
#[derive(Clone)]
pub struct HandlerContext {
    inner: Arc<Durable>,
}

struct Durable {
    task: Arc<ClaimedTask>,
    cancellation: CancellationToken,
    pool: deadpool_postgres::Pool,
    /// The longest wait of a checkout for a context statement (ADR 0071, rule 8).
    checkout: std::time::Duration,
    worker_id: String,
    /// The sink of the worker. Each record of a durable call is a worker record (ADR 0131).
    log: WorkerLog,
    suspended: AtomicBool,
    continued: AtomicBool,
    calls: InFlight<Error>,
    checkpoints: InFlight<HandlerError>,
    compensation_inputs: Mutex<HashMap<String, String>>,
    permits: permit::Gate,
    task_group: OnceCell<Option<TaskGroupLink>>,
    /// Prepares the requests a member task adds to its group, with this invocation's contracts.
    group_enqueue: EnqueueClient,
}

impl fmt::Debug for HandlerContext {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("HandlerContext")
            .field("task", &self.inner.task.id)
            .field("cancellation", &self.inner.cancellation)
            .finish_non_exhaustive()
    }
}

impl HandlerContext {
    pub(crate) fn new(
        task: Arc<ClaimedTask>,
        cancellation: CancellationToken,
        pool: deadpool_postgres::Pool,
        checkout: std::time::Duration,
        worker_id: String,
        log: WorkerLog,
    ) -> Self {
        // A task group add with no queue goes to the queue of the member task that adds it.
        let group_enqueue = EnqueueClient::new(task.queue.as_str());
        let inner = Durable {
            task,
            cancellation,
            pool,
            checkout,
            worker_id,
            log,
            suspended: AtomicBool::new(false),
            continued: AtomicBool::new(false),
            calls: InFlight::default(),
            checkpoints: InFlight::new(inputs_agree),
            compensation_inputs: Mutex::default(),
            permits: permit::Gate::default(),
            task_group: OnceCell::new(),
            group_enqueue,
        };
        Self { inner: Arc::new(inner) }
    }

    pub fn task(&self) -> &ClaimedTask {
        &self.inner.task
    }

    pub fn cancellation(&self) -> &CancellationToken {
        &self.inner.cancellation
    }

    /// The pool that the statements of the context go through. A checkout waits for the bound of
    /// the worker at most, so a full pool cannot hold a context statement without a deadline.
    pub(crate) fn pool(&self) -> crate::queue::BoundedPool<'_> {
        crate::queue::BoundedPool::new(&self.inner.pool, self.inner.checkout)
    }

    pub(crate) fn worker_id(&self) -> &str {
        &self.inner.worker_id
    }

    /// The sink of the worker that runs this invocation.
    pub(crate) fn log(&self) -> &WorkerLog {
        &self.inner.log
    }

    /// The task group of this task, read at most once per invocation.
    pub(crate) fn task_group_link(&self) -> &OnceCell<Option<TaskGroupLink>> {
        &self.inner.task_group
    }

    pub(crate) fn group_enqueue(&self) -> &EnqueueClient {
        &self.inner.group_enqueue
    }

    /// Whether a durable call suspended the task, which PostgreSQL has then already settled.
    pub(crate) fn suspended(&self) -> bool {
        self.inner.suspended.load(Ordering::Acquire)
    }

    /// Returns the stored value for `name`, or runs `op` once and saves its result immutably.
    pub async fn checkpoint<T, F, Fut>(&self, name: &str, op: F) -> Result<T, HandlerError>
    where
        T: Serialize + DeserializeOwned,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, HandlerError>>,
    {
        self.fast_tier_guard("checkpoints").map_err(named)?;
        validate_name(name, "checkpoint")?;
        self.shared_checkpoint(name, None, None, op).await
    }

    /// As [`HandlerContext::checkpoint`], and also stores the fingerprint of `input` with the
    /// result (ADR 0098).
    ///
    /// If the stored checkpoint, or an overlapping call with the same name, has the fingerprint of
    /// a different input, the call fails with [`Error::CheckpointInputConflict`] and `op` does not
    /// run. A stored checkpoint or a call without an input is not compared.
    /// [`checkpoint_input_fingerprint`] computes the fingerprint.
    pub async fn checkpoint_with_input<T, I, F, Fut>(
        &self,
        name: &str,
        input: &I,
        op: F,
    ) -> Result<T, HandlerError>
    where
        T: Serialize + DeserializeOwned,
        I: Serialize + ?Sized,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, HandlerError>>,
    {
        self.fast_tier_guard("checkpoints").map_err(named)?;
        validate_name(name, "checkpoint")?;
        let fingerprint = checkpoint_input_fingerprint(input)?;
        self.shared_checkpoint(name, Some(fingerprint), None, op).await
    }

    async fn shared_checkpoint<T, F, Fut>(
        &self,
        name: &str,
        fingerprint: Option<String>,
        permit: Option<CheckpointPermit>,
        op: F,
    ) -> Result<T, HandlerError>
    where
        T: Serialize + DeserializeOwned,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, HandlerError>>,
    {
        // An overlapping call with one name joins the call in flight if their inputs agree.
        let request = fingerprint.clone().unwrap_or_default();
        if let Some(registered) =
            self.inner.compensation_inputs.lock().unwrap_or_else(PoisonError::into_inner).get(name)
        {
            if registered != &request {
                return Err(self.input_conflict(name, registered, &request));
            }
        }
        let value = loop {
            if permit.is_some() {
                self.check_permit()?;
            }
            match self.inner.checkpoints.join(name, &request, permit.is_some()) {
                Err(stored) => return Err(self.input_conflict(name, &stored, &request)),
                Ok(Role::Drive(entry)) => {
                    let result = match permit {
                        Some(permit) => {
                            self.run_permitted(entry.clone(), fingerprint, permit, op).await
                        }
                        None => self.run_checkpoint(name, fingerprint.as_deref(), op).await,
                    };
                    entry.sender.send_replace(Some(share(&result)));
                    break result?;
                }
                Ok(Role::Wait(mut receiver, protected)) => {
                    let stopped = async {
                        self.permit_stopped().await;
                        protected.cancelled().await;
                    };
                    let outcome = tokio::select! {
                        outcome = receiver.wait_for(Option::is_some) => outcome,
                        () = stopped => return Err(self.check_permit().expect_err("activation stopped")),
                    };
                    if protected.is_cancelled() {
                        self.check_permit()?;
                        if outcome.is_err() {
                            return Err(HandlerError::new("Checkpoint initiator was dropped"));
                        }
                    }
                    if let Ok(result) = outcome {
                        break share(result.as_ref().expect("waited for an outcome"))?;
                    }
                }
            }
        };
        serde_json::from_value(value).map_err(HandlerError::from)
    }

    async fn run_checkpoint<T, F, Fut>(
        &self,
        name: &str,
        fingerprint: Option<&str>,
        op: F,
    ) -> Result<Value, HandlerError>
    where
        T: Serialize,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, HandlerError>>,
    {
        self.check(Operation::Checkpoint).map_err(named)?;
        let task = &self.inner.task;
        let rows = self.pool().rows(sql::GET_CHECKPOINT, &[&task.id, &name]).await?;
        if let [row] = rows.as_slice() {
            let stored = row.try_get::<_, Option<String>>("input_fingerprint")?;
            if let (Some(stored), Some(requested)) = (stored.as_deref(), fingerprint) {
                if !inputs_agree(stored, requested) {
                    return Err(self.input_conflict(name, stored, requested));
                }
            }
            return Ok(row.try_get::<_, Value>("checkpoint_value")?);
        }
        if self.permit_stale() {
            return Err(self.stale_permit());
        }
        let value = finite_json(&op().await?, "Checkpoint")?;
        self.save_checkpoint(name, fingerprint, value, false).await
    }

    async fn save_checkpoint(
        &self,
        name: &str,
        fingerprint: Option<&str>,
        value: Value,
        guarded: bool,
    ) -> Result<Value, HandlerError> {
        let task = &self.inner.task;
        let params: [&(dyn tokio_postgres::types::ToSql + Sync); 3] = [&name, &value, &fingerprint];
        let pool = if guarded { self.pool().require_autocommit() } else { self.pool() };
        let row =
            self.call_on(pool, sql::SAVE_CHECKPOINT_V3, "save_checkpoint_v3", &params).await?;
        match status(&row)?.as_str() {
            status @ ("saved" | "existing") => {
                crate::stdout_log::worker_log!(
                    self.inner.log,
                    debug,
                    "workhorse.task.checkpoint_saved",
                    "Task checkpoint persisted",
                    workhorse.task.id = %task.id,
                    workhorse.queue.name = %task.queue,
                    workhorse.task.type = %task.task_type,
                    workhorse.task.attempt = task.attempt,
                    workhorse.checkpoint.name = name,
                    workhorse.checkpoint.status = status,
                    workhorse.worker.id = %self.inner.worker_id
                );
                Ok(row.try_get::<_, Value>("checkpoint_value")?)
            }
            "value_too_large" => Err(HandlerError::from(Error::CheckpointValueSizeLimit {
                task_id: task.id,
                name: name.to_owned(),
                actual_bytes: row
                    .try_get::<_, Option<i32>>("value_bytes")?
                    .unwrap_or_default()
                    .into(),
                max_bytes: row.try_get::<_, Option<i32>>("max_bytes")?.unwrap_or_default().into(),
            })),
            "input_conflict" => {
                let stored = row.try_get::<_, Option<String>>("input_fingerprint")?;
                let stored = stored.unwrap_or_default();
                Err(self.input_conflict(name, &stored, fingerprint.unwrap_or_default()))
            }
            "stale" if guarded => Err(self.stale_permit()),
            other => Err(named(self.refusal(Operation::Checkpoint, name, other))),
        }
    }

    fn input_conflict(&self, name: &str, stored: &str, requested: &str) -> HandlerError {
        HandlerError::from(Error::CheckpointInputConflict {
            task_id: self.inner.task.id,
            name: name.to_owned(),
            stored_fingerprint: stored.to_owned(),
            requested_fingerprint: requested.to_owned(),
        })
    }

    pub(crate) fn continued(&self) -> bool {
        self.inner.continued.load(Ordering::Acquire)
    }

    pub async fn continue_as_new<T: Serialize>(&self, payload: &T) -> Result<(), Error> {
        self.fast_tier_guard("continuation")?;
        let value = finite_json(payload, "Payload")?;
        self.continue_with_gate(value).await
    }

    /// Empties the named budget and returns the instant when it starts to refill. If the budget
    /// has no rate limit or does not exist, the call returns `None`. The task need not use this budget.
    /// The name must be 1 through 256 UTF-8 bytes without NUL. The delay must round half up to
    /// 1 through 86,400,000 milliseconds.
    pub async fn cooldown(
        &self,
        budget_name: &str,
        delay: Duration,
    ) -> Result<Option<DateTime<Utc>>, Error> {
        self.fast_tier_guard("cooldown")?;
        if !(1..=256).contains(&budget_name.len()) || budget_name.contains('\0') {
            return Err(Error::invalid(
                "budget_name must be 1 through 256 UTF-8 bytes without NUL",
            ));
        }
        let delay_ms = cooldown_millis(delay)?;
        self.check(Operation::Cooldown)?;
        let row = self.call(sql::COOLDOWN_V1, "cooldown_v1", &[&budget_name, &delay_ms]).await?;
        match status(&row)?.as_str() {
            "applied" => Ok(Some(row.try_get("cooldown_until")?)),
            "not_configured" => Ok(None),
            other => Err(self.refusal(Operation::Cooldown, budget_name, other)),
        }
    }

    /// The task's latest progress, or `None` when no attempt has reported any.
    pub async fn get_progress<T: DeserializeOwned>(&self) -> Result<Option<T>, Error> {
        let rows = self.pool().rows(sql::LIST_PROGRESS, &[&self.inner.task.id]).await?;
        match rows.as_slice() {
            [] => Ok(None),
            [row] => Ok(Some(serde_json::from_value(row.try_get("progress_value")?)?)),
            _ => Err(Error::invalid("workhorse.task_progress returned more than one row")),
        }
    }

    /// Replaces the task's latest progress under this handler's fenced lease.
    pub async fn set_progress<T: Serialize>(&self, progress: &T) -> Result<(), Error> {
        self.fast_tier_guard("progress")?;
        let value = finite_json(progress, "Progress")?;
        self.check(Operation::Progress)?;
        let row = self.call(sql::UPDATE_PROGRESS_V1, "update_progress_v1", &[&value]).await?;
        match status(&row)?.as_str() {
            status @ ("updated" | "unchanged") => {
                let task = &self.inner.task;
                crate::stdout_log::worker_log!(
                    self.inner.log,
                    debug,
                    "workhorse.task.progress_updated",
                    "Task progress persisted",
                    workhorse.task.id = %task.id,
                    workhorse.queue.name = %task.queue,
                    workhorse.task.type = %task.task_type,
                    workhorse.task.attempt = task.attempt,
                    workhorse.progress.status = status,
                    workhorse.worker.id = %self.inner.worker_id
                );
                Ok(())
            }
            "rate_limited" => {
                let retry_after = row
                    .try_get::<_, Option<String>>("retry_after_ms")?
                    .and_then(|text| text.parse::<u64>().ok())
                    .ok_or_else(|| Error::invalid("rate limited progress has no retry delay"))?;
                Err(Error::ProgressRateLimited { retry_after: Duration::from_millis(retry_after) })
            }
            other => Err(self.refusal(Operation::Progress, "progress", other)),
        }
    }

    /// Refuses durable execution state on a fast-tier task before any round trip.
    ///
    /// A fast-tier task has no checkpoints, progress, waits or children (ADR 0077). Refusing
    /// locally fails the attempt with a clear error instead of a PostgreSQL refusal.
    pub(crate) fn fast_tier_guard(&self, feature: &str) -> Result<(), Error> {
        let task = &self.inner.task;
        if !task.fast_tier {
            return Ok(());
        }
        Err(Error::FastTierUnsupported {
            queue: task.queue.clone(),
            feature: feature.into(),
            ordinal: None,
        })
    }

    /// Fails fast once the handler no longer owns its task.
    pub(crate) fn check(&self, operation: Operation) -> Result<(), Error> {
        if self.suspended() {
            return Err(Error::Suspended);
        }
        match self.inner.cancellation.reason() {
            Some(CancelReason::LeaseLost) => {
                Err(Error::LeaseLost { task_id: self.inner.task.id, operation })
            }
            Some(reason) => Err(Error::Cancelled(reason)),
            None => Ok(()),
        }
    }

    /// Records that PostgreSQL suspended the task and stops the handler.
    pub(crate) fn suspend(&self) -> Error {
        self.inner.suspended.store(true, Ordering::Release);
        self.inner.cancellation.cancel(CancelReason::Suspended);
        Error::Suspended
    }

    /// Runs one fenced protocol call, prefixed with the task, worker and fence.
    pub(crate) async fn call(
        &self,
        statement: &str,
        function: &str,
        params: &[&(dyn tokio_postgres::types::ToSql + Sync)],
    ) -> Result<Row, Error> {
        self.call_on(self.pool(), statement, function, params).await
    }

    async fn call_on(
        &self,
        pool: crate::queue::BoundedPool<'_>,
        statement: &str,
        function: &str,
        params: &[&(dyn tokio_postgres::types::ToSql + Sync)],
    ) -> Result<Row, Error> {
        let task = &self.inner.task;
        let mut all: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
            vec![&task.id, &self.inner.worker_id, &task.fence_token];
        all.extend_from_slice(params);
        let mut rows = fenced_rows(&pool, statement, &all).await?;
        exactly_one(&rows, function)?;
        Ok(rows.remove(0))
    }

    /// Maps a refusal status shared by every durable call to its error.
    pub(crate) fn refusal(&self, operation: Operation, name: &str, status: &str) -> Error {
        let name = name.to_owned();
        match status {
            "stale" => Error::LeaseLost { task_id: self.inner.task.id, operation },
            "conflict" => Error::Conflict { operation, name },
            "limit_exceeded" => Error::LimitExceeded { operation, name },
            "already_waiting" => Error::AlreadyWaiting { operation, name },
            "input_conflict" | "policy_conflict" | "in_flight" | "not_started" | "exhausted"
            | "unsupported" | "full" | "invalid" | "unavailable" | "out_of_order"
            | "not_delivered"
                if matches!(
                    operation,
                    Operation::RetryCheckpoint
                        | Operation::RegisterCompensation
                        | Operation::PublishTaskState
                        | Operation::ReceiveUpdate
                        | Operation::AcknowledgeUpdate
                ) =>
            {
                Error::DurableRefusal { operation, name, status: status.into() }
            }
            _ => Error::UnexpectedStatus { operation, status: status.to_owned() },
        }
    }

    /// Shares one in-flight call among concurrent callers of the same key and request.
    pub(crate) async fn shared<F, Fut>(
        &self,
        operation: Operation,
        key: &str,
        request: String,
        drive: F,
    ) -> Result<Value, Error>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Value, Error>>,
    {
        let name = key.split_once(':').map_or(key, |(_, name)| name);
        // A task can have only one unnamed child set.
        let conflict = |_: &str| match operation {
            Operation::RunChildren if key == "children" => second_child_set_limit(),
            _ => Error::Conflict { operation, name: name.to_owned() },
        };
        self.inner.calls.run(key, request, conflict, drive).await
    }
}

/// A batch member's context: its task, cancellation, checkpoints and progress, but no suspension.
#[derive(Clone, Debug)]
pub struct BatchHandlerContext(HandlerContext);

impl BatchHandlerContext {
    pub(crate) fn new(context: HandlerContext) -> Self {
        Self(context)
    }

    pub fn task(&self) -> &ClaimedTask {
        self.0.task()
    }

    pub fn cancellation(&self) -> &CancellationToken {
        self.0.cancellation()
    }

    /// See [`HandlerContext::checkpoint`].
    pub async fn checkpoint<T, F, Fut>(&self, name: &str, op: F) -> Result<T, HandlerError>
    where
        T: Serialize + DeserializeOwned,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, HandlerError>>,
    {
        self.0.checkpoint(name, op).await
    }

    /// See [`HandlerContext::checkpoint_with_input`].
    pub async fn checkpoint_with_input<T, I, F, Fut>(
        &self,
        name: &str,
        input: &I,
        op: F,
    ) -> Result<T, HandlerError>
    where
        T: Serialize + DeserializeOwned,
        I: Serialize + ?Sized,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, HandlerError>>,
    {
        self.0.checkpoint_with_input(name, input, op).await
    }

    /// See [`HandlerContext::cooldown`]. Uses this member's lease.
    pub async fn cooldown(
        &self,
        budget_name: &str,
        delay: Duration,
    ) -> Result<Option<DateTime<Utc>>, Error> {
        self.0.cooldown(budget_name, delay).await
    }

    /// See [`HandlerContext::get_progress`].
    pub async fn get_progress<T: DeserializeOwned>(&self) -> Result<Option<T>, Error> {
        self.0.get_progress().await
    }

    /// See [`HandlerContext::set_progress`].
    pub async fn set_progress<T: Serialize>(&self, progress: &T) -> Result<(), Error> {
        self.0.set_progress(progress).await
    }

    /// See [`HandlerContext::task_group`]. A task group add does not suspend, so a batch member
    /// can read its group and add tasks to it.
    pub fn task_group(&self) -> TaskGroupContext<'_> {
        self.0.task_group()
    }
}

/// Keeps a lost lease and a fast-tier refusal recognisable once a checkpoint error becomes a
/// [`HandlerError`].
fn named(error: Error) -> HandlerError {
    match error {
        Error::LeaseLost { .. } => {
            let mut failure = HandlerError::from(error);
            failure.name = Some("LeaseLostError".into());
            failure
        }
        Error::FastTierUnsupported { .. } => {
            HandlerError::named("FastTierUnsupportedError", error.to_string())
        }
        other => other.into(),
    }
}

/// Encodes a value to `serde_json::Value` in a single pass, refusing `NaN` and the infinities at
/// any depth.
///
/// `serde_json` encodes a non-finite float as `null`, so a value typed as a number would read
/// back as `null` and fail to decode on every replay.
pub(crate) fn finite_json<T: Serialize + ?Sized>(value: &T, label: &str) -> Result<Value, Error> {
    value.serialize(FiniteValueSerializer).map_err(|error| match error {
        FiniteError::NonFinite => {
            Error::invalid(format!("{label} value must contain only finite numbers"))
        }
        FiniteError::Json(error) => Error::from(error),
    })
}

/// Why single-pass finite JSON serialization stopped.
#[derive(Debug)]
enum FiniteError {
    NonFinite,
    Json(serde_json::Error),
}

impl fmt::Display for FiniteError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NonFinite => formatter.write_str("non-finite number"),
            Self::Json(error) => fmt::Display::fmt(error, formatter),
        }
    }
}

impl std::error::Error for FiniteError {}

impl ser::Error for FiniteError {
    fn custom<T: fmt::Display>(message: T) -> Self {
        Self::Json(ser::Error::custom(message))
    }
}

/// Single-pass `serde_json::Value` serializer that rejects non-finite floats at any depth.
struct FiniteValueSerializer;

macro_rules! delegate_primitive {
    ($($method:ident: $type:ty),* $(,)?) => {
        $(fn $method(self, value: $type) -> Result<Value, FiniteError> {
            serde_json::value::Serializer.$method(value).map_err(FiniteError::Json)
        })*
    };
}

impl ser::Serializer for FiniteValueSerializer {
    type Ok = Value;
    type Error = FiniteError;
    type SerializeSeq = FiniteSeq;
    type SerializeTuple = FiniteSeq;
    type SerializeTupleStruct = FiniteSeq;
    type SerializeTupleVariant = FiniteTupleVariant;
    type SerializeMap = FiniteMap;
    type SerializeStruct = FiniteStruct;
    type SerializeStructVariant = FiniteStructVariant;

    delegate_primitive!(
        serialize_bool: bool,
        serialize_i8: i8,
        serialize_i16: i16,
        serialize_i32: i32,
        serialize_i64: i64,
        serialize_i128: i128,
        serialize_u8: u8,
        serialize_u16: u16,
        serialize_u32: u32,
        serialize_u64: u64,
        serialize_u128: u128,
        serialize_char: char,
        serialize_str: &str,
        serialize_bytes: &[u8],
    );

    fn serialize_f32(self, value: f32) -> Result<Value, FiniteError> {
        if !value.is_finite() {
            return Err(FiniteError::NonFinite);
        }
        serde_json::value::Serializer.serialize_f32(value).map_err(FiniteError::Json)
    }

    fn serialize_f64(self, value: f64) -> Result<Value, FiniteError> {
        if !value.is_finite() {
            return Err(FiniteError::NonFinite);
        }
        serde_json::value::Serializer.serialize_f64(value).map_err(FiniteError::Json)
    }

    fn serialize_none(self) -> Result<Value, FiniteError> {
        Ok(Value::Null)
    }

    fn serialize_some<T: Serialize + ?Sized>(self, value: &T) -> Result<Value, FiniteError> {
        value.serialize(self)
    }

    fn serialize_unit(self) -> Result<Value, FiniteError> {
        Ok(Value::Null)
    }

    fn serialize_unit_struct(self, _: &'static str) -> Result<Value, FiniteError> {
        Ok(Value::Null)
    }

    fn serialize_unit_variant(
        self,
        _: &'static str,
        _: u32,
        variant: &'static str,
    ) -> Result<Value, FiniteError> {
        Ok(Value::String(variant.to_owned()))
    }

    fn serialize_newtype_struct<T: Serialize + ?Sized>(
        self,
        _: &'static str,
        value: &T,
    ) -> Result<Value, FiniteError> {
        value.serialize(self)
    }

    fn serialize_newtype_variant<T: Serialize + ?Sized>(
        self,
        _: &'static str,
        _: u32,
        variant: &'static str,
        value: &T,
    ) -> Result<Value, FiniteError> {
        let mut map = serde_json::Map::with_capacity(1);
        map.insert(variant.to_owned(), value.serialize(self)?);
        Ok(Value::Object(map))
    }

    fn serialize_seq(self, len: Option<usize>) -> Result<Self::SerializeSeq, FiniteError> {
        Ok(FiniteSeq(Vec::with_capacity(len.unwrap_or(0))))
    }

    fn serialize_tuple(self, len: usize) -> Result<Self::SerializeTuple, FiniteError> {
        Ok(FiniteSeq(Vec::with_capacity(len)))
    }

    fn serialize_tuple_struct(
        self,
        _: &'static str,
        len: usize,
    ) -> Result<Self::SerializeTupleStruct, FiniteError> {
        Ok(FiniteSeq(Vec::with_capacity(len)))
    }

    fn serialize_tuple_variant(
        self,
        _: &'static str,
        _: u32,
        variant: &'static str,
        len: usize,
    ) -> Result<Self::SerializeTupleVariant, FiniteError> {
        Ok(FiniteTupleVariant { name: variant.to_owned(), vec: Vec::with_capacity(len) })
    }

    fn serialize_map(self, len: Option<usize>) -> Result<Self::SerializeMap, FiniteError> {
        Ok(FiniteMap { map: serde_json::Map::with_capacity(len.unwrap_or(0)), next_key: None })
    }

    fn serialize_struct(
        self,
        name: &'static str,
        len: usize,
    ) -> Result<Self::SerializeStruct, FiniteError> {
        if name == "$serde_json::private::RawValue" || name == "$serde_json::private::Number" {
            return Ok(FiniteStruct::Raw(None));
        }
        Ok(FiniteStruct::Object(serde_json::Map::with_capacity(len)))
    }

    fn serialize_struct_variant(
        self,
        _: &'static str,
        _: u32,
        variant: &'static str,
        len: usize,
    ) -> Result<Self::SerializeStructVariant, FiniteError> {
        Ok(FiniteStructVariant {
            name: variant.to_owned(),
            map: serde_json::Map::with_capacity(len),
        })
    }

    fn collect_str<T: fmt::Display + ?Sized>(self, value: &T) -> Result<Value, FiniteError> {
        Ok(Value::String(value.to_string()))
    }
}

struct FiniteSeq(Vec<Value>);

impl ser::SerializeSeq for FiniteSeq {
    type Ok = Value;
    type Error = FiniteError;

    fn serialize_element<T: Serialize + ?Sized>(&mut self, value: &T) -> Result<(), FiniteError> {
        self.0.push(value.serialize(FiniteValueSerializer)?);
        Ok(())
    }

    fn end(self) -> Result<Value, FiniteError> {
        Ok(Value::Array(self.0))
    }
}

impl ser::SerializeTuple for FiniteSeq {
    type Ok = Value;
    type Error = FiniteError;

    fn serialize_element<T: Serialize + ?Sized>(&mut self, value: &T) -> Result<(), FiniteError> {
        self.0.push(value.serialize(FiniteValueSerializer)?);
        Ok(())
    }

    fn end(self) -> Result<Value, FiniteError> {
        Ok(Value::Array(self.0))
    }
}

impl ser::SerializeTupleStruct for FiniteSeq {
    type Ok = Value;
    type Error = FiniteError;

    fn serialize_field<T: Serialize + ?Sized>(&mut self, value: &T) -> Result<(), FiniteError> {
        self.0.push(value.serialize(FiniteValueSerializer)?);
        Ok(())
    }

    fn end(self) -> Result<Value, FiniteError> {
        Ok(Value::Array(self.0))
    }
}

struct FiniteTupleVariant {
    name: String,
    vec: Vec<Value>,
}

impl ser::SerializeTupleVariant for FiniteTupleVariant {
    type Ok = Value;
    type Error = FiniteError;

    fn serialize_field<T: Serialize + ?Sized>(&mut self, value: &T) -> Result<(), FiniteError> {
        self.vec.push(value.serialize(FiniteValueSerializer)?);
        Ok(())
    }

    fn end(self) -> Result<Value, FiniteError> {
        let mut map = serde_json::Map::with_capacity(1);
        map.insert(self.name, Value::Array(self.vec));
        Ok(Value::Object(map))
    }
}

struct FiniteMap {
    map: serde_json::Map<String, Value>,
    next_key: Option<String>,
}

impl ser::SerializeMap for FiniteMap {
    type Ok = Value;
    type Error = FiniteError;

    fn serialize_key<T: Serialize + ?Sized>(&mut self, key: &T) -> Result<(), FiniteError> {
        self.next_key = Some(key.serialize(FiniteKeySerializer)?);
        Ok(())
    }

    fn serialize_value<T: Serialize + ?Sized>(&mut self, value: &T) -> Result<(), FiniteError> {
        let key = self.next_key.take().expect("serialize_value called before serialize_key");
        self.map.insert(key, value.serialize(FiniteValueSerializer)?);
        Ok(())
    }

    fn end(self) -> Result<Value, FiniteError> {
        Ok(Value::Object(self.map))
    }
}

enum FiniteStruct {
    Object(serde_json::Map<String, Value>),
    Raw(Option<Value>),
}

impl ser::SerializeStruct for FiniteStruct {
    type Ok = Value;
    type Error = FiniteError;

    fn serialize_field<T: Serialize + ?Sized>(
        &mut self,
        key: &'static str,
        value: &T,
    ) -> Result<(), FiniteError> {
        match self {
            Self::Object(map) => {
                map.insert(key.to_owned(), value.serialize(FiniteValueSerializer)?);
                Ok(())
            }
            Self::Raw(slot) => {
                let raw = value.serialize(FiniteKeySerializer)?;
                let parsed: Value = serde_json::from_str(&raw).map_err(FiniteError::Json)?;
                *slot = Some(parsed);
                Ok(())
            }
        }
    }

    fn end(self) -> Result<Value, FiniteError> {
        match self {
            Self::Object(map) => Ok(Value::Object(map)),
            Self::Raw(Some(value)) => Ok(value),
            Self::Raw(None) => Err(FiniteError::Json(ser::Error::custom("empty raw value"))),
        }
    }
}

struct FiniteStructVariant {
    name: String,
    map: serde_json::Map<String, Value>,
}

impl ser::SerializeStructVariant for FiniteStructVariant {
    type Ok = Value;
    type Error = FiniteError;

    fn serialize_field<T: Serialize + ?Sized>(
        &mut self,
        key: &'static str,
        value: &T,
    ) -> Result<(), FiniteError> {
        self.map.insert(key.to_owned(), value.serialize(FiniteValueSerializer)?);
        Ok(())
    }

    fn end(self) -> Result<Value, FiniteError> {
        let mut outer = serde_json::Map::with_capacity(1);
        outer.insert(self.name, Value::Object(self.map));
        Ok(Value::Object(outer))
    }
}

struct FiniteKeySerializer;

fn key_must_be_string() -> FiniteError {
    FiniteError::Json(ser::Error::custom("key must be a string"))
}

macro_rules! key_to_string {
    ($($method:ident: $type:ty),* $(,)?) => {
        $(fn $method(self, value: $type) -> Result<String, FiniteError> {
            Ok(value.to_string())
        })*
    };
}

impl ser::Serializer for FiniteKeySerializer {
    type Ok = String;
    type Error = FiniteError;
    type SerializeSeq = ser::Impossible<String, FiniteError>;
    type SerializeTuple = ser::Impossible<String, FiniteError>;
    type SerializeTupleStruct = ser::Impossible<String, FiniteError>;
    type SerializeTupleVariant = ser::Impossible<String, FiniteError>;
    type SerializeMap = ser::Impossible<String, FiniteError>;
    type SerializeStruct = ser::Impossible<String, FiniteError>;
    type SerializeStructVariant = ser::Impossible<String, FiniteError>;

    key_to_string!(
        serialize_bool: bool,
        serialize_i8: i8,
        serialize_i16: i16,
        serialize_i32: i32,
        serialize_i64: i64,
        serialize_i128: i128,
        serialize_u8: u8,
        serialize_u16: u16,
        serialize_u32: u32,
        serialize_u64: u64,
        serialize_u128: u128,
        serialize_char: char,
    );

    fn serialize_str(self, value: &str) -> Result<String, FiniteError> {
        Ok(value.to_owned())
    }

    fn serialize_f32(self, value: f32) -> Result<String, FiniteError> {
        if !value.is_finite() {
            return Err(FiniteError::NonFinite);
        }
        serde_json::to_string(&value).map_err(FiniteError::Json)
    }

    fn serialize_f64(self, value: f64) -> Result<String, FiniteError> {
        if !value.is_finite() {
            return Err(FiniteError::NonFinite);
        }
        serde_json::to_string(&value).map_err(FiniteError::Json)
    }

    fn serialize_bytes(self, _: &[u8]) -> Result<String, FiniteError> {
        Err(key_must_be_string())
    }

    fn serialize_none(self) -> Result<String, FiniteError> {
        Err(key_must_be_string())
    }

    fn serialize_some<T: Serialize + ?Sized>(self, _: &T) -> Result<String, FiniteError> {
        Err(key_must_be_string())
    }

    fn serialize_unit(self) -> Result<String, FiniteError> {
        Err(key_must_be_string())
    }

    fn serialize_unit_struct(self, _: &'static str) -> Result<String, FiniteError> {
        Err(key_must_be_string())
    }

    fn serialize_unit_variant(
        self,
        _: &'static str,
        _: u32,
        variant: &'static str,
    ) -> Result<String, FiniteError> {
        Ok(variant.to_owned())
    }

    fn serialize_newtype_struct<T: Serialize + ?Sized>(
        self,
        _: &'static str,
        value: &T,
    ) -> Result<String, FiniteError> {
        value.serialize(self)
    }

    fn serialize_newtype_variant<T: Serialize + ?Sized>(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: &T,
    ) -> Result<String, FiniteError> {
        Err(key_must_be_string())
    }

    fn serialize_seq(self, _: Option<usize>) -> Result<Self::SerializeSeq, FiniteError> {
        Err(key_must_be_string())
    }

    fn serialize_tuple(self, _: usize) -> Result<Self::SerializeTuple, FiniteError> {
        Err(key_must_be_string())
    }

    fn serialize_tuple_struct(
        self,
        _: &'static str,
        _: usize,
    ) -> Result<Self::SerializeTupleStruct, FiniteError> {
        Err(key_must_be_string())
    }

    fn serialize_tuple_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: usize,
    ) -> Result<Self::SerializeTupleVariant, FiniteError> {
        Err(key_must_be_string())
    }

    fn serialize_map(self, _: Option<usize>) -> Result<Self::SerializeMap, FiniteError> {
        Err(key_must_be_string())
    }

    fn serialize_struct(
        self,
        _: &'static str,
        _: usize,
    ) -> Result<Self::SerializeStruct, FiniteError> {
        Err(key_must_be_string())
    }

    fn serialize_struct_variant(
        self,
        _: &'static str,
        _: u32,
        _: &'static str,
        _: usize,
    ) -> Result<Self::SerializeStructVariant, FiniteError> {
        Err(key_must_be_string())
    }

    fn collect_str<T: fmt::Display + ?Sized>(self, value: &T) -> Result<String, FiniteError> {
        Ok(value.to_string())
    }
}

fn cooldown_millis(delay: Duration) -> Result<i32, Error> {
    let millis = (delay.as_nanos() + 500_000) / 1_000_000;
    i32::try_from(millis)
        .ok()
        .filter(|value| (1..=86_400_000).contains(value))
        .ok_or_else(|| Error::invalid("delay must round to 1 through 86400000 ms"))
}

pub(crate) fn status(row: &Row) -> Result<String, Error> {
    Ok(row.try_get::<_, Option<String>>("status")?.unwrap_or_default())
}

/// Checks a durable name's length in characters, as PostgreSQL does.
pub(crate) fn validate_name(name: &str, label: &str) -> Result<(), Error> {
    if (1..=200).contains(&name.chars().count()) {
        Ok(())
    } else {
        Err(Error::invalid(format!("{label} name must contain between 1 and 200 characters")))
    }
}

/// Whether two checkpoint input fingerprints agree. An empty fingerprint is a call or a stored
/// checkpoint without an input, which never conflicts.
fn inputs_agree(stored: &str, requested: &str) -> bool {
    stored.is_empty() || requested.is_empty() || stored == requested
}

/// An error a waiting caller can receive a copy of.
trait Shared {
    fn share(&self) -> Self;
}

impl Shared for Error {
    fn share(&self) -> Self {
        Error::share(self)
    }
}

impl Shared for HandlerError {
    fn share(&self) -> Self {
        self.clone()
    }
}

type Outcome<E> = Option<Result<Value, E>>;
type Calls<E> = Arc<Mutex<HashMap<String, Flight<E>>>>;

struct Flight<E> {
    request: String,
    receiver: watch::Receiver<Outcome<E>>,
    protected: ProtectionSignal,
}

/// The calls in flight, by key, with the request each one was issued for.
struct InFlight<E> {
    calls: Calls<E>,
    /// Whether a caller with the second request can share a call issued for the first.
    agree: fn(&str, &str) -> bool,
}

impl<E> InFlight<E> {
    fn new(agree: fn(&str, &str) -> bool) -> Self {
        Self { calls: Calls::default(), agree }
    }
}

impl<E> Default for InFlight<E> {
    fn default() -> Self {
        Self::new(|existing, request| existing == request)
    }
}

/// Removes a driver's entry when its call ends or its future is dropped.
struct Entry<E> {
    calls: Calls<E>,
    key: String,
    sender: watch::Sender<Outcome<E>>,
}

impl<E> Drop for Entry<E> {
    fn drop(&mut self) {
        self.calls.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.key);
    }
}

enum Role<E> {
    Drive(Arc<Entry<E>>),
    Wait(watch::Receiver<Outcome<E>>, ProtectionSignal),
}

impl<E: Shared> InFlight<E> {
    /// Drives `drive` as the first caller of `key`, or awaits the first caller's outcome.
    ///
    /// A request that does not agree with the one in flight under `key` is refused with
    /// `conflict`, which receives the request in flight. When a driver is dropped before it
    /// finishes, a waiter takes over and drives the call itself.
    async fn run<F, Fut>(
        &self,
        key: &str,
        request: String,
        conflict: impl FnOnce(&str) -> E,
        drive: F,
    ) -> Result<Value, E>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<Value, E>>,
    {
        loop {
            match self.join(key, &request, false) {
                Err(existing) => return Err(conflict(&existing)),
                Ok(Role::Drive(entry)) => {
                    let result = drive().await;
                    entry.sender.send_replace(Some(share(&result)));
                    return result;
                }
                Ok(Role::Wait(mut receiver, _)) => {
                    // An error means the driver was dropped unfinished, so this caller drives.
                    if let Ok(outcome) = receiver.wait_for(Option::is_some).await {
                        return share(outcome.as_ref().expect("waited for an outcome"));
                    }
                }
            }
        }
    }

    /// Registers the caller as the driver of `key`, or as a waiter. A conflict returns the
    /// request in flight.
    fn join(&self, key: &str, request: &str, permitted: bool) -> Result<Role<E>, String> {
        let mut calls = self.calls.lock().unwrap_or_else(PoisonError::into_inner);
        match calls.get(key) {
            Some(flight) if !(self.agree)(&flight.request, request) => Err(flight.request.clone()),
            Some(flight) => {
                if permitted {
                    flight.protected.cancel();
                }
                Ok(Role::Wait(flight.receiver.clone(), flight.protected.clone()))
            }
            None => {
                let (sender, receiver) = watch::channel(None);
                let protected = ProtectionSignal::new();
                if permitted {
                    protected.cancel();
                }
                calls.insert(
                    key.to_owned(),
                    Flight { request: request.to_owned(), receiver, protected },
                );
                Ok(Role::Drive(Arc::new(Entry {
                    calls: self.calls.clone(),
                    key: key.to_owned(),
                    sender,
                })))
            }
        }
    }
}

fn share<E: Shared>(result: &Result<Value, E>) -> Result<Value, E> {
    match result {
        Ok(value) => Ok(value.clone()),
        Err(error) => Err(error.share()),
    }
}

/// The limit error of a second child set. A set with too many children names `"children"`.
pub(crate) fn second_child_set_limit() -> Error {
    Error::LimitExceeded { operation: Operation::RunChildren, name: "child set".to_owned() }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::{ChildTaskRequest, EnqueueOptions};

    /// The checkout bound that the test contexts get from their worker.
    const CHECKOUT: Duration = Duration::from_secs(5);

    /// A pool over a database that does not exist, so any round trip fails with a pool error.
    fn unreachable_pool() -> deadpool_postgres::Pool {
        let mut config = deadpool_postgres::Config::new();
        config.dbname = Some("unused".into());
        config.create_pool(Some(deadpool_postgres::Runtime::Tokio1), tokio_postgres::NoTls).unwrap()
    }

    fn fast_context() -> HandlerContext {
        context(true, CancellationToken::default(), unreachable_pool())
    }

    pub(super) fn ordinary_context() -> HandlerContext {
        context(false, CancellationToken::default(), unreachable_pool())
    }

    fn context(
        fast_tier: bool,
        cancellation: CancellationToken,
        pool: deadpool_postgres::Pool,
    ) -> HandlerContext {
        let task = ClaimedTask {
            id: uuid::Uuid::new_v4(),
            task_type: "fast".into(),
            queue: "fast-queue".into(),
            priority: 0,
            payload: json!({}),
            contract_version: None,
            result_max_bytes: None,
            redact_error_details: false,
            trace_context: None,
            attempt: 1,
            max_attempts: 1,
            retry_policy: json!({}),
            deadline_at: None,
            execution_timeout: None,
            attempt_timeout_at: None,
            fence_token: 1,
            lease_expires_at: Utc::now(),
            claim_sent_at: tokio::time::Instant::now(),
            fast_tier,
        };
        HandlerContext::new(
            Arc::new(task),
            cancellation,
            pool,
            CHECKOUT,
            "worker".into(),
            WorkerLog::off(),
        )
    }

    /// A pool over a server that accepts connections and never answers the handshake.
    async fn stalled_pool() -> (deadpool_postgres::Pool, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                held.push(socket);
            }
        });
        let mut config = deadpool_postgres::Config::new();
        config.host = Some("127.0.0.1".into());
        config.port = Some(port);
        config.dbname = Some("unused".into());
        config.user = Some("unused".into());
        let pool = config
            .create_pool(Some(deadpool_postgres::Runtime::Tokio1), tokio_postgres::NoTls)
            .unwrap();
        (pool, server)
    }

    fn refused(error: Error, expected: &str) {
        match error {
            Error::FastTierUnsupported { queue, feature, ordinal: None } => {
                assert_eq!((queue.as_str(), feature.as_str()), ("fast-queue", expected));
            }
            other => panic!("expected a fast-tier refusal for {expected}, got {other:?}"),
        }
    }

    #[test]
    fn cooldown_rounds_half_up_before_checking_the_range() {
        let day = Duration::from_secs(86_400);
        assert_eq!(cooldown_millis(Duration::from_micros(500)).unwrap(), 1);
        assert_eq!(cooldown_millis(Duration::from_micros(2_500)).unwrap(), 3);
        assert_eq!(cooldown_millis(day + Duration::from_micros(499)).unwrap(), 86_400_000);
        for delay in [
            Duration::ZERO,
            Duration::from_micros(499),
            day + Duration::from_micros(500),
            Duration::MAX,
        ] {
            assert!(matches!(cooldown_millis(delay), Err(Error::InvalidArgument(_))));
        }
    }

    #[tokio::test]
    async fn permit_arguments_precede_lease_checks_and_joins() {
        let context = context(false, CancellationToken::default(), unreachable_pool());
        let run = || async { Ok(1) };
        let name = "é".repeat(200);
        let budget = "é".repeat(128);
        let valid = CheckpointPermit::new(&budget).with_cost(1_000_000);
        let Ok(Role::Drive(_entry)) = context.inner.checkpoints.join(&name, "", false) else {
            panic!("no driver")
        };
        context.cancellation().cancel(CancelReason::LeaseLost);
        for (invalid, permit) in [
            (String::new(), valid.clone()),
            (format!("{name}x"), valid.clone()),
            ("a\0b".into(), valid.clone()),
            (name.clone(), CheckpointPermit::new("")),
            (name.clone(), CheckpointPermit::new("a\0b")),
            (name.clone(), CheckpointPermit::new(format!("{budget}x"))),
            (name.clone(), valid.clone().with_cost(0)),
            (name.clone(), valid.clone().with_cost(1_000_001)),
        ] {
            let error = context.checkpoint_with_permit(&invalid, permit, run).await.unwrap_err();
            assert_eq!(error.name, None);
            assert!(error.message.contains("must"));
        }
        let error = context
            .checkpoint_with_input_and_permit(&name, &f64::NAN, valid.clone(), run)
            .await
            .unwrap_err();
        assert_eq!(error.name, None);
        let error = context.checkpoint_with_permit(&name, valid.clone(), run).await.unwrap_err();
        assert_eq!(error.name.as_deref(), Some("LeaseLostError"));
        let error = fast_context().checkpoint_with_permit(&name, valid, run).await.unwrap_err();
        assert_eq!(error.name.as_deref(), Some("FastTierUnsupportedError"));
    }

    #[test]
    fn permit_errors_use_the_typed_cause_not_the_display_name() {
        let conflict = Error::CheckpointPermitConflict {
            name: "step".into(),
            budget: "own".into(),
            cost: 1,
            reason: "own_budget".into(),
        };
        let configuration = Error::CheckpointPermitConfiguration {
            name: "step".into(),
            budget: "missing".into(),
            cost: 2,
            reason: "missing_budget".into(),
        };
        let wrap = |error| HandlerError::from(Error::database(None, None, error));
        assert!(wrap(conflict).is_conflict());
        assert!(!wrap(configuration).is_conflict());
        assert!(!HandlerError::named("CheckpointPermitConflictError", "own_budget").is_conflict());
    }

    #[tokio::test]
    async fn cooldown_refuses_invalid_names_and_lost_leases_before_a_round_trip() {
        let delay = Duration::from_secs(1);
        let full = context(false, CancellationToken::default(), unreachable_pool());
        let name = "é".repeat(128);
        for invalid in ["", "a\0b", &format!("{name}x")] {
            assert!(matches!(full.cooldown(invalid, delay).await, Err(Error::InvalidArgument(_))));
        }
        full.cancellation().cancel(CancelReason::LeaseLost);
        let batch = BatchHandlerContext::new(full);
        assert!(matches!(
            batch.cooldown(&name, delay).await,
            Err(Error::LeaseLost { operation: Operation::Cooldown, .. })
        ));
        let cancelled = context(false, CancellationToken::default(), unreachable_pool());
        cancelled.cancellation().cancel(CancelReason::Requested);
        assert!(matches!(
            cancelled.cooldown("budget", delay).await,
            Err(Error::Cancelled(CancelReason::Requested))
        ));
        refused(fast_context().cooldown("budget", delay).await.unwrap_err(), "cooldown");
    }

    // Each refusal must come before a round trip: a call that reached the unreachable pool would
    // fail with a pool error instead.
    #[tokio::test]
    async fn a_fast_task_is_refused_durable_state_without_a_round_trip() {
        let context = fast_context();
        let child = || ChildTaskRequest::new("child", "leaf", &json!({})).unwrap();
        refused(context.set_progress(&json!({})).await.unwrap_err(), "progress");
        refused(context.sleep("pause", Duration::from_secs(1)).await.unwrap_err(), "durable waits");
        refused(context.sleep_until("pause", Utc::now()).await.unwrap_err(), "durable waits");
        let signal = context.wait_for_signal::<Value>("go", None).await.unwrap_err();
        refused(signal, "signal waits");
        let inbox = context.receive_signal::<Value>("go", "first", None).await.unwrap_err();
        refused(inbox, "signal waits");
        refused(context.publish_task_state(&0).await.unwrap_err(), "task state");
        refused(context.get_task_state().await.unwrap_err(), "task state");
        refused(context.receive_update("first").await.unwrap_err(), "task updates");
        let cleanup = CompensationTask::new("q", "undo", &0).unwrap();
        let registration = context.register_compensation("step", &0, &cleanup).await;
        refused(registration.unwrap_err(), "task compensation");
        let retry = context
            .retry_checkpoint("step", &0, 2, Duration::from_secs(1), || async { Ok(1) })
            .await;
        assert_eq!(retry.unwrap_err().name.as_deref(), Some("FastTierUnsupportedError"));
        let human = context.wait_for_human::<_, Value>("review", &json!({}), None).await;
        refused(human.unwrap_err(), "human waits");
        let child_run = context
            .run_child::<_, Value>("child", "leaf", &json!({}), EnqueueOptions::default())
            .await;
        refused(child_run.unwrap_err(), "child tasks");
        refused(context.run_children(vec![child()]).await.unwrap_err(), "child tasks");
        refused(context.run_children_all(vec![child()]).await.unwrap_err(), "child tasks");

        let checkpoint = context.checkpoint("step", || async { Ok(1) }).await.unwrap_err();
        assert_eq!(checkpoint.name.as_deref(), Some("FastTierUnsupportedError"));
        assert_eq!(checkpoint.message, "Fast-tier queue fast-queue does not support checkpoints");
    }

    #[derive(Serialize)]
    struct Reading {
        name: &'static str,
        value: f64,
    }

    fn non_finite(error: Error, label: &str) {
        match error {
            Error::InvalidArgument(message) => {
                assert_eq!(message, format!("{label} value must contain only finite numbers"));
            }
            other => panic!("expected {label} to refuse a non-finite number, got {other:?}"),
        }
    }

    #[test]
    fn a_non_finite_float_is_refused_at_any_depth() {
        non_finite(finite_json(&f64::NAN, "Checkpoint").unwrap_err(), "Checkpoint");
        non_finite(finite_json(&f32::INFINITY, "Checkpoint").unwrap_err(), "Checkpoint");
        let field = Reading { name: "load", value: f64::INFINITY };
        non_finite(finite_json(&field, "Progress").unwrap_err(), "Progress");
        non_finite(finite_json(&vec![1.0, f64::NEG_INFINITY], "Progress").unwrap_err(), "Progress");
        let deep = HashMap::from([("readings", vec![Some(f64::NAN)])]);
        non_finite(finite_json(&deep, "Progress").unwrap_err(), "Progress");

        let finite = Reading { name: "load", value: 1.5 };
        assert_eq!(
            finite_json(&finite, "Progress").unwrap(),
            json!({ "name": "load", "value": 1.5 })
        );
        // A value JSON cannot encode for another reason keeps serde_json's error.
        let keyed = HashMap::from([((1, 2), 3)]);
        assert!(matches!(finite_json(&keyed, "Progress"), Err(Error::Json(_))));
    }

    // Any round trip would fail on the unreachable pool with a pool error instead.
    #[tokio::test]
    async fn progress_with_a_non_finite_float_is_refused_without_a_round_trip() {
        let context = context(false, CancellationToken::default(), unreachable_pool());
        let batch = BatchHandlerContext::new(context.clone());
        let field = Reading { name: "load", value: f64::INFINITY };
        let list = vec![1.0, f64::NEG_INFINITY];
        non_finite(context.set_progress(&f64::NAN).await.unwrap_err(), "Progress");
        non_finite(context.set_progress(&field).await.unwrap_err(), "Progress");
        non_finite(context.set_progress(&list).await.unwrap_err(), "Progress");
        non_finite(batch.set_progress(&f64::NAN).await.unwrap_err(), "Progress");
        non_finite(batch.set_progress(&field).await.unwrap_err(), "Progress");
        non_finite(batch.set_progress(&list).await.unwrap_err(), "Progress");
    }

    // SM-1572: a context statement waits for a pooled connection for the checkout bound of its
    // worker, not without a limit. The server never answers, so the checkout cannot end any other
    // way. Paused time reaches the bound as soon as every task waits.
    #[tokio::test(start_paused = true)]
    async fn a_context_statement_waits_for_its_checkout_bound_at_most() {
        let (pool, server) = stalled_pool().await;
        let context = context(false, CancellationToken::default(), pool);
        let started = tokio::time::Instant::now();
        let read = tokio::time::timeout(CHECKOUT * 12, context.get_progress::<Value>())
            .await
            .expect("the checkout waited without a limit");
        assert!(
            matches!(
                read,
                Err(Error::Pool(deadpool_postgres::PoolError::Timeout(
                    deadpool_postgres::TimeoutType::Wait
                )))
            ),
            "{read:?}"
        );
        assert_eq!(started.elapsed(), CHECKOUT);
        server.abort();
    }

    // The first call waits on the stalled server, so an overlapping call with one name can only
    // join it or conflict with it.
    #[tokio::test]
    async fn an_overlapping_checkpoint_with_a_different_input_conflicts() {
        let (pool, server) = stalled_pool().await;
        let context = context(false, CancellationToken::default(), pool);
        let charge = json!({ "amountCents": 1000 });
        let driver = tokio::spawn({
            let context = context.clone();
            let charge = charge.clone();
            async move {
                context.checkpoint_with_input("charge", &charge, || async { Ok(json!(1)) }).await
            }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;

        let discounted = json!({ "amountCents": 900 });
        let conflict = context
            .checkpoint_with_input::<Value, _, _, _>("charge", &discounted, || async {
                panic!("a conflicting call ran its operation")
            })
            .await
            .unwrap_err();
        assert_eq!(conflict.name.as_deref(), Some("CheckpointInputConflictError"));
        assert!(conflict.is_conflict(), "an input conflict must fail the task for good");
        let expected = format!(
            "Checkpoint charge for task {} stores the result of a different input",
            context.task().id
        );
        assert_eq!(conflict.message, expected);

        // The same input and a call without an input join the call in flight.
        let bound = Duration::from_millis(100);
        let same = context
            .checkpoint_with_input::<Value, _, _, _>("charge", &charge, || async { Ok(json!(2)) });
        assert!(tokio::time::timeout(bound, same).await.is_err(), "the same input did not join");
        let plain = context.checkpoint::<Value, _, _>("charge", || async { Ok(json!(3)) });
        assert!(tokio::time::timeout(bound, plain).await.is_err(), "a plain call did not join");
        driver.abort();
        server.abort();
    }

    #[tokio::test]
    async fn a_checkpoint_input_with_a_non_finite_number_is_refused_without_a_round_trip() {
        let context = context(false, CancellationToken::default(), unreachable_pool());
        let refused = context
            .checkpoint_with_input::<Value, _, _, _>("charge", &f64::NAN, || async {
                panic!("a refused call ran its operation")
            })
            .await
            .unwrap_err();
        assert_eq!(refused.message, "Checkpoint input value must contain only finite numbers");
        assert!(!refused.is_conflict());
    }

    #[tokio::test]
    async fn named_child_joins_validate_before_contract_lookup() {
        let context = context(false, CancellationToken::default(), unreachable_pool());
        let children = || vec![ChildTaskRequest::new("calculate", "tool", &json!({})).unwrap()];
        for name in ["", "a\0b", &"界".repeat(201)] {
            let single = context
                .run_child_in::<_, Value>(
                    name,
                    "calculate",
                    "tool",
                    &json!({}),
                    EnqueueOptions::default(),
                )
                .await;
            assert!(matches!(single, Err(Error::InvalidArgument(_))));
            assert!(matches!(
                context.run_children_in(name, children()).await,
                Err(Error::InvalidArgument(_))
            ));
            assert!(matches!(
                context.run_children_all_in(name, children()).await,
                Err(Error::InvalidArgument(_))
            ));
        }
        let name = "界".repeat(200);
        let settled = context.run_children_in(&name, vec![]).await.unwrap_err();
        let all = context.run_children_all_in(&name, vec![]).await.unwrap_err();
        for error in [settled, all] {
            assert!(
                matches!(error, Error::InvalidArgument(message) if message.contains("at least one child"))
            );
        }
    }

    #[tokio::test]
    async fn overlapping_named_child_joins_share_only_identical_calls() {
        let (pool, server) = stalled_pool().await;
        let context = context(false, CancellationToken::default(), pool);
        let payload = json!({});
        let options = |cost, version: Option<&str>| EnqueueOptions {
            budget: Some("named-join-budget".into()),
            budget_cost: Some(cost),
            handler_version: version.map(str::to_owned),
            ..EnqueueOptions::default()
        };
        let version = Some("calculate-green");
        let single = |join, cost, version| {
            context.run_child_in::<_, Value>(
                join,
                "calculate",
                "tool",
                &payload,
                options(cost, version),
            )
        };
        let set = |cost, version| {
            let mut child = ChildTaskRequest::new("calculate", "tool", &payload).unwrap();
            child.options = options(cost, version);
            context.run_children_in("first", vec![child])
        };
        let checks = async {
            tokio::select! {
                biased;
                result = single("first", 2, version) => panic!("the first lookup returned: {result:?}"),
                result = single("first", 2, version) => panic!("the duplicate did not wait: {result:?}"),
                () = async {
                    assert!(matches!(single("second", 2, version).await, Err(Error::Conflict { operation: Operation::RunChild, .. })));
                    assert!(matches!(single("first", 3, version).await, Err(Error::Conflict { operation: Operation::RunChild, .. })));
                    assert!(matches!(single("first", 2, None).await, Err(Error::Conflict { operation: Operation::RunChild, .. })));
                    assert!(matches!(set(2, version).await, Err(Error::Conflict { operation: Operation::RunChildren, .. })));
                    assert_eq!(context.inner.calls.calls.lock().unwrap().len(), 1);
                } => {}
            }
            tokio::select! {
                biased;
                result = set(2, version) => panic!("the set lookup returned: {result:?}"),
                result = set(2, version) => panic!("the duplicate set did not wait: {result:?}"),
                () = async {
                    assert!(matches!(set(3, version).await, Err(Error::Conflict { operation: Operation::RunChildren, .. })));
                    assert!(matches!(set(2, Some("calculate-blue")).await, Err(Error::Conflict { operation: Operation::RunChildren, .. })));
                    assert_eq!(context.inner.calls.calls.lock().unwrap().len(), 1);
                } => {}
            }
        };
        let result = tokio::time::timeout(Duration::from_millis(500), checks).await;
        server.abort();
        result.expect("another named join waited on the stalled database");
    }

    #[tokio::test]
    async fn overlapping_named_child_joins_compare_cancellation_policy() {
        let (pool, server) = stalled_pool().await;
        let context = context(false, CancellationToken::default(), pool);
        let checks = async {
            for operation in [Operation::RunChild, Operation::RunChildren] {
                let call = |options| {
                    let context = &context;
                    async move {
                        if operation == Operation::RunChild {
                            context
                                .run_child_in::<_, Value>(
                                    "first",
                                    "calculate",
                                    "tool",
                                    &json!(1),
                                    options,
                                )
                                .await?;
                        } else {
                            let mut member = ChildTaskRequest::new("calculate", "tool", &json!(1))?;
                            member.options = options;
                            context.run_children_in("first", vec![member]).await?;
                        }
                        Ok::<_, Error>(())
                    }
                };
                let policy = |cancel_with_parent| EnqueueOptions {
                    cancel_with_parent,
                    ..EnqueueOptions::default()
                };
                tokio::select! {
                    biased;
                    result = call(EnqueueOptions::default()) => panic!("the first lookup returned: {result:?}"),
                    result = call(policy(false)) => panic!("the duplicate did not wait: {result:?}"),
                    () = async {
                        let result = call(policy(true)).await;
                        assert!(matches!(result, Err(Error::Conflict { operation: actual, .. }) if actual == operation));
                        assert_eq!(context.inner.calls.calls.lock().unwrap().len(), 1);
                    } => {}
                }
            }
        };
        let result = tokio::time::timeout(Duration::from_millis(500), checks).await;
        server.abort();
        result.expect("the changed cancellation policy waited on the stalled database");
    }

    // Any round trip would wait on the stalled server, so only a check before the contract
    // lookups returns within the bound.
    #[tokio::test]
    async fn a_canceled_handler_creates_no_child_without_a_responsive_database() {
        let (pool, server) = stalled_pool().await;
        let cancellation = CancellationToken::default();
        cancellation.cancel(CancelReason::LeaseLost);
        let context = context(false, cancellation, pool);
        let child = || ChildTaskRequest::new("child", "leaf", &json!({})).unwrap();
        let bound = Duration::from_millis(500);
        let lease_lost = |result: Result<Result<(), Error>, _>, operation| match result {
            Ok(Err(Error::LeaseLost { operation: lost, .. })) => assert_eq!(lost, operation),
            Ok(other) => panic!("expected {operation:?} to lose its lease, got {other:?}"),
            Err(_) => panic!("{operation:?} waited on the stalled database"),
        };
        let payload = json!({});
        let options = EnqueueOptions::default();
        let run_child = context.run_child::<_, Value>("child", "leaf", &payload, options);
        let run_child = tokio::time::timeout(bound, run_child).await;
        lease_lost(run_child.map(|result| result.map(drop)), Operation::RunChild);
        let set = tokio::time::timeout(bound, context.run_children(vec![child()])).await;
        lease_lost(set.map(|result| result.map(drop)), Operation::RunChildren);
        let all = context.run_children_all(vec![child()]);
        let all = tokio::time::timeout(bound, all).await;
        lease_lost(all.map(|result| result.map(drop)), Operation::RunChildren);
        server.abort();
    }

    #[test]
    fn finite_json_serializes_each_value_in_a_single_pass() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct Counting(AtomicUsize);

        impl Serialize for Counting {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                self.0.fetch_add(1, Ordering::SeqCst);
                json!({ "ok": 1.5, "nested": [1, 2, 3] }).serialize(serializer)
            }
        }

        let value = Counting(AtomicUsize::new(0));
        let encoded = finite_json(&value, "test").unwrap();
        assert_eq!(encoded, json!({ "ok": 1.5, "nested": [1, 2, 3] }));
        assert_eq!(value.0.load(Ordering::SeqCst), 1, "finite_json must serialize once");
    }

    #[test]
    fn finite_json_preserves_arbitrary_precision_numbers_and_finite_float_map_keys() {
        use serde::ser::{SerializeMap, SerializeStruct};

        struct ArbitraryPrecisionNumber(&'static str);

        impl Serialize for ArbitraryPrecisionNumber {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let mut state = serializer.serialize_struct("$serde_json::private::Number", 1)?;
                state.serialize_field("$serde_json::private::Number", self.0)?;
                state.end()
            }
        }

        let number = finite_json(&ArbitraryPrecisionNumber("42.5"), "test").unwrap();
        assert_eq!(number, json!(42.5));

        struct FloatKeyMap(f64, f32);

        impl Serialize for FloatKeyMap {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                let mut map = serializer.serialize_map(Some(2))?;
                map.serialize_entry(&self.0, "a")?;
                map.serialize_entry(&self.1, "b")?;
                map.end()
            }
        }

        let finite = finite_json(&FloatKeyMap(1.5, 0.25), "test").unwrap();
        assert_eq!(finite, json!({ "1.5": "a", "0.25": "b" }));

        let non_finite_f64 = finite_json(&FloatKeyMap(f64::NAN, 0.25), "test");
        assert!(matches!(non_finite_f64, Err(Error::InvalidArgument(_))));

        let non_finite_f32 = finite_json(&FloatKeyMap(1.5, f32::INFINITY), "test");
        assert!(matches!(non_finite_f32, Err(Error::InvalidArgument(_))));
    }
}
