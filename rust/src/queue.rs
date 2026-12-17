//! The client: a sealed executor abstraction and the `Queue` that issues protocol calls.
use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::sync::Arc;

use chrono::{DateTime, Duration, Utc};
use serde::Serialize;
use serde_json::{json, Map, Value};
use tokio_postgres::types::ToSql;
use tokio_postgres::{Client, NoTls, Row};
use uuid::Uuid;

use crate::contracts::{load_contract, PayloadContract, TaskTypeContracts};
use crate::enqueue::{EnqueueClient, TokioTransport};
use crate::fenced_write::fenced_rows;
use crate::names::check_enqueue_names;
use crate::policies::{
    self, Budget, BudgetDefinition, ConcurrencyPolicy, ConcurrencyPolicyDefinition,
    RateLimitPolicy, RateLimitPolicyDefinition,
};
use crate::sql_catalogue_generated as sql;
use crate::types::*;
use crate::value_size::jsonb_text_bytes;
use crate::{Error, Operation};

const DEFAULT_MAX_ATTEMPTS: i32 = 25;
const MAX_ATTEMPTS_LIMIT: i32 = 100;
const MAX_TASK_DEPENDENCIES: usize = 100;
const MAX_EXTERNAL_VALUE_BYTES: usize = 65_536;

pub(crate) mod private {
    use std::future::Future;

    use tokio_postgres::types::ToSql;
    use tokio_postgres::Row;

    use crate::Error;

    /// Proof that a call comes from inside the crate. Its field is private, so no caller outside
    /// the crate can build one.
    pub struct Token(pub(super) ());

    /// The protocol calls of an [`Executor`](super::Executor). A generic caller outside the crate
    /// can see this trait through the bound, so each method takes a [`Token`] that only the crate
    /// can build. Crate code calls the methods of [`Rows`](super::Rows) instead.
    pub trait Sealed {
        /// Runs one statement and returns its rows.
        fn sealed_rows(
            &self,
            token: Token,
            statement: &str,
            params: &[&(dyn ToSql + Sync)],
        ) -> impl Future<Output = Result<Vec<Row>, Error>> + Send;

        /// The pool that a dashboard read takes one connection from, to run the read in a
        /// bounded transaction of its own. A client or a caller transaction has none.
        #[cfg(feature = "dashboard")]
        fn read_pool(&self, _: Token) -> Option<&deadpool_postgres::Pool> {
            None
        }
    }
}

/// A PostgreSQL connection, pool or transaction the client can issue protocol calls through.
///
/// Implemented for `tokio_postgres` clients and transactions and for `deadpool_postgres`
/// pools, pooled clients and transactions. A transaction executor makes every call part of
/// the caller's transaction; the caller commits or rolls it back.
pub trait Executor: private::Sealed + Send + Sync {}

/// The statements of an executor, for code inside the crate.
pub(crate) trait Rows: private::Sealed {
    /// Runs one statement and returns its rows.
    fn rows(
        &self,
        statement: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> impl Future<Output = Result<Vec<Row>, Error>> + Send {
        self.sealed_rows(private::Token(()), statement, params)
    }

    /// The pool that a dashboard read takes one connection from, if the executor has one.
    #[cfg(feature = "dashboard")]
    fn dashboard_read_pool(&self) -> Option<&deadpool_postgres::Pool> {
        self.read_pool(private::Token(()))
    }
}

impl<T: private::Sealed + ?Sized> Rows for T {}

macro_rules! client_executor {
    ($($ty:ty),+) => {$(
        impl private::Sealed for $ty {
            async fn sealed_rows(&self, _: private::Token, statement: &str, params: &[&(dyn ToSql + Sync)]) -> Result<Vec<Row>, Error> {
                Ok(self.query(statement, params).await?)
            }
        }
        impl Executor for $ty {}
    )+};
}

client_executor!(
    Client,
    tokio_postgres::Transaction<'_>,
    deadpool_postgres::Object,
    deadpool_postgres::Transaction<'_>
);

impl Executor for deadpool_postgres::Pool {}
impl private::Sealed for deadpool_postgres::Pool {
    #[cfg(feature = "dashboard")]
    fn read_pool(&self, _: private::Token) -> Option<&deadpool_postgres::Pool> {
        Some(self)
    }

