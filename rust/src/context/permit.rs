use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use chrono::{DateTime, Utc};
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use tokio::sync::{watch, Mutex, OwnedMutexGuard, RwLock};
use tokio_postgres::Row;
use tokio_util::sync::CancellationToken;
use tracing::{instrument::WithSubscriber, Instrument};

use super::{finite_json, named, validate_name, Entry, HandlerContext};
use crate::fenced_write::rollback_sqlstate;
use crate::sql_catalogue_generated as sql;
use crate::{checkpoint_input_fingerprint, CancelReason, Error, HandlerError, Operation};

/// The cost of one checkpoint operation against a named budget. A stored result costs nothing.
#[derive(Clone, Debug, PartialEq, Eq)]
#[non_exhaustive]
pub struct CheckpointPermit {
    pub budget: String,
    pub cost: u32,
}

impl CheckpointPermit {
    /// Requests one token from `budget`.
    pub fn new(budget: impl Into<String>) -> Self {
        Self { budget: budget.into(), cost: 1 }
    }

    /// Sets the cost. A checkpoint accepts 1 through 1,000,000 tokens.
    pub fn with_cost(mut self, cost: u32) -> Self {
        self.cost = cost;
        self
    }

    fn validate(&self, name: &str) -> Result<(), Error> {
        validate_name(name, "checkpoint")?;
        if name.contains('\0') {
            return Err(Error::invalid("checkpoint name must not contain NUL"));
        }
        if !(1..=256).contains(&self.budget.len()) || self.budget.contains('\0') {
            return Err(Error::invalid("budget must be 1 through 256 UTF-8 bytes without NUL"));
        }
        if !(1..=1_000_000).contains(&self.cost) {
            return Err(Error::invalid("checkpoint permit cost must be 1 through 1000000"));
        }
        Ok(())
    }
}

pub(super) struct Gate {
    turn: Arc<Mutex<()>>,
    outstanding: watch::Sender<usize>,
    sql: Arc<RwLock<()>>,
    admissions_closed: CancellationToken,
    ended: CancellationToken,
    stale: AtomicBool,
    failure: OnceLock<HandlerError>,
}

impl Default for Gate {
    fn default() -> Self {
        let ended = CancellationToken::new();
        Self {
            turn: Arc::default(),
            outstanding: watch::Sender::new(0),
            sql: Arc::default(),
            admissions_closed: ended.child_token(),
            ended,
            stale: AtomicBool::new(false),
            failure: OnceLock::new(),
        }
    }
}

struct Grant(watch::Sender<usize>);

impl Drop for Grant {
    fn drop(&mut self) {
        self.0.send_modify(|count| *count -= 1);
    }
}

enum Decision {
    Existing(Value),
    Granted(Grant),
    Denied(OwnedMutexGuard<()>),
}

struct Request {
    entry: Arc<Entry<HandlerError>>,
    fingerprint: Option<String>,
    permit: CheckpointPermit,
}

impl HandlerContext {
    /// Like [`Self::checkpoint`], but charge `permit` before the operation. If tokens are
    /// insufficient, the task can suspend and restart in the same attempt.
    ///
    /// The first overlapping call for a name selects the permit, including no permit. Do not
    /// call checkpoints, suspensions or child methods from `op`, or wait for other checkpoints.
    /// A crash before the save can repeat the charge and the operation. Use the task ID and
    /// checkpoint name as the provider's idempotency key.
    ///
    /// At shutdown the worker drops a pending permitted operation, unlike an ordinary checkpoint
    /// operation. If the operation returns a value, shutdown alone does not stop the save.
    pub async fn checkpoint_with_permit<T, F, Fut>(
        &self,
        name: &str,
        permit: CheckpointPermit,
        op: F,
    ) -> Result<T, HandlerError>
    where
        T: Serialize + DeserializeOwned,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, HandlerError>>,
    {
        permit.validate(name)?;
        self.fast_tier_guard("checkpoints").map_err(named)?;
        self.shared_checkpoint(name, None, Some(permit), op).await
    }

