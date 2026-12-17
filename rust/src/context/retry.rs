use std::future::Future;
use std::sync::PoisonError;
use std::time::Duration;

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;

use super::{finite_json, named, share, status, validate_name, HandlerContext, Role};
use crate::sql_catalogue_generated as sql;
use crate::types::string_enum;
use crate::waits::{whole_millis, MAX_SLEEP};
use crate::{checkpoint_input_fingerprint, Error, HandlerError, Operation};

/// A cleanup task. Include a stable reversal key in the payload, distinct from the key of
/// the original operation. The cleanup handler must tolerate repeated execution.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[non_exhaustive]
pub struct CompensationTask {
    pub queue: String,
    #[serde(rename = "type")]
    pub task_type: String,
    pub payload: Value,
    #[serde(rename = "handlerVersion", skip_serializing_if = "Option::is_none")]
    pub handler_version: Option<String>,
}

impl CompensationTask {
    pub fn new(
        queue: impl Into<String>,
        task_type: impl Into<String>,
        payload: &impl Serialize,
    ) -> Result<Self, Error> {
        Ok(Self {
            queue: queue.into(),
            task_type: task_type.into(),
            payload: finite_json(payload, "compensation payload")?,
            handler_version: None,
        })
    }
}

string_enum!(
    /// Whether the registration is new or a replay.
    #[non_exhaustive]
    CompensationStatus {
        Registered => "registered",
        Existing => "existing",
    }
);

/// The position of an immutable cleanup request in registration order.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct CompensationRegistration {
    pub status: CompensationStatus,
    pub position: i32,
}

struct RetryRequest<'a> {
    name: &'a str,
    fingerprint: &'a str,
    max_starts: i32,
    delay_ms: i64,
}

impl HandlerContext {
    /// Register cleanup before the external operation. Reuse the same name, input and cleanup
    /// on replay. After failure or cancellation, the tick enqueues cleanup tasks in reverse
    /// registration order. This does not guarantee execution order or exactly one external effect.
    pub async fn register_compensation<I: Serialize + ?Sized>(
        &self,
        name: &str,
        input: &I,
        cleanup: &CompensationTask,
    ) -> Result<CompensationRegistration, Error> {
        self.fast_tier_guard("task compensation")?;
        validate_name(name, "checkpoint")?;
        crate::names::check_enqueue_names(&cleanup.task_type, Some(&cleanup.queue))?;
        if let Some(version) = &cleanup.handler_version {
            crate::names::check_handler_version(version).map_err(Error::invalid)?;
        }
        let fingerprint = checkpoint_input_fingerprint(input)?;
        let request = serde_json::to_value(cleanup)?;
        self.check(Operation::RegisterCompensation)?;
        let row = self
            .call_on(
                self.pool().require_autocommit(),
                sql::REGISTER_TASK_COMPENSATION_V1,
                "register_task_compensation_v1",
                &[&name, &fingerprint, &request],
            )
            .await?;
        let status = status(&row)?;
        let status = CompensationStatus::parse(&status)
            .ok_or_else(|| self.refusal(Operation::RegisterCompensation, name, &status))?;
        self.inner
            .compensation_inputs
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(name.to_owned(), fingerprint);
        Ok(CompensationRegistration { status, position: row.try_get("position")? })
    }

    /// Run a checkpoint with a durable limit of 1 to 100 starts across all attempts. Use the
    /// same business key on every start. A failed operation suspends for `delay` (1 ms to 365
    /// days in whole milliseconds) unless its last start is spent. A saved value replays
    /// without a start. A checkpoint retry cannot use a permit.
    pub async fn retry_checkpoint<T, I, F, Fut>(
        &self,
        name: &str,
        input: &I,
        max_starts: i32,
        delay: Duration,
        op: F,
    ) -> Result<T, HandlerError>
    where
        T: Serialize + DeserializeOwned,
        I: Serialize + ?Sized,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, HandlerError>>,
    {
        self.fast_tier_guard("checkpoint retries").map_err(named)?;
        validate_name(name, "checkpoint")?;
        if !(1..=100).contains(&max_starts) {
            return Err(Error::invalid("max_starts must be between 1 and 100").into());
        }
        let delay_ms = whole_millis(delay, MAX_SLEEP, "checkpoint retry delay")?;
        let fingerprint = checkpoint_input_fingerprint(input)?;
        let request = RetryRequest { name, fingerprint: &fingerprint, max_starts, delay_ms };
        self.check(Operation::RetryCheckpoint).map_err(named)?;
        let entry = match self.inner.checkpoints.join(name, &fingerprint, false) {
            Ok(Role::Drive(entry)) => entry,
            Ok(Role::Wait(..)) => {
                return Err(self.refusal(Operation::RetryCheckpoint, name, "in_flight").into())
            }
            Err(stored) => return Err(self.input_conflict(name, &stored, &fingerprint)),
        };
        let result = self.run_retry(&request, op).await;
        entry.sender.send_replace(Some(share(&result)));
        Ok(serde_json::from_value(result?)?)
    }

    async fn run_retry<T, F, Fut>(
        &self,
        request: &RetryRequest<'_>,
        op: F,
    ) -> Result<Value, HandlerError>
    where
        T: Serialize,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, HandlerError>>,
    {
        let operation = Operation::RetryCheckpoint;
        let row = self.retry_action(request, "start").await?;
        match status(&row)?.as_str() {
            "existing" => return Ok(row.try_get("checkpoint_value")?),
            "execute" => self.check(operation).map_err(named)?,
            other => return Err(named(self.refusal(operation, request.name, other))),
        }
        match op().await {
            Ok(value) => {
                let value = finite_json(&value, "Checkpoint")?;
                self.check(operation).map_err(named)?;
                self.save_checkpoint(request.name, Some(request.fingerprint), value, true).await
            }
            Err(error) if error.is_operation_failure() => {
                self.check(operation).map_err(named)?;
                let row = self.retry_action(request, "fail").await?;
                match status(&row)?.as_str() {
                    "scheduled" => Err(self.suspend().into()),
                    "exhausted" => Err(error),
                    other => Err(named(self.refusal(operation, request.name, other))),
                }
            }
            Err(error) => Err(error),
        }
    }

    async fn retry_action(
        &self,
        request: &RetryRequest<'_>,
        action: &str,
    ) -> Result<tokio_postgres::Row, Error> {
        self.call_on(
            self.pool().require_autocommit(),
            sql::CHECKPOINT_RETRY_V1,
            "checkpoint_retry_v1",
            &[&request.name, &request.fingerprint, &request.max_starts, &request.delay_ms, &action],
        )
        .await
    }
}