    async fn sealed_rows(
        &self,
        _: private::Token,
        statement: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<Row>, Error> {
        let mut held = Discarded(Some(self.get().await?));
        let rows = held.0.as_ref().expect("held above").query(statement, params).await;
        // The statement finished, so the connection goes back to the pool as usual.
        drop(held.0.take());
        Ok(rows?)
    }
}

/// A pool whose checkout waits at most `wait` for a connection. The worker sends its own statements
/// through it, so a full pool cannot hold a worker statement without a deadline (ADR 0071, rule 8).
///
/// A gated pool asks `gate` for a permit after each checkout, immediately before the statement. If
/// the gate gives none, it sends nothing, returns the connection to the pool, and records the
/// refusal. The permit stays held until the statement ends. A claim uses the gate, so a heartbeat
/// connection lost while the claim waited for a connection stops the claim, and the reservation
/// stays valid while a claim statement runs (ADR 0071, rule 6). A deadlock resend checks out again,
/// so it asks the gate again.
pub(crate) struct BoundedPool<'a> {
    pool: &'a deadpool_postgres::Pool,
    wait: std::time::Duration,
    require_autocommit: bool,
    gate: Option<&'a (dyn Fn() -> Option<GatePermit> + Sync)>,
    refused: std::sync::atomic::AtomicBool,
}

/// What a gate gives one statement. The statement holds it until it ends.
pub(crate) type GatePermit = Box<dyn std::any::Any + Send>;

impl<'a> BoundedPool<'a> {
    pub(crate) fn new(pool: &'a deadpool_postgres::Pool, wait: std::time::Duration) -> Self {
        Self {
            pool,
            wait,
            require_autocommit: false,
            gate: None,
            refused: std::sync::atomic::AtomicBool::new(false),
        }
    }

    pub(crate) fn require_autocommit(mut self) -> Self {
        self.require_autocommit = true;
        self
    }

    /// The same pool, with a statement only while `gate` gives a permit.
    pub(crate) fn gated(mut self, gate: &'a (dyn Fn() -> Option<GatePermit> + Sync)) -> Self {
        self.gate = Some(gate);
        self
    }

    /// Whether a closed gate stopped a statement.
    pub(crate) fn refused(&self) -> bool {
        self.refused.load(std::sync::atomic::Ordering::SeqCst)
    }
}

impl Executor for BoundedPool<'_> {}
impl private::Sealed for BoundedPool<'_> {
    async fn sealed_rows(
        &self,
        _: private::Token,
        statement: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Vec<Row>, Error> {
        // Dropping the checkout of deadpool 0.13 before it returns gives the slot back to the pool.
        let connection =
            tokio::time::timeout(self.wait, self.pool.get()).await.map_err(|_| {
                deadpool_postgres::PoolError::Timeout(deadpool_postgres::TimeoutType::Wait)
            })??;
        let permit = match self.gate {
            Some(gate) => match gate() {
                Some(permit) => Some(permit),
                None => {
                    self.refused.store(true, std::sync::atomic::Ordering::SeqCst);
                    return Err(Error::invalid(
                        "the worker claims no task while its pool holds no heartbeat connection",
                    ));
                }
            },
            None => None,
        };
        let mut held = Discarded(Some(connection));
        let client = held.0.as_ref().expect("held above");
        if self.require_autocommit {
            check_autocommit(client).await?;
        }
        let rows = client.query(statement, params).await;
        // A dropped statement drops its connection first, then its permit.
        drop(held.0.take());
        drop(permit);
        Ok(rows?)
    }
}

async fn check_autocommit(client: &Client) -> Result<(), Error> {
    use tokio_postgres::error::SqlState;

    let Err(error) = client.batch_execute("DO $$ BEGIN COMMIT; END $$").await else {
        return Ok(());
    };
    match error.code() {
        Some(&SqlState::INVALID_TRANSACTION_TERMINATION | &SqlState::IN_FAILED_SQL_TRANSACTION) => {
            Err(Error::database(
                None,
                None,
                std::io::Error::other(
                    "checkpoint permit requires a connection outside a transaction",
                ),
            ))
        }
        _ => Err(error.into()),
    }
}

/// Runs one dashboard read in its own read-only transaction with a transaction-local
/// `statement_timeout` of `timeout_ms`.
///
/// PostgreSQL arms the statement timer when a statement starts, so the bound must be set before
/// the read and not inside it. The setting ends with the transaction. After a failed read the
/// transaction rolls back and the connection goes back to the pool; if the rollback fails, or the
/// future is dropped, the connection leaves the pool.
#[cfg(feature = "dashboard")]
pub(crate) async fn bounded_read(
    pool: &deadpool_postgres::Pool,
    timeout_ms: &str,
    statement: &str,
    params: &[&(dyn ToSql + Sync)],
) -> Result<Vec<Row>, Error> {
    let mut held = Discarded(Some(pool.get().await?));
    let client = held.0.as_mut().expect("held above");
    let transaction = client.build_transaction().read_only(true).start().await?;
    let result = async {
        transaction
            .query("SELECT set_config('statement_timeout', $1, true)", &[&timeout_ms])
            .await?;
        transaction.query(statement, params).await
    }
    .await;
    match result {
        Ok(rows) => {
            transaction.commit().await?;
            drop(held.0.take());
            Ok(rows)
        }
        Err(error) => {
            if transaction.rollback().await.is_ok() {
                drop(held.0.take());
            }
            Err(error.into())
        }
    }
}

/// Holds a pooled connection and removes it from the pool if dropped while still held.
///
/// Dropping a statement's future does not stop the statement. Returned to the pool, its connection
/// would make the next borrower wait behind it.
struct Discarded(Option<deadpool_postgres::Object>);

impl Drop for Discarded {
    fn drop(&mut self) {
        if let Some(connection) = self.0.take() {
            drop(deadpool_postgres::Object::take(connection));
        }
    }
}

impl<T: Executor + ?Sized> Executor for &T {}
impl<T: Executor + ?Sized> private::Sealed for &T {
    #[cfg(feature = "dashboard")]
    fn read_pool(&self, token: private::Token) -> Option<&deadpool_postgres::Pool> {
        (**self).read_pool(token)
    }