    /// Like [`Self::checkpoint_with_permit`], with a fingerprint of `input` alone.
    pub async fn checkpoint_with_input_and_permit<T, I, F, Fut>(
        &self,
        name: &str,
        input: &I,
        permit: CheckpointPermit,
        op: F,
    ) -> Result<T, HandlerError>
    where
        T: Serialize + DeserializeOwned,
        I: Serialize + ?Sized,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, HandlerError>>,
    {
        permit.validate(name)?;
        let fingerprint = checkpoint_input_fingerprint(input)?;
        self.fast_tier_guard("checkpoints").map_err(named)?;
        self.shared_checkpoint(name, Some(fingerprint), Some(permit), op).await
    }

    pub(super) async fn continue_with_gate(&self, value: Value) -> Result<(), Error> {
        let gate = &self.inner.permits;
        let busy =
            || Error::invalid("cannot continue during a checkpoint permit or another continuation");
        let turn = gate.turn.clone().try_lock_owned().map_err(|_| busy())?;
        self.check(Operation::ContinueAsNew)?;
        if gate.admissions_closed.is_cancelled() {
            return Err(Error::invalid(
                "cannot continue after checkpoint permit admission stopped",
            ));
        }
        if *gate.outstanding.borrow() != 0 {
            return Err(busy());
        }
        let statement = gate.sql.clone().read_owned().await;
        let context = self.clone();
        tokio::spawn(
            async move {
                let _statement = statement;
                let _turn = turn;
                context.check(Operation::ContinueAsNew)?;
                if context.inner.permits.ended.is_cancelled() {
                    return Err(Error::invalid("cannot continue after the handler ended"));
                }
                context.write_continuation(value).await
            }
            .in_current_span()
            .with_current_subscriber(),
        )
        .await
        .map_err(|error| Error::database(None, None, error))?
    }

    async fn write_continuation(&self, value: Value) -> Result<(), Error> {
        let status = self
            .call_on(
                self.pool().require_autocommit(),
                sql::CONTINUE_AS_NEW_V1,
                "continue_as_new_v1",
                &[&value],
            )
            .await
            .and_then(|row| super::status(&row))
            .inspect_err(|error| self.permit_transport_error(error))?;
        match status.as_str() {
            "continued" | "replayed" => {
                self.inner.continued.store(true, Ordering::Release);
                Err(self.suspend())
            }
            reason @ ("unsupported" | "too_large") => {
                Err(Error::invalid(format!("cannot continue task: {reason}")))
            }
            other => {
                let error = self.refusal(Operation::ContinueAsNew, "continuation", other);
                if matches!(error, Error::UnexpectedStatus { .. }) {
                    self.permit_transport_error(&error);
                }
                Err(error)
            }
        }
    }

    pub(crate) async fn finish_permits(&self) -> Option<HandlerError> {
        let gate = &self.inner.permits;
        gate.ended.cancel();
        let _finished = gate.sql.write().await;
        gate.failure.get().cloned()
    }

    pub(crate) fn permit_stale(&self) -> bool {
        self.inner.permits.stale.load(Ordering::Acquire)
    }

    pub(super) fn stale_permit(&self) -> HandlerError {
        self.inner.permits.stale.store(true, Ordering::Release);
        self.cancellation().cancel(CancelReason::LeaseLost);
        named(Error::LeaseLost { task_id: self.task().id, operation: Operation::Checkpoint })
    }

    fn permit_transport_error(&self, error: &Error) {
        if matches!(error, Error::Pool(_))
            || (matches!(error, Error::Postgres(_)) && rollback_sqlstate(error).is_some())
        {
            return;
        }
        let gate = &self.inner.permits;
        let _ = gate.failure.set(HandlerError::new(error.to_string()));
        gate.admissions_closed.cancel();
    }

