//! What a handler receives and returns: the claimed task, its cancellation and its error.
use std::fmt;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use chrono::{DateTime, Utc};
use futures_util::future::BoxFuture;
use serde_json::Value;
use uuid::Uuid;

use crate::{BatchHandlerContext, CancelReason, HandlerContext};

/// One task the worker owns under a fenced lease.
#[non_exhaustive]
#[derive(Clone, Debug)]
pub struct ClaimedTask {
    pub id: Uuid,
    pub task_type: String,
    pub queue: String,
    pub priority: i32,
    pub payload: Value,
    pub contract_version: Option<String>,
    pub result_max_bytes: Option<i32>,
    pub redact_error_details: bool,
    pub trace_context: Option<Value>,
    pub attempt: i32,
    pub max_attempts: i32,
    pub retry_policy: Value,
    pub deadline_at: Option<DateTime<Utc>>,
    pub execution_timeout: Option<Duration>,
    pub attempt_timeout_at: Option<DateTime<Utc>>,
    pub fence_token: i64,
    pub lease_expires_at: DateTime<Utc>,
    /// When the claim was sent, which bounds the first lease locally.
    pub(crate) claim_sent_at: tokio::time::Instant,
    /// Whether the task came from a fast-tier queue (ADR 0077). Its handler cannot use durable
    /// execution state, and its completion takes the batched path.
    pub(crate) fast_tier: bool,
}

/// Fires once, with the first reason, when the worker stops a handler.
#[derive(Clone, Debug, Default)]
pub struct CancellationToken {
    token: tokio_util::sync::CancellationToken,
    reason: Arc<OnceLock<CancelReason>>,
    /// The reason when the handler returned. A batch member records it when the batch callback
    /// returns, before the worker writes the batch evidence (ADR 0117).
    returned: Arc<OnceLock<Option<CancelReason>>>,
}

impl CancellationToken {
    pub fn is_cancelled(&self) -> bool {
        self.token.is_cancelled()
    }

    /// Why the token fired, or `None` while the handler still owns the task.
    pub fn reason(&self) -> Option<CancelReason> {
        self.reason.get().copied()
    }

    /// Resolves when the token fires.
    pub async fn cancelled(&self) {
        self.token.cancelled().await;
    }

    pub(crate) fn cancel(&self, reason: CancelReason) {
        let _ = self.reason.set(reason);
        self.token.cancel();
    }

    /// Records the reason when the handler returns. Only the first call counts.
    pub(crate) fn mark_returned(&self) {
        let _ = self.returned.set(self.reason());
    }

    /// Records the return of the handler, and gives the reason that the first record holds.
    pub(crate) fn reason_at_return(&self) -> Option<CancelReason> {
        self.mark_returned();
        self.returned.get().copied().flatten()
    }
}

/// A handler failure, submitted through the task's persisted retry policy.
///
/// Any owned (`'static`) `std::error::Error` converts into it, so a handler can use `?`. A
/// durable replay conflict ([`crate::Error::Conflict`] or
/// [`crate::Error::CheckpointInputConflict`]), a [`crate::Error::CheckpointPermitConflict`],
/// a checkpoint retry policy conflict or an exhausted start before the operation,
/// the limit error of a second child set, and an
/// oversized checkpoint value ([`crate::Error::CheckpointValueSizeLimit`]) convert into an error
/// that fails the task without a retry. Only that conversion marks it: an error built with [`HandlerError::named`]
/// can use the worker's retry delay, whatever its name. A converted
/// [`crate::Error::CheckpointPermitConfiguration`] uses the stored policy without that override.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct HandlerError {
    pub name: Option<String>,
    pub message: String,
    pub stack: Option<String>,
    retry: Retry,
    panic: bool,
    suspension: bool,
    durable: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Retry {
    Worker,
    StoredPolicy,
    Terminal,
}

impl HandlerError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            name: None,
            message: message.into(),
            stack: None,
            retry: Retry::Worker,
            panic: false,
            suspension: false,
            durable: false,
        }
    }

    /// Whether the error came from a durable replay conflict, which fails the task for good.
    pub(crate) fn is_conflict(&self) -> bool {
        self.retry == Retry::Terminal
    }

    pub(crate) fn uses_stored_retry_policy(&self) -> bool {
        self.retry == Retry::StoredPolicy
    }

    /// Whether the error reports a handler panic, which fails the attempt even after a shutdown.
    pub(crate) fn is_panic(&self) -> bool {
        self.panic
    }

    /// Whether the error is the suspension of a durable call, which the handler returned as is.
    pub(crate) fn is_suspension(&self) -> bool {
        self.suspension
    }

    pub(crate) fn is_operation_failure(&self) -> bool {
        !self.durable && !self.suspension && !self.panic && self.retry == Retry::Worker
    }

    pub fn named(name: impl Into<String>, message: impl Into<String>) -> Self {
        Self { name: Some(name.into()), ..Self::new(message) }
    }

    pub(crate) fn from_panic(
        task_type: &str,
        batch: bool,
        panic: Box<dyn std::any::Any + Send>,
    ) -> Self {
        let detail = panic
            .downcast_ref::<&str>()
            .map(|value| (*value).to_owned())
            .or_else(|| panic.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "non-string panic".into());
        let kind = if batch { "batch handler" } else { "handler" };
        let message = format!("{kind} for {task_type} panicked: {detail}");
        Self { panic: true, ..Self::named("HandlerPanic", message) }
    }
}

impl fmt::Display for HandlerError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.name {
            Some(name) => write!(formatter, "{name}: {}", self.message),
            None => formatter.write_str(&self.message),
        }
    }
}