    fn sealed_rows(
        &self,
        token: private::Token,
        statement: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> impl Future<Output = Result<Vec<Row>, Error>> + Send {
        (**self).sealed_rows(token, statement, params)
    }
}

/// The Workhorse client. It checks schema compatibility before its first mutation.
pub struct Queue<E: Executor> {
    executor: E,
    enqueue: EnqueueClient,
}

impl Queue<Client> {
    /// Connects without TLS and drives the connection on the current Tokio runtime.
    pub async fn connect(url: &str, default_queue: impl Into<String>) -> Result<Self, Error> {
        let (client, connection) = tokio_postgres::connect(url, NoTls).await?;
        tokio::spawn(connection);
        Ok(Self::new(client, default_queue))
    }
}

impl<E: Executor> Queue<E> {
    /// A client that sends tasks without an explicit queue to `default_queue`.
    pub fn new(executor: E, default_queue: impl Into<String>) -> Self {
        Self { executor, enqueue: EnqueueClient::new(default_queue) }
    }

    pub fn default_queue(&self) -> &str {
        self.enqueue.default_queue()
    }

    pub fn executor(&self) -> &E {
        &self.executor
    }

    /// The enqueue preparation and contract cache this client shares with its task group calls.
    pub(crate) fn enqueue_client(&self) -> &EnqueueClient {
        &self.enqueue
    }

    /// Returns the executor, for example to commit a transaction.
    pub fn into_inner(self) -> E {
        self.executor
    }

    /// Runs the startup compatibility check once; a refusal is cached, a driver error is not.
    pub async fn assert_compatible(&self) -> Result<(), Error> {
        self.enqueue.assert_compatible(&mut TokioTransport(&self.executor)).await
    }

    /// Submits one task.
    pub async fn enqueue<P: Serialize + ?Sized>(
        &self,
        task_type: &str,
        payload: &P,
        options: EnqueueOptions,
    ) -> Result<EnqueueResult, Error> {
        self.enqueue.enqueue(&mut TokioTransport(&self.executor), task_type, payload, options).await
    }

    /// Submits one atomic batch and returns PostgreSQL's results in request order.
    pub async fn enqueue_many(
        &self,
        requests: Vec<EnqueueRequest>,
    ) -> Result<Vec<EnqueueResult>, Error> {
        self.enqueue.enqueue_many(&mut TokioTransport(&self.executor), requests).await
    }

    /// Requests cancellation; an active task stops at its next PostgreSQL-owned checkpoint.
    pub async fn cancel(
        &self,
        task_id: Uuid,
        requested_by: Option<&str>,
        reason: Option<&str>,
    ) -> Result<CancelResult, Error> {
        self.assert_compatible().await?;
        let rows = self.executor.rows(sql::CANCEL_V1, &[&task_id, &requested_by, &reason]).await?;
        let row = exactly_one(&rows, "cancel_v1")?;
        let status: &str = row.try_get("status")?;
        let state: Option<&str> = row.try_get("state")?;
        crate::telemetry::record_cancellation(status);
        log_cancellation_processed(task_id, state, status);
        Ok(CancelResult {
            status: parse_status(Operation::Cancel, status)?,
            task_id,
            state: state.map(|state| parse_status(Operation::Cancel, state)).transpose()?,
            current_attempt: row.try_get("current_attempt")?,
            requested_at: row.try_get("requested_at")?,
            requested_by: row.try_get("requested_by")?,
            reason: row.try_get("reason")?,
            finished_at: row.try_get("finished_at")?,
        })
    }