    fn check_permit_save(&self) -> Result<(), HandlerError> {
        if self.permit_stale() {
            return Err(self.stale_permit());
        }
        match self.check(Operation::Checkpoint) {
            Ok(()) | Err(Error::Cancelled(CancelReason::Shutdown)) => Ok(()),
            Err(error) => Err(named(error)),
        }
    }

    pub(super) fn check_permit(&self) -> Result<(), HandlerError> {
        self.check(Operation::Checkpoint).map_err(named)?;
        let gate = &self.inner.permits;
        if gate.admissions_closed.is_cancelled() {
            return Err(gate
                .failure
                .get()
                .cloned()
                .unwrap_or_else(|| HandlerError::new("Checkpoint activation has ended")));
        }
        Ok(())
    }

    pub(super) async fn permit_stopped(&self) {
        tokio::select! {
            () = self.cancellation().cancelled() => (),
            () = self.inner.permits.admissions_closed.cancelled() => (),
        }
    }

    async fn while_active<T>(&self, future: impl Future<Output = T>) -> Result<T, HandlerError> {
        tokio::select! {
            biased;
            () = self.permit_stopped() => Err(self.check_permit().unwrap_err()),
            result = future => {
                self.check_permit()?;
                Ok(result)
            }
        }
    }

    pub(super) async fn run_permitted<T, F, Fut>(
        &self,
        entry: Arc<Entry<HandlerError>>,
        fingerprint: Option<String>,
        permit: CheckpointPermit,
        op: F,
    ) -> Result<Value, HandlerError>
    where
        T: Serialize,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, HandlerError>>,
    {
        let request = Arc::new(Request { entry, fingerprint, permit });
        let gate = &self.inner.permits;
        let mut turn = self.while_active(gate.turn.clone().lock_owned()).await?;
        let grant = loop {
            let context = self.clone();
            let owned = request.clone();
            let decision = tokio::spawn(
                async move {
                    let _statement = context.inner.permits.sql.read().await;
                    context.check_permit()?;
                    context.decide(&owned, turn).await
                }
                .in_current_span()
                .with_current_subscriber(),
            )
            .await?;
            self.check_permit()?;
            match decision? {
                Decision::Existing(value) => return Ok(value),
                Decision::Granted(grant) => break grant,
                Decision::Denied(held) => {
                    turn = held;
                    let mut pending = gate.outstanding.subscribe();
                    self.while_active(pending.wait_for(|count| *count == 0)).await??;
                }
            }
        };
        self.check_permit()?;
        let result = tokio::select! {
            biased;
            result = op() => result,
            () = self.cancellation().cancelled() => return Err(self.check_permit().unwrap_err()),
            () = gate.ended.cancelled() => return Err(HandlerError::new("Checkpoint activation has ended")),
        };
        self.check_permit_save()?;
        let value = finite_json(&result?, "Checkpoint")?;
        let statement = gate.sql.clone().read_owned().await;
        if gate.ended.is_cancelled() {
            return Err(HandlerError::new("Checkpoint activation has ended"));
        }
        let context = self.clone();
        let saved = tokio::spawn(
            async move {
                let _grant = grant;
                let _statement = statement;
                context.check_permit_save()?;
                context
                    .save_checkpoint(
                        &request.entry.key,
                        request.fingerprint.as_deref(),
                        value,
                        true,
                    )
                    .await
            }
            .in_current_span()
            .with_current_subscriber(),
        )
        .await?;
        self.check_permit_save()?;
        saved
    }

