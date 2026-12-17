//! The crate's one structured error type (ADR 0074).
use std::fmt;
use std::time::Duration;

use serde::Deserialize;
use uuid::Uuid;

use crate::compatibility::CompatibilityCode;

/// The client or worker call that observed a protocol outcome.
#[non_exhaustive]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operation {
    Enqueue,
    Cancel,
    TerminateTask,
    SendSignal,
    SendInboxSignal,
    CompleteHumanWait,
    Health,
    SyncSchedules,
    SyncContracts,
    Redrive,
    Claim,
    Complete,
    Fail,
    Heartbeat,
    Release,
    RegisterWorker,
    Maintenance,
    Checkpoint,
    RegisterCompensation,
    RetryCheckpoint,
    PublishTaskState,
    GetTaskState,
    RequestTaskUpdate,
    GetTaskUpdate,
    ReceiveUpdate,
    AcknowledgeUpdate,
    Sleep,
    WaitForSignal,
    ReceiveSignal,
    WaitForHuman,
    RunChild,
    RunChildren,
    Progress,
    Cooldown,
    ContinueAsNew,
    AddToTaskGroup,
}

impl fmt::Display for Operation {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::Enqueue => "enqueue",
            Self::Cancel => "cancel",
            Self::TerminateTask => "terminate task",
            Self::SendSignal => "send signal",
            Self::SendInboxSignal => "send inbox signal",
            Self::CompleteHumanWait => "complete human wait",
            Self::Health => "health",
            Self::SyncSchedules => "sync schedules",
            Self::SyncContracts => "sync contracts",
            Self::Redrive => "redrive",
            Self::Claim => "claim",
            Self::Complete => "complete",
            Self::Fail => "fail",
            Self::Heartbeat => "heartbeat",
            Self::Release => "release",
            Self::RegisterWorker => "register worker",
            Self::Maintenance => "maintenance",
            Self::Checkpoint => "checkpoint",
            Self::RegisterCompensation => "register compensation",
            Self::RetryCheckpoint => "retry checkpoint",
            Self::PublishTaskState => "publish task state",
            Self::GetTaskState => "get task state",
            Self::RequestTaskUpdate => "request task update",
            Self::GetTaskUpdate => "get task update",
            Self::ReceiveUpdate => "receive update",
            Self::AcknowledgeUpdate => "acknowledge update",
            Self::Sleep => "sleep",
            Self::WaitForSignal => "wait for signal",
            Self::ReceiveSignal => "receive signal",
            Self::WaitForHuman => "wait for human",
            Self::RunChild => "run child",
            Self::RunChildren => "run children",
            Self::Progress => "progress",
            Self::Cooldown => "cooldown",
            Self::ContinueAsNew => "continue as new",
            Self::AddToTaskGroup => "add to task group",
        })
    }
}

/// Why a cancellation token fired.
#[non_exhaustive]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CancelReason {
    Requested,
    DeadlineExceeded,
    ExecutionTimeout,
    LeaseLost,
    Suspended,
    Shutdown,
}

/// PostgreSQL's retained-key conflict diagnosis for SQLSTATE `P1001`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
#[non_exhaustive]
pub struct IdempotencyConflictDetails {
    pub scope: String,
    pub key_preview: String,
    pub key_digest: String,
    pub key_length: i64,
    pub existing_task_id: String,
    pub ordinal: i64,
    pub conflicting_fields: Vec<String>,
    pub stored_request_digest: String,
    pub rejected_request_digest: String,
}

/// PostgreSQL's bounded description of a rejected cycle, SQLSTATE `P1003`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
#[non_exhaustive]
pub struct DependencyCycleDetails {
    pub dependent_task_id: String,
    pub prerequisite_task_id: String,
    pub cycle_task_ids: Vec<String>,
    pub truncated: bool,
}

/// PostgreSQL's dependency limit diagnosis, SQLSTATE `P1005`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
#[non_exhaustive]
pub struct DependencyLimitDetails {
    pub task_id: String,
    /// `prerequisites`, `dependents`, or `unresolved_dependents`.
    pub limit: String,
    pub max: i64,
}