    /// Delivers a named signal to a task waiting for it.
    pub async fn send_signal<P: Serialize + ?Sized>(
        &self,
        task_id: Uuid,
        name: &str,
        payload: &P,
        options: DeliveryOptions,
    ) -> Result<SignalDeliveryResult, Error> {
        let row = self.deliver_signal(task_id, name, payload, &options, None).await?;
        Ok(SignalDeliveryResult {
            status: parse_status(Operation::SendSignal, row.try_get("status")?)?,
            task_id,
            name: name.into(),
            payload: row.try_get("payload")?,
            delivered_at: row.try_get("delivered_at")?,
            delivered_by: row.try_get("delivered_by")?,
        })
    }

    pub async fn send_inbox_signal<P: Serialize + ?Sized>(
        &self,
        task_id: Uuid,
        name: &str,
        payload: &P,
        options: DeliveryOptions,
        expected_handler_version: &str,
    ) -> Result<InboxSignalStatus, Error> {
        crate::names::check_handler_version(expected_handler_version).map_err(Error::invalid)?;
        let row = self
            .deliver_signal(task_id, name, payload, &options, Some(expected_handler_version))
            .await?;
        let status: InboxSignalStatus =
            parse_status(Operation::SendInboxSignal, row.try_get("status")?)?;
        log_signal_processed(task_id, name, status.as_str());
        Ok(status)
    }

    async fn deliver_signal<P: Serialize + ?Sized>(
        &self,
        task_id: Uuid,
        name: &str,
        payload: &P,
        options: &DeliveryOptions,
        expected_handler_version: Option<&str>,
    ) -> Result<Row, Error> {
        let payload = crate::context::finite_json(payload, "signal payload")?;
        validate_delivery("signal", "signal payload", name, &payload, options)?;
        let mut params: Vec<&(dyn ToSql + Sync)> =
            vec![&task_id, &name, &payload, &options.idempotency_key, &options.requested_by];
        let (statement, function) = if expected_handler_version.is_some() {
            params.push(&expected_handler_version);
            (sql::SEND_INBOX_SIGNAL_V1, "send_inbox_signal_v1")
        } else {
            (sql::SEND_SIGNAL_V2, "send_signal_v2")
        };
        let row = self.deliver(statement, function, &params).await?;
        let status: &str = row.try_get("status")?;
        if status == "conflict" {
            return Err(Error::SignalIdempotencyConflict { task_id, name: name.into() });
        }
        if expected_handler_version.is_none() {
            log_signal_processed(task_id, name, status);
        }
        Ok(row)
    }

    /// Records a human decision for a task waiting on it.
    pub async fn complete_human_wait<R: Serialize + ?Sized>(
        &self,
        task_id: Uuid,
        name: &str,
        result: &R,
        options: DeliveryOptions,
    ) -> Result<HumanWaitCompletionResult, Error> {
        let result = crate::context::finite_json(result, "human wait result")?;
        validate_delivery("human wait", "human wait result", name, &result, &options)?;
        let row = self
            .deliver(
                sql::COMPLETE_HUMAN_WAIT_V1,
                "complete_human_wait_v1",
                &[&task_id, &name, &result, &options.idempotency_key, &options.requested_by],
            )
            .await?;
        let status: &str = row.try_get("status")?;
        if status == "conflict" {
            return Err(Error::HumanWaitIdempotencyConflict { task_id, name: name.into() });
        }
        log_human_wait_processed(task_id, name, status);
        Ok(HumanWaitCompletionResult {
            status: parse_status(Operation::CompleteHumanWait, status)?,
            task_id,
            name: name.into(),
            payload: row.try_get("result")?,
            completed_at: row.try_get("completed_at")?,
            completed_by: row.try_get("completed_by")?,
        })
    }

    async fn deliver(
        &self,
        statement: &str,
        function: &str,
        params: &[&(dyn ToSql + Sync)],
    ) -> Result<Row, Error> {
        self.assert_compatible().await?;
        let mut rows = self.executor.rows(statement, params).await?;
        exactly_one(&rows, function)?;
        Ok(rows.remove(0))
    }