    async fn decide(
        &self,
        request: &Request,
        turn: OwnedMutexGuard<()>,
    ) -> Result<Decision, HandlerError> {
        let name = &request.entry.key;
        let permit = &request.permit;
        let outstanding = &self.inner.permits.outstanding;
        let suspend = *outstanding.borrow() == 0;
        let row = self
            .call_on(
                self.pool().require_autocommit(),
                sql::CHECKPOINT_PERMIT_V1,
                "checkpoint_permit_v1",
                &[name, &request.fingerprint, &permit.budget, &(permit.cost as i32), &suspend],
            )
            .await
            .inspect_err(|error| self.permit_transport_error(error))?;
        let (status, stored) = decode(&row, request.fingerprint.as_deref())
            .inspect_err(|error| self.permit_transport_error(error))?;
        let result = match (status, stored) {
            ("existing", Some((value, _))) => Ok(Decision::Existing(value)),
            ("input_conflict", Some((_, digest))) => Err(self.input_conflict(
                name,
                &digest,
                request.fingerprint.as_deref().expect("conflict requires input"),
            )),
            ("own_budget", None) => Err(Error::CheckpointPermitConflict {
                name: name.clone(),
                budget: permit.budget.clone(),
                cost: permit.cost,
                reason: status.into(),
            }
            .into()),
            ("missing_budget" | "no_rate" | "over_burst", None) => {
                Err(Error::CheckpointPermitConfiguration {
                    name: name.clone(),
                    budget: permit.budget.clone(),
                    cost: permit.cost,
                    reason: status.into(),
                }
                .into())
            }
            ("stale", None) => Err(self.stale_permit()),
            ("granted", None) => {
                outstanding.send_modify(|count| *count += 1);
                Ok(Decision::Granted(Grant(outstanding.clone())))
            }
            ("denied", None) if !suspend => return Ok(Decision::Denied(turn)),
            ("scheduled", None) if suspend => Err(self.suspend().into()),
            _ => {
                let error = Error::UnexpectedStatus {
                    operation: Operation::Checkpoint,
                    status: status.into(),
                };
                self.permit_transport_error(&error);
                return Err(error.into());
            }
        };
        crate::stdout_log::worker_log!(
            self.inner.log,
            debug,
            "workhorse.task.checkpoint_permit",
            "Checkpoint permit decided",
            workhorse.task.id = %self.task().id,
            workhorse.queue.name = %self.task().queue,
            workhorse.task.type = %self.task().task_type,
            workhorse.task.attempt = self.task().attempt,
            workhorse.worker.id = %self.worker_id(),
            workhorse.checkpoint.name = name.as_str(),
            workhorse.budget.name = permit.budget.as_str(),
            workhorse.checkpoint.permit.cost = permit.cost,
            workhorse.operation.status = status
        );
        result
    }
}

type Reply<'a> = (&'a str, Option<(Value, String)>);