/// PostgreSQL's retained-request conflict diagnosis for a redrive, SQLSTATE `P1002`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
#[non_exhaustive]
pub struct RedriveConflictDetails {
    pub source_task_id: String,
    pub existing_target_task_id: Option<String>,
    pub request_id_preview: String,
    pub request_id_digest: String,
    pub request_id_length: i64,
    pub conflicting_fields: Vec<String>,
    pub stored_request_digest: String,
    pub rejected_request_digest: String,
}

/// PostgreSQL's fast-tier refusal, SQLSTATE `P1007`.
#[derive(Deserialize)]
struct FastTierDetails {
    queue: String,
    feature: String,
    ordinal: Option<i64>,
}

/// PostgreSQL's retained-request conflict diagnosis for a queue purge, SQLSTATE `P1006`.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
#[non_exhaustive]
pub struct PurgeConflictDetails {
    pub queue: String,
    pub request_id_preview: String,
    pub request_id_digest: String,
    pub request_id_length: i64,
    pub conflicting_fields: Vec<String>,
    pub stored_request_digest: String,
    pub rejected_request_digest: String,
}

/// PostgreSQL's refusal of a task group add, SQLSTATE `P1008`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct TaskGroupClosedDetails {
    pub group_id: String,
    /// `open`, `sealed`, or `finished`.
    pub state: String,
    /// `sealed`, `finished`, `canceled`, or `not_running_member`.
    pub reason: String,
}

/// A DETAIL that does not parse still names the refusal, as in the TypeScript SDK.
impl Default for TaskGroupClosedDetails {
    fn default() -> Self {
        Self { group_id: "unknown".into(), state: "finished".into(), reason: "finished".into() }
    }
}

/// PostgreSQL's task group member limit diagnosis, SQLSTATE `P1009`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct TaskGroupLimitDetails {
    pub group_id: String,
    pub limit: i64,
    pub total: i64,
    pub requested: i64,
}

impl Default for TaskGroupLimitDetails {
    fn default() -> Self {
        Self {
            group_id: "unknown".into(),
            limit: crate::task_groups::MAX_TASK_GROUP_MEMBERS.into(),
            total: 0,
            requested: 0,
        }
    }
}

/// PostgreSQL's diagnosis of an enqueue idempotency hit outside the group, SQLSTATE `P1010`.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct TaskGroupMembershipConflictDetails {
    pub group_id: String,
    pub task_id: String,
    pub ordinal: i64,
    /// The group the existing task belongs to, or `None`.
    pub member_of: Option<String>,
}

impl Default for TaskGroupMembershipConflictDetails {
    fn default() -> Self {
        Self { group_id: "unknown".into(), task_id: "unknown".into(), ordinal: 0, member_of: None }
    }
}