    /// PostgreSQL's queue health snapshot over the last day.
    pub async fn health(&self) -> Result<QueueHealth, Error> {
        self.assert_compatible().await?;
        let since = Utc::now() - Duration::hours(24);
        let rows = self.executor.rows(sql::QUEUE_HEALTH_V1, &[&since]).await?;
        match exactly_one(&rows, "queue_health_v1")?.try_get("snapshot")? {
            Value::Object(snapshot) => Ok(snapshot),
            _ => Err(Error::invalid("workhorse.queue_health_v1 returned a non-object snapshot")),
        }
    }

    /// Makes `definitions` the namespace's schedules; `prune` removes the rest.
    pub async fn sync_schedules(
        &self,
        namespace: &str,
        definitions: Vec<ScheduleDefinition>,
        prune: bool,
    ) -> Result<(), Error> {
        let mut document = definitions
            .iter()
            .enumerate()
            .map(|(index, definition)| {
                if !(-100..=100).contains(&definition.task.priority) {
                    return Err(Error::invalid(format!(
                        "schedule definition {}: invalid schedule definition: priority must be between -100 and 100",
                        index + 1
                    )));
                }
                if !(0..=MAX_ATTEMPTS_LIMIT).contains(&definition.task.max_attempts) {
                    return Err(Error::invalid(format!(
                        "schedule definition {}: invalid schedule definition: max attempts must be between 1 and 100, or 0 for the default",
                        index + 1
                    )));
                }
                let task = &definition.task;
                check_enqueue_names(
                    &task.task_type,
                    Some(
                        task.queue
                            .as_deref()
                            .filter(|queue| !queue.is_empty())
                            .unwrap_or(self.enqueue.default_queue()),
                    ),
                )?;
                let mut input = task_input(
            self.enqueue.default_queue(),
                    &task.task_type,
                    &task.payload,
                    task.queue.as_deref(),
                    task.priority,
                    task.concurrency_key.as_deref(),
                    task.max_attempts,
                    task.retry_policy.as_ref(),
                );
                input.insert("name".into(), json!(definition.name));
                input.insert("schedule".into(), json!(definition.schedule));
                input.insert("timezone".into(), json!(definition.timezone));
                input.insert("catchupPolicy".into(), json!(definition.catchup_policy));
                input.insert("enabled".into(), json!(definition.enabled));
                Ok(input)
            })
            .collect::<Result<Vec<_>, Error>>()?;
        self.assert_compatible().await?;
        // Each type's current contract comes from PostgreSQL, not the cache: firing an occurrence
        // never checks the contract policy, so a stale version would persist on every occurrence.
        let mut contracts = BTreeMap::new();
        for (definition, input) in definitions.iter().zip(document.iter_mut()) {
            let task_type = &definition.task.task_type;
            if !contracts.contains_key(task_type) {
                contracts
                    .insert(task_type.clone(), load_contract(&self.executor, task_type).await?);
            }
            let Some(contract) = &contracts[task_type] else {
                continue;
            };
            if !contract.validator.is_valid(&definition.task.payload) {
                return Err(Error::ContractValidation {
                    task_type: task_type.clone(),
                    version: contract.version.clone(),
                });
            }
            stamp_contract(input, contract);
        }
        let document = Value::Array(document.into_iter().map(Value::Object).collect());
        self.executor
            .rows(sql::SYNC_SCHEDULE_DEFINITIONS_V2, &[&namespace, &document, &prune])
            .await?;
        crate::telemetry::log_event!(
            info,
            event.name = "workhorse.schedules.synchronized",
            workhorse.schedule.namespace = namespace,
            workhorse.schedule.count = definitions.len(),
            "Recurring schedules synchronized"
        );
        Ok(())
    }

    /// Makes `contracts` PostgreSQL's contract definitions and validates later enqueues against them.
    pub async fn sync_contracts(
        &self,
        contracts: &BTreeMap<String, TaskTypeContracts>,
    ) -> Result<(), Error> {
        self.enqueue.sync_contracts(&mut TokioTransport(&self.executor), contracts).await
    }

    /// Stores `definitions` for `namespace`. A sync that PostgreSQL aborts as a deadlock victim is
    /// sent again, as a fenced write is.
    pub async fn sync_concurrency_policies(
        &self,
        namespace: &str,
        definitions: &[ConcurrencyPolicyDefinition],
        prune: bool,
    ) -> Result<Vec<ConcurrencyPolicy>, Error> {
        let document = policies::concurrency_document(definitions);
        self.assert_compatible().await?;
        let rows = fenced_rows(
            &self.executor,
            sql::SYNC_CONCURRENCY_POLICIES_V1,
            &[&namespace, &document, &prune],
        )
        .await?;
        Ok(rows.iter().map(policies::concurrency_policy).collect::<Result<_, _>>()?)
    }