impl<E: std::error::Error + 'static> From<E> for HandlerError {
    fn from(error: E) -> Self {
        let mut source: Option<&(dyn std::error::Error + 'static)> = Some(&error);
        let mut durable = false;
        // Error implementations can expose cyclic source chains, so conversion stays bounded.
        for _ in 0..16 {
            let Some(current) = source else { break };
            let error_kind = current.downcast_ref::<crate::Error>();
            if let Some(crate::Error::Suspended) = error_kind {
                return Self { suspension: true, ..Self::new(error.to_string()) };
            }
            if let Some(crate::Error::CheckpointInputConflict { .. }) = error_kind {
                let name = "CheckpointInputConflictError";
                return Self { retry: Retry::Terminal, ..Self::named(name, error.to_string()) };
            }
            if let Some(crate::Error::CheckpointPermitConflict { .. }) = error_kind {
                let name = "CheckpointPermitConflictError";
                return Self { retry: Retry::Terminal, ..Self::named(name, error.to_string()) };
            }
            if let Some(crate::Error::CheckpointPermitConfiguration { .. }) = error_kind {
                return Self {
                    retry: Retry::StoredPolicy,
                    ..Self::named("CheckpointPermitConfigurationError", error.to_string())
                };
            }
            // Not replay conflicts, but terminal: a retry replays the same child calls and gets
            // the same refusal (SM-2025). The envelope keeps the generic name of these errors.
            if let Some(
                crate::Error::LimitExceeded {
                    operation: crate::Operation::RunChild | crate::Operation::RunChildren,
                    ..
                }
                | crate::Error::ChildResultLimitExceeded { .. },
            ) = error_kind
            {
                return Self { retry: Retry::Terminal, ..Self::new(error.to_string()) };
            }
            // Not a replay conflict, but terminal for the same reason: a retry runs the operation
            // of the checkpoint again and still cannot store its value (SM-1982).
            if let Some(crate::Error::CheckpointValueSizeLimit { .. }) = error_kind {
                let name = "CheckpointValueSizeLimitError";
                return Self { retry: Retry::Terminal, ..Self::named(name, error.to_string()) };
            }
            if let Some(crate::Error::Conflict { operation, .. }) = error_kind {
                let name = match operation {
                    crate::Operation::Checkpoint => Some("CheckpointConflictError"),
                    crate::Operation::RegisterCompensation => Some("CompensationConflictError"),
                    crate::Operation::PublishTaskState => Some("TaskStateConflictError"),
                    crate::Operation::ReceiveUpdate | crate::Operation::AcknowledgeUpdate => {
                        Some("TaskUpdateConflictError")
                    }
                    crate::Operation::Sleep => Some("WaitConflictError"),
                    crate::Operation::RunChild | crate::Operation::RunChildren => {
                        Some("ChildConflictError")
                    }
                    crate::Operation::WaitForHuman => Some("HumanWaitConflictError"),
                    crate::Operation::ReceiveSignal => Some("SignalReceiveConflictError"),
                    _ => None,
                };
                if let Some(name) = name {
                    return Self { retry: Retry::Terminal, ..Self::named(name, error.to_string()) };
                }
            }
            if let Some(crate::Error::DurableRefusal {
                operation: crate::Operation::RetryCheckpoint,
                status,
                ..
            }) = error_kind
            {
                let name = match status.as_str() {
                    "input_conflict" => Some("CheckpointInputConflictError"),
                    "policy_conflict" => Some("CheckpointRetryPolicyConflictError"),
                    "exhausted" => Some("CheckpointRetryExhaustedError"),
                    _ => None,
                };
                if let Some(name) = name {
                    return Self { retry: Retry::Terminal, ..Self::named(name, error.to_string()) };
                }
            }
            durable |= error_kind.is_some();
            source = current.source();
        }
        Self { durable, ..Self::new(error.to_string()) }
    }
}

/// Bounds one process-local batch rendezvous.
#[derive(Clone, Copy, Debug)]
#[non_exhaustive]
pub struct BatchOptions {
    /// Between 1 and 100, and no larger than the worker's concurrency.
    pub max_size: usize,
    /// How long the first member waits for more, in whole milliseconds up to 60 seconds.
    pub linger: Duration,
}

impl BatchOptions {
    /// Batches of at most `max_size` tasks, where the first member waits up to `linger` for more.
    pub fn new(max_size: usize, linger: Duration) -> Self {
        Self { max_size, linger }
    }
}

/// One claimed member of a batch and its independent fenced context.
#[derive(Debug)]
#[non_exhaustive]
pub struct BatchItem<P> {
    pub payload: P,
    pub context: BatchHandlerContext,
}

/// One member's explicit outcome, returned by position.
#[derive(Debug)]
pub enum BatchResult<R> {
    Succeeded(R),
    Failed(HandlerError),
}

pub(crate) type HandlerResult = Result<Value, HandlerError>;
pub(crate) type ErasedHandler =
    Arc<dyn Fn(Value, HandlerContext) -> BoxFuture<'static, HandlerResult> + Send + Sync>;

/// Decodes a payload, or fails the attempt through the retry policy.
pub(crate) fn decode<P: serde::de::DeserializeOwned>(payload: Value) -> Result<P, HandlerError> {
    serde_json::from_value(payload)
        .map_err(|error| HandlerError::named("PayloadDecodeError", error.to_string()))
}

pub(crate) fn encode<R: serde::Serialize>(result: R) -> HandlerResult {
    crate::context::finite_json(&result, "handler result")
        .map_err(|error| HandlerError::named("ResultEncodeError", error.to_string()))
}