#[non_exhaustive]
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("workhorse compatibility check refused: {code}")]
    Compatibility { code: CompatibilityCode },
    #[error("{operation} lost the lease for task {task_id}")]
    LeaseLost { task_id: Uuid, operation: Operation },
    #[error("{operation} {name} conflicts with a different retained request")]
    Conflict { operation: Operation, name: String },
    #[error("{operation} {name} refused: {status}")]
    DurableRefusal { operation: Operation, name: String, status: String },
    /// A checkpoint name is stored with the fingerprint of a different input (ADR 0098). The
    /// stored value is the result of another input, so a retry of the same handler cannot succeed.
    #[error("Checkpoint {name} for task {task_id} stores the result of a different input")]
    CheckpointInputConflict {
        task_id: Uuid,
        name: String,
        stored_fingerprint: String,
        requested_fingerprint: String,
    },
    #[error("Checkpoint {name} cannot charge the task budget {budget} (cost {cost}): {reason}")]
    CheckpointPermitConflict { name: String, budget: String, cost: u32, reason: String },
    #[error("Checkpoint {name} cannot charge budget {budget} (cost {cost}): {reason}")]
    CheckpointPermitConfiguration { name: String, budget: String, cost: u32, reason: String },
    /// PostgreSQL cannot store a checkpoint value, because its jsonb text is above the limit. The
    /// operation already ran, and a retry would run it again with its effects, so the worker fails
    /// the task without a retry (SM-1982).
    #[error(
        "Checkpoint {name} for task {task_id} has {actual_bytes} bytes of jsonb text, above its limit of {max_bytes} bytes"
    )]
    CheckpointValueSizeLimit { task_id: Uuid, name: String, actual_bytes: i64, max_bytes: i64 },
    #[error("{operation} {name} exceeded its limit")]
    LimitExceeded { operation: Operation, name: String },
    #[error("{operation} {name} is already waiting")]
    AlreadyWaiting { operation: Operation, name: String },
    #[error("child result of {result_bytes} bytes exceeds the {limit_bytes} byte limit")]
    ChildResultLimitExceeded { result_bytes: i64, limit_bytes: i64 },
    #[error("progress is rate limited; retry after {retry_after:?}")]
    ProgressRateLimited { retry_after: Duration },
    #[error("PostgreSQL rejected a materially different idempotent enqueue")]
    EnqueueIdempotencyConflict { details: Box<IdempotencyConflictDetails> },
    #[error("PostgreSQL rejected a cyclic task dependency")]
    DependencyCycle { details: Box<DependencyCycleDetails> },
    #[error("PostgreSQL rejected a task dependency limit")]
    DependencyLimitExceeded { details: Box<DependencyLimitDetails> },
    #[error("PostgreSQL rejected a materially different idempotent redrive")]
    RedriveIdempotencyConflict { details: Box<RedriveConflictDetails> },
    #[error("PostgreSQL rejected a materially different idempotent queue purge")]
    PurgeIdempotencyConflict { details: Box<PurgeConflictDetails> },
    /// A request and a queue's tier disagree (ADR 0077). Either a fast-tier queue refused a
    /// full-tier feature, or a call that only the fast tier supports named a full-tier queue.
    /// `ordinal` is the 1-based position of the rejected request in an enqueue batch.
    #[error("Fast-tier queue {queue} does not support {feature}")]
    FastTierUnsupported { queue: String, feature: String, ordinal: Option<i64> },
    /// The task group does not accept tasks: it is sealed, finished, or canceled, or the caller is
    /// not a running member task (ADR 0095).
    #[error("Task group {} does not accept tasks ({})", details.group_id, details.reason)]
    TaskGroupClosed { details: Box<TaskGroupClosedDetails> },
    #[error("Task group {} holds {} tasks and accepts at most {}", details.group_id, details.total, details.limit)]
    TaskGroupLimitExceeded { details: Box<TaskGroupLimitDetails> },
    #[error("Enqueue idempotency returned task {}, which is not a member of task group {}", details.task_id, details.group_id)]
    TaskGroupMembershipConflict { details: Box<TaskGroupMembershipConflictDetails> },
    /// A task type or a queue name has more than 256 UTF-8 bytes (ADR 0133). Workhorse returns
    /// it before it sends a statement. `kind` is `"task type"` or `"queue name"`.
    #[error("{kind} must contain at most {max_bytes} UTF-8 bytes, but it contains {actual_bytes}")]
    NameSizeLimit { kind: &'static str, actual_bytes: usize, max_bytes: usize },
    /// A redrive would copy a stored task type with more than 256 UTF-8 bytes (ADR 0133).
    #[non_exhaustive]
    #[error(
        "task type must contain at most {max_bytes} UTF-8 bytes, but it contains {actual_bytes}"
    )]
    RedriveNameSizeLimit { source_task_id: Uuid, actual_bytes: usize, max_bytes: usize },
    #[error("{task_type} payload does not satisfy contract version {version}")]
    ContractValidation { task_type: String, version: String },
    #[error("{task_type} contract version {version} is unavailable")]
    ContractUnavailable { task_type: String, version: String },
    #[error("contract policy changed again while retrying enqueue")]
    ContractPolicyChanged,
    #[error(
        "signal {name} for task {task_id} received a different request for a retained idempotency key"
    )]
    SignalIdempotencyConflict { task_id: Uuid, name: String },
    #[error(
        "human wait {name} for task {task_id} received a different completion for a retained idempotency key"
    )]
    HumanWaitIdempotencyConflict { task_id: Uuid, name: String },
    #[error("{operation} returned unexpected status {status:?}")]
    UnexpectedStatus { operation: Operation, status: String },
    #[error("task cancelled: {0:?}")]
    Cancelled(CancelReason),
    #[error("shutdown grace elapsed with {abandoned} tasks still running")]
    ShutdownIncomplete { abandoned: usize },
    #[error("postgres: {0}")]
    Postgres(#[from] tokio_postgres::Error),
    #[error("database: {source}")]
    Database {
        sqlstate: Option<String>,
        detail: Option<String>,
        #[source]
        source: Box<dyn std::error::Error + Send + Sync>,
    },
    #[error("pool: {0}")]
    Pool(#[from] deadpool_postgres::PoolError),
    #[error("json: {0}")]
    Json(#[from] serde_json::Error),
    #[error("{0}")]
    InvalidArgument(String),
    #[doc(hidden)]
    #[error("task suspended")]
    Suspended,
}

impl Error {
    /// Preserves a transport error and its structured server diagnostics, without message parsing.
    pub fn database(
        sqlstate: Option<&str>,
        detail: Option<&str>,
        source: impl std::error::Error + Send + Sync + 'static,
    ) -> Self {
        Self::Database {
            sqlstate: sqlstate.map(str::to_owned),
            detail: detail.map(str::to_owned),
            source: Box::new(source),
        }
    }

    pub(crate) fn invalid(message: impl Into<String>) -> Self {
        Self::InvalidArgument(message.into())
    }

    /// The name of the variant, such as `Postgres` or `Pool`, as the `error.type` of a log record.
    /// An alert can then match the kind of the failure without parsing its text.
    pub(crate) fn type_name(&self) -> String {
        let debug = format!("{self:?}");
        let end =
            debug.find(|c: char| !c.is_ascii_alphanumeric() && c != '_').unwrap_or(debug.len());
        debug[..end].to_owned()
    }

    /// A copy for a concurrent caller that shared this call; driver errors keep only their text.
    pub(crate) fn share(&self) -> Self {
        match self {
            Self::LeaseLost { task_id, operation } => {
                Self::LeaseLost { task_id: *task_id, operation: *operation }
            }
            Self::Conflict { operation, name } => {
                Self::Conflict { operation: *operation, name: name.clone() }
            }
            Self::DurableRefusal { operation, name, status } => Self::DurableRefusal {
                operation: *operation,
                name: name.clone(),
                status: status.clone(),
            },
            Self::CheckpointInputConflict {
                task_id,
                name,
                stored_fingerprint,
                requested_fingerprint,
            } => Self::CheckpointInputConflict {
                task_id: *task_id,
                name: name.clone(),
                stored_fingerprint: stored_fingerprint.clone(),
                requested_fingerprint: requested_fingerprint.clone(),
            },
            Self::CheckpointValueSizeLimit { task_id, name, actual_bytes, max_bytes } => {
                Self::CheckpointValueSizeLimit {
                    task_id: *task_id,
                    name: name.clone(),
                    actual_bytes: *actual_bytes,
                    max_bytes: *max_bytes,
                }
            }
            Self::LimitExceeded { operation, name } => {
                Self::LimitExceeded { operation: *operation, name: name.clone() }
            }
            Self::AlreadyWaiting { operation, name } => {
                Self::AlreadyWaiting { operation: *operation, name: name.clone() }
            }
            Self::ChildResultLimitExceeded { result_bytes, limit_bytes } => {
                Self::ChildResultLimitExceeded {
                    result_bytes: *result_bytes,
                    limit_bytes: *limit_bytes,
                }
            }
            Self::ProgressRateLimited { retry_after } => {
                Self::ProgressRateLimited { retry_after: *retry_after }
            }
            Self::UnexpectedStatus { operation, status } => {
                Self::UnexpectedStatus { operation: *operation, status: status.clone() }
            }
            Self::FastTierUnsupported { queue, feature, ordinal } => Self::FastTierUnsupported {
                queue: queue.clone(),
                feature: feature.clone(),
                ordinal: *ordinal,
            },
            Self::Cancelled(reason) => Self::Cancelled(*reason),
            Self::Suspended => Self::Suspended,
            other => Self::InvalidArgument(other.to_string()),
        }
    }

    /// The SQLSTATE of a PostgreSQL error, if this is one.
    pub fn sqlstate(&self) -> Option<&str> {
        match self {
            Self::Database { sqlstate, .. } => sqlstate.as_deref(),
            Self::Postgres(error) => error.code().map(|code| code.code()),
            Self::Pool(deadpool_postgres::PoolError::Backend(error)) => {
                error.code().map(|code| code.code())
            }
            _ => None,
        }
    }

    /// The structured variant for SQLSTATE `P1007`; a DETAIL that does not parse still names the
    /// refusal, so a caller can branch on the variant.
    fn fast_tier(detail: &str) -> Self {
        let details = serde_json::from_str::<FastTierDetails>(detail).unwrap_or(FastTierDetails {
            queue: "unknown".into(),
            feature: "unknown".into(),
            ordinal: None,
        });
        Self::FastTierUnsupported {
            queue: details.queue,
            feature: details.feature,
            ordinal: details.ordinal,
        }
    }

    /// Maps SQLSTATE `P1007` to [`Error::FastTierUnsupported`] and leaves every other error as is.
    pub(crate) fn translate_fast_tier(self) -> Self {
        let database = match &self {
            Self::Postgres(error) => error.as_db_error(),
            Self::Pool(deadpool_postgres::PoolError::Backend(error)) => error.as_db_error(),
            _ => None,
        };
        match database {
            Some(database) if database.code().code() == "P1007" => {
                Self::fast_tier(database.detail().unwrap_or("{}"))
            }
            _ => self,
        }
    }

    /// Maps SQLSTATE `P1001`, `P1003`, `P1005`, `P1007` and the task group refusals `P1008`,
    /// `P1009` and `P1010` to their structured variants.
    pub(crate) fn translate_enqueue_error(self) -> Self {
        let diagnostics = match &self {
            Self::Database { sqlstate: Some(code), detail, .. } => {
                Some((code.as_str(), detail.as_deref().unwrap_or("{}")))
            }
            Self::Postgres(error) => error
                .as_db_error()
                .map(|database| (database.code().code(), database.detail().unwrap_or("{}"))),
            _ => None,
        };
        let Some((code, detail)) = diagnostics else {
            return self;
        };
        match code {
            "P1001" => Self::EnqueueIdempotencyConflict {
                details: Box::new(serde_json::from_str(detail).unwrap_or_default()),
            },
            "P1003" => Self::DependencyCycle {
                details: Box::new(serde_json::from_str(detail).unwrap_or_default()),
            },
            "P1005" => Self::DependencyLimitExceeded {
                details: Box::new(serde_json::from_str(detail).unwrap_or_default()),
            },
            "P1007" => Self::fast_tier(detail),
            "P1008" => Self::TaskGroupClosed {
                details: Box::new(serde_json::from_str(detail).unwrap_or_default()),
            },
            "P1009" => Self::TaskGroupLimitExceeded {
                details: Box::new(serde_json::from_str(detail).unwrap_or_default()),
            },
            "P1010" => Self::TaskGroupMembershipConflict {
                details: Box::new(serde_json::from_str(detail).unwrap_or_default()),
            },
            _ => self,
        }
    }

    /// Maps the redrive size refusal, SQLSTATE `P1002`, `P1006` and `P1007` to their structured variants.
    pub(crate) fn translate_admin(self) -> Self {
        let database = match &self {
            Self::Postgres(error) => error.as_db_error(),
            Self::Pool(deadpool_postgres::PoolError::Backend(error)) => error.as_db_error(),
            _ => None,
        };
        let Some((code, detail)) =
            database.map(|database| (database.code().code(), database.detail().unwrap_or("{}")))
        else {
            return self;
        };
        match code {
            "P0001" => {
                #[derive(Deserialize)]
                #[serde(rename_all = "camelCase")]
                struct Refusal {
                    redrive_source_task_id: Uuid,
                    actual_bytes: usize,
                }
                match serde_json::from_str::<Refusal>(detail) {
                    Ok(refusal) if refusal.actual_bytes > crate::names::MAX_NAME_BYTES => {
                        Self::RedriveNameSizeLimit {
                            source_task_id: refusal.redrive_source_task_id,
                            actual_bytes: refusal.actual_bytes,
                            max_bytes: crate::names::MAX_NAME_BYTES,
                        }
                    }
                    _ => self,
                }
            }
            "P1002" => Self::RedriveIdempotencyConflict {
                details: Box::new(serde_json::from_str(detail).unwrap_or_default()),
            },
            "P1006" => Self::PurgeIdempotencyConflict {
                details: Box::new(serde_json::from_str(detail).unwrap_or_default()),
            },
            "P1007" => Self::fast_tier(detail),
            _ => self,
        }
    }
}