    pub async fn sync_rate_limit_policies(
        &self,
        namespace: &str,
        definitions: &[RateLimitPolicyDefinition],
        prune: bool,
    ) -> Result<Vec<RateLimitPolicy>, Error> {
        let document = policies::rate_limit_document(definitions);
        self.sync_policies(
            sql::SYNC_RATE_LIMIT_POLICIES_V1,
            namespace,
            document,
            prune,
            policies::rate_limit_policy,
        )
        .await
    }

    pub async fn sync_budgets(
        &self,
        namespace: &str,
        definitions: &[BudgetDefinition],
        prune: bool,
    ) -> Result<Vec<Budget>, Error> {
        let document = policies::budget_document(definitions);
        self.sync_policies(sql::SYNC_BUDGETS_V1, namespace, document, prune, policies::budget).await
    }

    async fn sync_policies<T>(
        &self,
        statement: &str,
        namespace: &str,
        document: Value,
        prune: bool,
        decode: fn(&Row) -> Result<T, tokio_postgres::Error>,
    ) -> Result<Vec<T>, Error> {
        self.assert_compatible().await?;
        let rows = self.executor.rows(statement, &[&namespace, &document, &prune]).await?;
        Ok(rows.iter().map(decode).collect::<Result<_, _>>()?)
    }

    /// Lists concurrency policies for `queues`, or all of them when `queues` is empty.
    pub async fn list_concurrency_policies(
        &self,
        queues: &[&str],
    ) -> Result<Vec<ConcurrencyPolicy>, Error> {
        self.list(sql::LIST_CONCURRENCY_POLICIES, queues, policies::concurrency_policy).await
    }

    /// Lists rate limit policies for `queues`, or all of them when `queues` is empty.
    pub async fn list_rate_limit_policies(
        &self,
        queues: &[&str],
    ) -> Result<Vec<RateLimitPolicy>, Error> {
        self.list(sql::LIST_RATE_LIMIT_POLICIES, queues, policies::rate_limit_policy).await
    }

    /// Lists budgets named in `names`, or all of them when `names` is empty.
    pub async fn list_budgets(&self, names: &[&str]) -> Result<Vec<Budget>, Error> {
        self.list(sql::LIST_BUDGETS, names, policies::budget).await
    }

    async fn list<T>(
        &self,
        statement: &str,
        names: &[&str],
        decode: fn(&Row) -> Result<T, tokio_postgres::Error>,
    ) -> Result<Vec<T>, Error> {
        let rows = self.executor.rows(statement, &[&names]).await?;
        Ok(rows.iter().map(decode).collect::<Result<_, _>>()?)
    }
}

pub(crate) fn validate_options(options: &EnqueueOptions) -> Result<(), &'static str> {
    if let Some(version) = &options.handler_version {
        crate::names::check_handler_version(version)?;
        if options.debounce.is_some() || options.throttle.is_some() {
            return Err("cannot combine a handler version with debounce or throttle");
        }
    }
    if options.cancel_with_parent {
        return Err("cancel_with_parent is only valid for child tasks");
    }
    validate_common_options(options)
}

pub(crate) fn validate_common_options(options: &EnqueueOptions) -> Result<(), &'static str> {
    let keyed =
        [options.idempotency.is_some(), options.debounce.is_some(), options.throttle.is_some()];
    if keyed.iter().filter(|present| **present).count() > 1 {
        return Err("cannot combine idempotency, debounce, or throttle");
    }
    if !(-100..=100).contains(&options.priority) {
        return Err("priority must be between -100 and 100");
    }
    if !(0..=MAX_ATTEMPTS_LIMIT).contains(&options.max_attempts) {
        return Err("max attempts must be between 1 and 100, or 0 for the default");
    }
    if let Some(cost) = options.budget_cost {
        if options.budget.as_deref().is_none_or(str::is_empty) {
            return Err("budget cost requires a named budget");
        }
        if !(1..=1_000_000).contains(&cost) {
            return Err("budget cost must be between 1 and 1000000");
        }
    }
    if options.debounce.is_some() && options.run_at.is_some() {
        return Err("debounced enqueue uses its PostgreSQL-owned window instead of run at");
    }
    let Some(dependencies) = &options.dependencies else {
        return Ok(());
    };
    if options.debounce.is_some() || options.throttle.is_some() {
        return Err("cannot combine debounce or throttle with dependencies");
    }
    let ids = &dependencies.prerequisite_task_ids;
    if ids.is_empty() || ids.iter().collect::<BTreeSet<_>>().len() != ids.len() {
        return Err("dependencies must contain unique prerequisite task IDs");
    }
    if ids.len() > MAX_TASK_DEPENDENCIES {
        return Err("dependencies accepts at most 100 prerequisite task IDs");
    }
    Ok(())
}