fn decode<'a>(row: &'a Row, requested: Option<&str>) -> Result<Reply<'a>, Error> {
    let status: &str = row.try_get("status")?;
    let value: Option<Value> = row.try_get("checkpoint_value")?;
    let attempt: Option<i32> = row.try_get("attempt")?;
    let fence: Option<&str> = row.try_get("fence_token")?;
    let worker: Option<&str> = row.try_get("worker_id")?;
    let created: Option<DateTime<Utc>> = row.try_get("created_at")?;
    let digest: Option<String> = row.try_get("input_fingerprint")?;
    let malformed = || {
        Error::database(
            None,
            None,
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "Invalid checkpoint_permit_v1 result",
            ),
        )
    };
    if matches!(status, "existing" | "input_conflict") {
        let conflict =
            matches!((&digest, requested), (Some(stored), Some(input)) if stored != input);
        if conflict != (status == "input_conflict")
            || attempt.is_none_or(|number| number <= 0)
            || !fence.is_some_and(|text| {
                text.parse::<i64>().is_ok_and(|number| number > 0 && number.to_string() == text)
            })
            || worker.is_none_or(str::is_empty)
            || created.is_none()
            || digest.as_ref().is_some_and(|text| {
                text.len() != 64
                    || !text
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            })
        {
            return Err(malformed());
        }
        return Ok((status, Some((value.ok_or_else(malformed)?, digest.unwrap_or_default()))));
    }
    if value.is_some()
        || attempt.is_some()
        || fence.is_some()
        || worker.is_some()
        || created.is_some()
        || digest.is_some()
    {
        return Err(malformed());
    }
    Ok((status, None))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::context::{tests::ordinary_context, Role};
    use crate::worker::scratch::scratch_database;

    #[tokio::test(start_paused = true)]
    async fn a_delayed_permit_join_wakes_all_waiters_after_admission_stops() {
        let context = ordinary_context();
        let flights = &context.inner.checkpoints;
        let drive = |name| match flights.join(name, "input", false) {
            Ok(Role::Drive(entry)) => entry,
            _ => panic!("expected an ordinary driver"),
        };
        let _late = drive("late");
        let _early = drive("early");
        let plain = drive("plain");
        let (polled, mut pending) = tokio::sync::mpsc::unbounded_channel();
        let wait = |name: &'static str| {
            let context = context.clone();
            let polled = polled.clone();
            tokio::spawn(async move {
                let mut call = std::pin::pin!(context
                    .checkpoint::<i32, _, _>(name, || async { panic!("waiter took over {name}") }));
                let mut reported = None;
                std::future::poll_fn(|task| {
                    let outcome = call.as_mut().poll(task);
                    let stopped = context.check_permit().is_err();
                    if outcome.is_pending() && reported != Some(stopped) {
                        polled.send(stopped).unwrap();
                        reported = Some(stopped);
                    }
                    outcome
                })
                .await
            })
        };
        let late = [wait("late"), wait("late")];
        let early = wait("early");
        let ordinary = wait("plain");
        let bound = std::time::Duration::from_secs(1);
        for _ in 0..4 {
            assert_eq!(tokio::time::timeout(bound, pending.recv()).await.unwrap(), Some(false));
        }
        assert!(matches!(flights.join("early", "input", true), Ok(Role::Wait(..))));
        assert!(flights.join("plain", "other", true).is_err());
        context.check_permit().unwrap();
        context.permit_transport_error(&Error::invalid("lost reply"));
        let failure = Err(HandlerError::new("lost reply"));
        assert_eq!(tokio::time::timeout(bound, early).await.unwrap().unwrap(), failure);
        for _ in 0..3 {
            assert_eq!(tokio::time::timeout(bound, pending.recv()).await.unwrap(), Some(true));
        }
        assert!(matches!(flights.join("late", "input", true), Ok(Role::Wait(..))));
        for waiter in late {
            let result = tokio::time::timeout(bound, waiter)
                .await
                .expect("the delayed permit join did not wake an ordinary waiter");
            assert_eq!(result.unwrap(), failure);
        }
        assert!(!ordinary.is_finished());
        plain.sender.send_replace(Some(Ok(serde_json::json!(42))));
        assert_eq!(tokio::time::timeout(bound, ordinary).await.unwrap().unwrap(), Ok(42));
    }

    #[tokio::test]
    async fn permit_hit_requires_valid_provenance() {
        let Some(database) = scratch_database("permit_hit").await else { return };
        let client = database.connect().await;
        for (status, requested) in [("existing", None), ("input_conflict", Some("b".repeat(64)))] {
            for (attempt, fence, worker) in [
                (0, "1", "worker"),
                (-1, "1", "worker"),
                (1, "0", "worker"),
                (1, "-1", "worker"),
                (1, "bad", "worker"),
                (1, "9223372036854775808", "worker"),
                (1, "1", ""),
            ] {
                let row = client
                    .query_one(
                        "SELECT $1::text AS status, 'null'::jsonb AS checkpoint_value,
                        $2::int AS attempt, $3::text AS fence_token, $4::text AS worker_id,
                        now() AS created_at, repeat('a', 64) AS input_fingerprint",
                        &[&status, &attempt, &fence, &worker],
                    )
                    .await
                    .unwrap();
                let error = decode(&row, requested.as_deref()).unwrap_err();
                assert!(!matches!(error, Error::InvalidArgument(_)));
            }
        }
    }
}
