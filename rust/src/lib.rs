//! Workhorse Rust client.
//!
//! PostgreSQL owns queue state and every lifecycle decision. This crate issues the versioned
//! protocol calls through a caller-supplied [`Executor`], so a transaction executor makes a
//! call part of the caller's transaction.
// The scratch database support of the integration tests names this crate `workhorse`, and the
// heartbeat round tests use it.
#[cfg(test)]
extern crate self as workhorse;

/// The integration tests that read worker state that this crate keeps private. They compile as unit
/// tests of the crate, so no published item has to expose that state.
#[cfg(test)]
#[path = "../tests/crate_private/mod.rs"]
mod crate_private_tests;

mod admin;
mod checkpoint_input;
mod children;
pub mod compatibility;
mod context;
pub mod contracts;
#[cfg(feature = "dashboard")]
pub mod dashboard;
mod enqueue;
mod error;
mod fenced_write;
mod names;
pub mod policies;
mod queue;
pub mod schema;
mod sql_catalogue_generated;
#[cfg(feature = "sqlx")]
mod sqlx_transport;
mod stdout_log;
mod task_groups;
mod task_updates;
mod telemetry;
mod types;
mod value_size;
mod waits;
mod worker;

pub use admin::*;
pub use checkpoint_input::checkpoint_input_fingerprint;
pub use children::{ChildOutcome, ChildTaskRequest, FailureEnvelope};
pub use context::{
    BatchHandlerContext, CheckpointPermit, CompensationRegistration, CompensationStatus,
    CompensationTask, HandlerContext,
};
pub use deadpool_postgres;
pub use enqueue::{
    EnqueueBind, EnqueueClient, EnqueueColumn, EnqueueColumnType, EnqueueQuery, EnqueueRow,
    EnqueueTransport, EnqueueValue,
};
pub use error::{
    CancelReason, DependencyCycleDetails, DependencyLimitDetails, Error,
    IdempotencyConflictDetails, Operation, PurgeConflictDetails, RedriveConflictDetails,
    TaskGroupClosedDetails, TaskGroupLimitDetails, TaskGroupMembershipConflictDetails,
};
pub use queue::{Executor, Queue};
pub use sql_catalogue_generated::{
    CLIENT_PROTOCOL_VERSION, MAXIMUM_SCHEMA_VERSION as MAX_SCHEMA_VERSION, MAX_ENQUEUE_BATCH_SIZE,
    MINIMUM_SCHEMA_VERSION as MIN_SCHEMA_VERSION,
};
#[cfg(feature = "sqlx")]
pub use sqlx;
pub use task_groups::*;
pub use task_updates::*;
pub use types::*;
pub use waits::{HumanOutcome, SignalOutcome};
pub use worker::{
    run_worker_process, BatchItem, BatchOptions, BatchResult, CancellationToken, ClaimedTask,
    HandlerError, ListenTls, RegistrationErrorHook, RetryDelay, Worker, WorkerOptions,
};