pub(crate) fn validate_delivery_name(name: &str, label: &str) -> Result<(), Error> {
    if name.trim() != name || !(1..=200).contains(&name.chars().count()) {
        return Err(Error::invalid(format!(
            "{label} name must contain between 1 and 200 characters without surrounding whitespace"
        )));
    }
    Ok(())
}

fn validate_delivery(
    label: &str,
    value_label: &str,
    name: &str,
    value: &Value,
    options: &DeliveryOptions,
) -> Result<(), Error> {
    validate_delivery_name(name, label)?;
    // PostgreSQL bounds the value with `octet_length(value::jsonb::text)`, which can be longer
    // than the compact JSON, so the client measures the same text.
    if jsonb_text_bytes(value) > MAX_EXTERNAL_VALUE_BYTES {
        return Err(Error::invalid(format!("{value_label} must be at most 65536 bytes of JSON")));
    }
    if !(1..=512).contains(&options.idempotency_key.len()) {
        return Err(Error::invalid(format!(
            "{label} idempotency key must contain between 1 and 512 UTF-8 bytes"
        )));
    }
    if !(1..=200).contains(&options.requested_by.chars().count()) {
        return Err(Error::invalid(format!(
            "{label} requested by must contain between 1 and 200 characters"
        )));
    }
    Ok(())
}

pub(crate) fn stamp_contract(input: &mut Map<String, Value>, contract: &Arc<PayloadContract>) {
    input.insert("contractVersion".into(), json!(contract.version));
    input.insert("payloadMaxBytes".into(), json!(contract.payload_max_bytes));
    input.insert("resultMaxBytes".into(), json!(contract.result_max_bytes));
    input.insert("sensitivePayloadKeys".into(), json!(contract.payload_redact_keys));
    input.insert("sensitiveResultKeys".into(), json!(contract.result_redact_keys));
}

/// The fields an enqueued, scheduled or child task shares.
#[allow(clippy::too_many_arguments)]
pub(crate) fn task_input(
    default_queue: &str,
    task_type: &str,
    payload: &Value,
    queue: Option<&str>,
    priority: i32,
    concurrency_key: Option<&str>,
    max_attempts: i32,
    retry_policy: Option<&RetryPolicy>,
) -> Map<String, Value> {
    let queue = queue.filter(|queue| !queue.is_empty()).unwrap_or(default_queue);
    let max_attempts = if max_attempts == 0 { DEFAULT_MAX_ATTEMPTS } else { max_attempts };
    let Value::Object(input) = json!({
        "queue": queue,
        "type": task_type,
        "payload": payload,
        "priority": priority,
        "concurrencyKey": non_empty(concurrency_key),
        "maxAttempts": max_attempts,
        "retryPolicy": retry_policy,
        "contractVersion": null,
        "payloadMaxBytes": sql::DEFAULT_TASK_VALUE_MAX_BYTES,
        "resultMaxBytes": sql::DEFAULT_TASK_VALUE_MAX_BYTES,
        "sensitivePayloadKeys": [],
        "sensitiveResultKeys": [],
    }) else {
        unreachable!("json! object literal")
    };
    input
}

pub(crate) fn exactly_one<'a>(rows: &'a [Row], function: &str) -> Result<&'a Row, Error> {
    match rows {
        [row] => Ok(row),
        _ => Err(Error::invalid(format!(
            "workhorse.{function} returned {} rows; expected one",
            rows.len()
        ))),
    }
}

pub(crate) fn parse_status<T: serde::de::DeserializeOwned>(
    operation: Operation,
    status: &str,
) -> Result<T, Error> {
    serde_json::from_value(Value::String(status.into()))
        .map_err(|_| Error::UnexpectedStatus { operation, status: status.into() })
}

pub(crate) fn timestamp(value: DateTime<Utc>) -> Value {
    Value::String(value.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string())
}

pub(crate) fn insert_budget(input: &mut Map<String, Value>, options: &EnqueueOptions) {
    input.insert("budget".into(), non_empty(options.budget.as_deref()));
    if let Some(cost) = options.budget_cost.filter(|cost| *cost > 1) {
        input.insert("budgetCost".into(), cost.into());
    }
}

fn non_empty(value: Option<&str>) -> Value {
    value.filter(|value| !value.is_empty()).map_or(Value::Null, Value::from)
}

pub(crate) fn default_scope(scope: String) -> String {
    if scope.is_empty() {
        "default".into()
    } else {
        scope
    }
}

/// The current OpenTelemetry span as a W3C carrier, or `None` when it would exceed 1 KiB.
#[cfg(feature = "opentelemetry")]
pub(crate) fn trace_context() -> Option<Value> {
    use opentelemetry::trace::TraceContextExt;
    let context = opentelemetry::Context::current();
    let span = context.span();
    let span_context = span.span_context();
    if !span_context.is_valid() {
        return None;
    }
    let mut carrier = Map::new();
    carrier.insert(
        "traceparent".into(),
        format!(
            "00-{}-{}-{:02x}",
            span_context.trace_id(),
            span_context.span_id(),
            span_context.trace_flags().to_u8()
        )
        .into(),
    );
    let state = span_context.trace_state().header();
    if !state.is_empty() {
        carrier.insert("tracestate".into(), state.into());
    }
    let carrier = Value::Object(carrier);
    (carrier.to_string().len() <= 1024).then_some(carrier)
}

#[cfg(not(feature = "opentelemetry"))]
pub(crate) fn trace_context() -> Option<Value> {
    None
}

/// Counts and logs one `cancel_v1` result. The dashboard backend runs the statement itself and
/// writes the same count and record, as the TypeScript dashboard does through its queue.
pub(crate) fn log_cancellation_processed(task_id: Uuid, state: Option<&str>, status: &str) {
    crate::telemetry::log_event!(
        info,
        event.name = "workhorse.task.cancellation_processed",
        workhorse.task.id = %task_id,
        workhorse.task.state = state.unwrap_or("not_found"),
        workhorse.operation.status = status,
        "Task cancellation processed"
    );
}

/// Writes the record of one signal delivery that is not a conflict.
pub(crate) fn log_signal_processed(task_id: Uuid, name: &str, status: &str) {
    crate::telemetry::log_event!(
        info,
        event.name = "workhorse.task.signal_processed",
        workhorse.task.id = %task_id,
        workhorse.signal.name = name,
        workhorse.signal.status = status,
        "Task signal processed"
    );
}

/// Writes the record of one `complete_human_wait_v1` result that is not a conflict.
pub(crate) fn log_human_wait_processed(task_id: Uuid, name: &str, status: &str) {
    crate::telemetry::log_event!(
        info,
        event.name = "workhorse.task.human_wait_processed",
        workhorse.task.id = %task_id,
        workhorse.human_wait.name = name,
        workhorse.human_wait.status = status,
        "Human wait completion processed"
    );
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::{validate_delivery, DeliveryOptions, MAX_EXTERNAL_VALUE_BYTES};

    #[tokio::test]
    async fn healthy_permit_probes_do_not_count_as_rollbacks() {
        async fn rollbacks(client: &tokio_postgres::Client) -> i64 {
            client.batch_execute("SELECT pg_stat_force_next_flush()").await.unwrap();
            client
                .query_one(
                    "SELECT xact_rollback FROM pg_stat_database WHERE datname = current_database()",
                    &[],
                )
                .await
                .unwrap()
                .get(0)
        }

        let Some(database) = crate::worker::scratch::scratch_database("permit_probe").await else {
            return;
        };
        let client = database.connect().await;
        let before = rollbacks(&client).await;
        super::check_autocommit(&client).await.unwrap();
        super::check_autocommit(&client).await.unwrap();
        assert_eq!(rollbacks(&client).await, before);
    }

    #[test]
    fn measures_signal_and_human_wait_values_as_jsonb_text() {
        // Compact JSON writes 30,000 zeros in 60,001 bytes. PostgreSQL's jsonb text puts a space
        // after each comma, so it writes the same array in 90,000 bytes.
        let zeros = Value::Array(vec![json!(0); 30_000]);
        assert!(zeros.to_string().len() < MAX_EXTERNAL_VALUE_BYTES);
        let options = DeliveryOptions::new("oversized", "approval-service");
        for (label, value_label) in
            [("signal", "signal payload"), ("human wait", "human wait result")]
        {
            let error =
                validate_delivery(label, value_label, "approval", &zeros, &options).unwrap_err();
            assert_eq!(
                error.to_string(),
                format!("{value_label} must be at most 65536 bytes of JSON")
            );
        }
    }
}
