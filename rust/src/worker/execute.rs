//! Supervising one handler and settling its task under the claim's fence.
use std::panic::AssertUnwindSafe;
use std::sync::Arc;
use std::time::Duration;

use chrono::{DateTime, Utc};
use futures_util::future::BoxFuture;
use futures_util::FutureExt;
use serde_json::{json, Value};
use tokio::sync::mpsc;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken as StopToken;
use tracing::Instrument;

use super::handler::{ErasedHandler, HandlerResult};
use super::heartbeat::Beat;
use super::{exactly_one, lock, sql, ActiveSlot, Inner, OwnershipStatus};
use crate::fenced_write::fenced_rows;
use crate::queue::Rows as _;
use crate::telemetry::{self, Attribute, Counter, Histogram};
use crate::value_size::jsonb_text_bytes;
use crate::{
    CancelReason, CancellationToken, ClaimedTask, Error, HandlerContext, HandlerError, Operation,
};

/// How often, and for how long, an expiration PostgreSQL reports as not yet due is retried after
/// the handler returned.
const EXPIRATION_RETRY: Duration = Duration::from_millis(5);
const EXPIRATION_BUDGET: Duration = Duration::from_secs(1);
/// The longest wait between two expiration requests while the handler runs.
const EXPIRATION_RETRY_MAXIMUM: Duration = Duration::from_secs(1);
/// How far past a deadline the local timer fires, so PostgreSQL's clock agrees it has passed.
const EXPIRATION_SKEW: Duration = Duration::from_millis(1);

/// The `handler.outcome` attribute, and the settlement one execution reached.
type Outcome = &'static str;

/// The `workhorse.handler.outcome` of the handler span (SM-2109). It has the values of the
/// TypeScript span, not the metric outcome. A `fail_v1` or `release_owned_v1` answer sets the
/// status that PostgreSQL returned, such as `ready`, `scheduled`, or `released`. A reconciliation
/// sets the cause that it settled. A cancellation that a heartbeat or an expiry request delivered
/// sets `canceled` only after PostgreSQL accepts its acknowledgement: a refusal sets `stale`, and a
/// failed request sets `unknown`. Without a set value, the span names the metric outcome, where a
/// lost lease is `stale` and an attempt timeout is `timeout_exceeded`.
#[derive(Default)]
struct SpanOutcome(std::sync::Mutex<Option<String>>);

impl SpanOutcome {
    fn set(&self, outcome: &str) {
        *lock(&self.0) = Some(outcome.to_owned());
    }

    /// Records the span outcome on `span`, which settled with the metric outcome `settled`.
    fn record(&self, span: &tracing::Span, settled: Outcome) {
        let set = lock(&self.0).take();
        let outcome = set.as_deref().unwrap_or(match settled {
            "lease_lost" => "stale",
            "timeout" => "timeout_exceeded",
            other => other,
        });
        // A subscriber that panics must not unwind an attempt that PostgreSQL already settled.
        telemetry::contain(|| {
            span.record("workhorse.handler.outcome", outcome);
        });
    }
}

fn instant_at(at: DateTime<Utc>) -> Instant {
    Instant::now() + (at - Utc::now()).to_std().unwrap_or_default() + EXPIRATION_SKEW
}

/// The earlier of the task deadline and the attempt timeout, on the worker clock. It only starts a
/// question to PostgreSQL, which decides whether the expiry is due.
fn expiration(task: &ClaimedTask) -> Option<Instant> {
    [task.deadline_at, task.attempt_timeout_at].into_iter().flatten().min().map(instant_at)
}

/// Whether an `expire_owned` answer decides the attempt. `not_due` and `accepted` leave it running.
fn decides(status: OwnershipStatus) -> bool {
    !matches!(status, OwnershipStatus::NotDue | OwnershipStatus::Accepted)
}

fn cancel_reason(status: OwnershipStatus) -> CancelReason {
    match status {
        OwnershipStatus::CancelRequested => CancelReason::Requested,
        OwnershipStatus::DeadlineExceeded => CancelReason::DeadlineExceeded,
        OwnershipStatus::TimeoutExceeded => CancelReason::ExecutionTimeout,
        _ => CancelReason::LeaseLost,
    }
}

/// What waited in the beat channel when the lease watchdog fired.
enum Waiting {
    Nothing,
    /// An accepted renewal moved the window. It now ends at this instant.
    Renewed(Instant),
    Rejected(OwnershipStatus),
}

/// Reads the beats that wait when the lease watchdog fires. The heartbeat loop can queue a renewal
/// whose answer arrived inside the window, and the execution can read it only after the window
/// ended, because `select!` picks a ready branch at random. Such a renewal still moves the window.
/// A renewal whose answer arrived after the window ended does not open it again. The read stops at
/// the first renewal that moves the window and at the first verdict. The beats after it stay in
/// the channel for the beat branch, so the result is the same as when the beat branch reads each
/// beat in turn.
fn waiting_beats(beats: &mut mpsc::Receiver<Beat>, ends_at: Instant, lease: Duration) -> Waiting {
    while let Ok(beat) = beats.try_recv() {
        match beat {
            Beat::Renewed { sent_at, answered_at } if answered_at < ends_at => {
                return Waiting::Renewed(sent_at + lease);
            }
            Beat::Renewed { .. } => {}
            Beat::Rejected(status) => return Waiting::Rejected(status),
        }
    }
    Waiting::Nothing
}

impl Inner {
    /// Runs `handler` for `task` while its lease holds, then settles the task exactly once.
    ///
    /// A lost lease is recorded, not settled: lease recovery owns the task from then on.
    pub(super) async fn execute(
        self: &Arc<Self>,
        task: ClaimedTask,
        handler: ErasedHandler,
        shutdown: StopToken,
        slot: Option<&ActiveSlot>,
    ) -> Result<(), Error> {
        let started = Instant::now();
        let span = telemetry::handler_span(&task);
        self.log_handler_started(&task, &span);
        let task = Arc::new(task);
        // The first lease window runs from the claim. Only an accepted renewal moves it: a busy
        // round leaves it as it was.
        let lease = self.options.lease_duration;
        let mut membership =
            self.register_task_heartbeat(Arc::clone(&task), task.claim_sent_at + lease);
        let token = CancellationToken::default();
        let context = HandlerContext::new(
            Arc::clone(&task),
            token.clone(),
            self.pool.clone(),
            self.statement_checkout(),
            self.worker_id.clone(),
            self.log.clone(),
        );
        let handler = AssertUnwindSafe(handler(task.payload.clone(), context.clone()))
            .catch_unwind()
            .instrument(span.clone());
        let future = async { (handler.await, context.finish_permits().await) };
        tokio::pin!(future);

        let watchdog = tokio::time::sleep_until(task.claim_sent_at + lease);
        tokio::pin!(watchdog);
        let mut watchdog_armed = true;
        let expires = expiration(&task);
        let expiry = tokio::time::sleep_until(expires.unwrap_or_else(Instant::now));
        tokio::pin!(expiry);
        let mut expired: Option<Result<OwnershipStatus, Error>> = None;
        let mut rejected: Option<OwnershipStatus> = None;
        let mut beats_open = true;
        // One expire_owned request at a time runs beside the handler, so renewals, the watchdog,
        // and heartbeat verdicts keep their effect while PostgreSQL answers. The handler is
        // cancelled only for an answer that decides the attempt.
        let mut expiring: Option<BoxFuture<'_, Result<OwnershipStatus, Error>>> = None;
        let mut expiration_retry = EXPIRATION_RETRY;
        // A stale heartbeat answer during a request can come from that expiry itself, so the
        // expiry answer decides first.
        let mut stale_beat = false;
        let (result, permit_failure) = loop {
            tokio::select! {
                result = &mut future => break result,
                () = &mut watchdog, if watchdog_armed => {
                    match waiting_beats(&mut membership.beats, watchdog.deadline(), lease) {
                        Waiting::Renewed(ends_at) => {
                            watchdog.as_mut().reset(ends_at);
                            continue;
                        }
                        Waiting::Rejected(OwnershipStatus::Stale) if expiring.is_some() => {
                            stale_beat = true;
                        }
                        Waiting::Rejected(status) => {
                            rejected.get_or_insert(status);
                            watchdog_armed = false;
                            token.cancel(cancel_reason(status));
                            membership.leave();
                            continue;
                        }
                        Waiting::Nothing => {}
                    }
                    // No renewal was accepted within the lease, so another worker may own the task.
                    // A handler that ignores its token must not keep the lease alive.
                    watchdog_armed = false;
                    rejected.get_or_insert(OwnershipStatus::Stale);
                    token.cancel(CancelReason::LeaseLost);
                    membership.leave();
                    crate::stdout_log::worker_log!(
                        self.log,
                        warn,
                        parent: &span,
                        "workhorse.task.lease_expired",
                        "No heartbeat was accepted within the task lease",
                        workhorse.task.id = %task.id,
                        workhorse.task.type = %task.task_type,
                        workhorse.task.attempt = task.attempt,
                        workhorse.queue.name = %task.queue,
                        workhorse.worker.id = %self.worker_id
                    );
                }
                () = &mut expiry, if expires.is_some() && expired.is_none() && expiring.is_none()
                    && rejected.is_none() => {
                    // The request runs under the handler span, so a retry span is its child.
                    expiring =
                        Some(Box::pin(self.expire_owned_once(&task).instrument(span.clone())));
                }
                answer = async { expiring.as_mut().expect("the guard checks it").await },
                    if expiring.is_some() => {
                    expiring = None;
                    // The handler still runs, so each failed request gets its record, also when
                    // a stale heartbeat that arrived during the request ends the attempt next.
                    if let Err(error) = &answer {
                        crate::stdout_log::worker_log!(
                            self.log,
                            warn,
                            parent: &span,
                            "workhorse.worker.expiration_request_failed",
                            "Ownership expiration request failed; the worker asks again",
                            workhorse.task.id = %task.id,
                            workhorse.task.type = %task.task_type,
                            workhorse.task.attempt = task.attempt,
                            workhorse.queue.name = %task.queue,
                            workhorse.worker.id = %self.worker_id,
                            error.type = %error.type_name()
                        );
                    }
                    match answer {
                        Ok(status) if decides(status) => {
                            token.cancel(cancel_reason(status));
                            membership.leave();
                            watchdog_armed = false;
                            expired = Some(Ok(status));
                        }
                        _ if stale_beat => {
                            rejected.get_or_insert(OwnershipStatus::Stale);
                            watchdog_armed = false;
                            token.cancel(CancelReason::LeaseLost);
                        }
                        _ => {
                            // not_due is the database refusing an expiry its clock has not
                            // reached, and a failed request proves nothing. The handler keeps
                            // running and renewing, and the worker asks again after a backoff.
                            expiry.as_mut().reset(Instant::now() + expiration_retry);
                            expiration_retry = (expiration_retry * 2).min(EXPIRATION_RETRY_MAXIMUM);
                        }
                    }
                }
                beat = membership.beats.recv(), if beats_open => match beat {
                    Some(Beat::Renewed { sent_at, answered_at }) => {
                        if answered_at < watchdog.deadline() {
                            watchdog.as_mut().reset(sent_at + lease);
                        }
                    }
                    Some(Beat::Rejected(OwnershipStatus::Stale)) if expiring.is_some() => {
                        stale_beat = true;
                        membership.leave();
                    }
                    Some(Beat::Rejected(status)) => {
                        rejected.get_or_insert(status);
                        watchdog_armed = false;
                        token.cancel(cancel_reason(status));
                        membership.leave();
                    }
                    None => beats_open = false,
                },
                () = shutdown.cancelled(), if !token.is_cancelled() => token.cancel(CancelReason::Shutdown),
            }
        };
        // A handler that returned while a request was in flight waits for its answer, so a
        // confirmed expiry is not settled again. An attempt whose ownership already ended drops
        // the request. Renewals continue during the wait, and the lease watchdog bounds it, so a
        // blocked request cannot hold the attempt.
        if let Some(mut request) = expiring.take().filter(|_| rejected.is_none()) {
            loop {
                tokio::select! {
                    answer = &mut request => {
                        // A failed request gets its record here too, as in the other six SDKs
                        // (SM-2067). The handler ended, so the worker does not ask again. The body is
                        // the TypeScript body of this case.
                        if let Err(error) = &answer {
                            crate::stdout_log::worker_log!(
                                self.log,
                                warn,
                                parent: &span,
                                "workhorse.worker.expiration_request_failed",
                                "Worker settles a task without the answer of its expiry request",
                                workhorse.task.id = %task.id,
                                workhorse.task.type = %task.task_type,
                                workhorse.task.attempt = task.attempt,
                                workhorse.queue.name = %task.queue,
                                workhorse.worker.id = %self.worker_id,
                                error.type = %error.type_name()
                            );
                        }
                        match answer {
                            Ok(status) if decides(status) => expired = Some(Ok(status)),
                            _ if stale_beat => {
                                rejected.get_or_insert(OwnershipStatus::Stale);
                            }
                            _ => {}
                        }
                        break;
                    }
                    () = &mut watchdog, if watchdog_armed => {
                        match waiting_beats(&mut membership.beats, watchdog.deadline(), lease) {
                            Waiting::Renewed(ends_at) => {
                                watchdog.as_mut().reset(ends_at);
                                continue;
                            }
                            // A stale verdict ends the wait as the watchdog does.
                            Waiting::Rejected(OwnershipStatus::Stale) | Waiting::Nothing => {}
                            Waiting::Rejected(status) => {
                                rejected.get_or_insert(status);
                                membership.leave();
                                break;
                            }
                        }
                        rejected.get_or_insert(OwnershipStatus::Stale);
                        break;
                    }
                    beat = membership.beats.recv(), if beats_open => match beat {
                        Some(Beat::Renewed { sent_at, answered_at }) => {
                            if answered_at < watchdog.deadline() {
                                watchdog.as_mut().reset(sent_at + lease);
                            }
                        }
                        Some(Beat::Rejected(OwnershipStatus::Stale)) => {
                            stale_beat = true;
                            membership.leave();
                        }
                        Some(Beat::Rejected(status)) => {
                            rejected.get_or_insert(status);
                            membership.leave();
                            break;
                        }
                        None => beats_open = false,
                    },
                }
            }
        }
        drop(membership);
        let span_outcome = SpanOutcome::default();
        let result: HandlerResult = result
            .unwrap_or_else(|panic| Err(HandlerError::from_panic(&task.task_type, false, panic)));

        // A suspending call settled the task in PostgreSQL, so the handler's return is moot.
        let settled = if context.suspended() {
            let outcome = if context.continued() { "succeeded" } else { "suspended" };
            // A handler that ends with anything other than the suspension caught it. The task
            // still suspends, and the warning is the only record that the handler swallowed it
            // (SM-2016).
            if !matches!(&result, Err(error) if error.is_suspension()) {
                crate::stdout_log::worker_log!(
                    self.log,
                    warn,
                    parent: &span,
                    "workhorse.handler.signal_swallowed",
                    "Task handler swallowed its abort signal",
                    workhorse.task.id = %task.id,
                    workhorse.task.type = %task.task_type,
                    workhorse.task.attempt = task.attempt,
                    workhorse.queue.name = %task.queue,
                    workhorse.worker.id = %self.worker_id,
                    workhorse.handler.outcome = outcome
                );
            }
            Ok(outcome)
        } else if context.permit_stale()
            && rejected.is_none()
            && expired.is_none()
            && token.reason() == Some(CancelReason::LeaseLost)
        {
            self.reconcile(&task, Operation::Checkpoint, &span_outcome)
                .instrument(span.clone())
                .await
        } else {
            let reason = token.reason_at_return();
            if permit_failure.is_some()
                && expired.is_none()
                && rejected.is_none()
                && reason.is_none()
            {
                expired = match self.expire_owned_once(&task).instrument(span.clone()).await {
                    Ok(OwnershipStatus::NotDue) => None,
                    answer => Some(answer),
                };
            }
            let result = match (result, permit_failure) {
                (Ok(_), Some(error)) => Err(error),
                (result, _) => result,
            };
            self.settle(&task, result, expired, rejected, reason, slot, &span_outcome)
                .instrument(span.clone())
                .await
        };
        let settled = lease_lost_is_an_outcome(&span, settled);
        let outcome = *settled.as_ref().unwrap_or(&"unknown");
        span_outcome.record(&span, outcome);
        let elapsed = started.elapsed().as_secs_f64() * 1000.0;
        self.record_handler_metrics(&task, outcome, elapsed);
        // An attempt that settled nothing, such as a refused acknowledgement of a delivered
        // cancellation, has no execution record.
        let known = settled.as_ref().ok().copied().filter(|outcome| *outcome != "unknown");
        self.log_handler_finished(&task, &span, known, elapsed);
        settled.map(drop)
    }

    /// Returns a claimed task that has no handler to its queue without an attempt. The worker
    /// writes the records of an execution around the release, as the TypeScript worker does.
    ///
    /// A lost lease ends this activation only, as on the execution path and in TypeScript. Lease
    /// recovery owns the task, so the release records `lease_lost` and returns `Ok`, and the
    /// worker continues to claim. Another error of the release settled nothing, so it stays an
    /// error of the run.
    pub(super) async fn release_missing(&self, task: &ClaimedTask) -> Result<(), Error> {
        let started = Instant::now();
        let span = telemetry::handler_span(task);
        self.log_handler_started(task, &span);
        let span_outcome = SpanOutcome::default();
        let released = lease_lost_is_an_outcome(
            &span,
            self.release(task, true, &span_outcome).instrument(span.clone()).await,
        );
        let outcome = released.as_ref().ok().copied();
        span_outcome.record(&span, outcome.unwrap_or("unknown"));
        let elapsed = started.elapsed().as_secs_f64() * 1000.0;
        // The release is the handler activation, so it records the handler metrics, as the
        // TypeScript worker does.
        self.record_handler_metrics(task, outcome.unwrap_or("unknown"), elapsed);
        self.log_handler_finished(task, &span, outcome, elapsed);
        released.map(drop)
    }

    /// Records `workhorse.handler.duration`, `workhorse.handler.runtime`, and
    /// `workhorse.handler.executions` for one activation. A settlement that failed leaves the
    /// attempt without an outcome. As in TypeScript, its duration records `unknown`, and
    /// `workhorse.handler.executions` does not count it.
    fn record_handler_metrics(&self, task: &ClaimedTask, outcome: &str, elapsed: f64) {
        let attributes = [
            ("workhorse.queue.name", Attribute::Text(&task.queue)),
            ("workhorse.task.type", Attribute::Text(&task.task_type)),
            ("workhorse.handler.outcome", Attribute::Text(outcome)),
        ];
        if outcome != "unknown" {
            self.metrics.add(Counter::HandlerExecutions, 1.0, &attributes);
        }
        // The runtime counter has no outcome, so each queue and task type is one series.
        self.metrics.add(Counter::HandlerRuntime, elapsed, &attributes[..2]);
        self.metrics.record(Histogram::HandlerDuration, elapsed, &attributes);
    }

    /// Writes `workhorse.handler.started`. Each record carries the task identity itself: an
    /// exporter of log records does not copy the fields of the handler span.
    fn log_handler_started(&self, task: &ClaimedTask, span: &tracing::Span) {
        crate::stdout_log::worker_log!(
            self.log,
            debug,
            parent: span,
            "workhorse.handler.started",
            "Task handler started",
            workhorse.task.id = %task.id,
            workhorse.task.type = %task.task_type,
            workhorse.task.attempt = task.attempt,
            workhorse.queue.name = %task.queue,
            workhorse.worker.id = %self.worker_id
        );
    }

    /// Writes `workhorse.task.execution_finished` for a known `outcome`, then
    /// `workhorse.handler.finished`. A settlement that failed has no outcome, so the worker writes
    /// no execution record for it, as the TypeScript worker does.
    fn log_handler_finished(
        &self,
        task: &ClaimedTask,
        span: &tracing::Span,
        outcome: Option<Outcome>,
        elapsed: f64,
    ) {
        if let Some(outcome) = outcome {
            crate::stdout_log::worker_log!(
                self.log,
                info,
                parent: span,
                "workhorse.task.execution_finished",
                "Task execution finished",
                workhorse.task.id = %task.id,
                workhorse.task.type = %task.task_type,
                workhorse.task.attempt = task.attempt,
                workhorse.queue.name = %task.queue,
                workhorse.worker.id = %self.worker_id,
                workhorse.handler.outcome = outcome
            );
        }
        crate::stdout_log::worker_log!(
            self.log,
            debug,
            parent: span,
            "workhorse.handler.finished",
            "Task handler finished",
            workhorse.task.id = %task.id,
            workhorse.task.type = %task.task_type,
            workhorse.task.attempt = task.attempt,
            workhorse.queue.name = %task.queue,
            workhorse.worker.id = %self.worker_id,
            workhorse.handler.duration_ms = elapsed
        );
    }

    /// Settles one attempt from what its supervision observed, and sets its span outcome.
    // Each argument is one observation of the attempt that `execute` passes once.
    #[allow(clippy::too_many_arguments)]
    async fn settle(
        self: &Arc<Self>,
        task: &ClaimedTask,
        result: HandlerResult,
        expired: Option<Result<OwnershipStatus, Error>>,
        rejected: Option<OwnershipStatus>,
        reason: Option<CancelReason>,
        slot: Option<&ActiveSlot>,
        span_outcome: &SpanOutcome,
    ) -> Result<Outcome, Error> {
        let (status, already_expired) = match expired {
            Some(Err(error)) => return Err(error),
            Some(Ok(status)) => (Some(status), true),
            None => (rejected, false),
        };
        match status {
            Some(OwnershipStatus::CancelRequested) => {
                return self.acknowledge_delivered(task, span_outcome).await
            }
            Some(OwnershipStatus::DeadlineExceeded) if already_expired => {
                return Ok("deadline_exceeded")
            }
            Some(OwnershipStatus::TimeoutExceeded) if already_expired => return Ok("timeout"),
            Some(OwnershipStatus::DeadlineExceeded | OwnershipStatus::TimeoutExceeded) => {
                return self.settle_expiration(task, span_outcome).await
            }
            Some(OwnershipStatus::Stale) => return Ok("lease_lost"),
            Some(OwnershipStatus::NotDue) => {
                self.warn_not_due(task);
                return Ok("lease_lost");
            }
            Some(OwnershipStatus::Accepted) | None => {}
        }
        match (reason, &result) {
            (Some(CancelReason::Requested), _) => {
                return self.acknowledge_delivered(task, span_outcome).await
            }
            (Some(CancelReason::DeadlineExceeded | CancelReason::ExecutionTimeout), _) => {
                return self.settle_expiration(task, span_outcome).await
            }
            (Some(CancelReason::LeaseLost), _) => return Ok("lease_lost"),
            // A handler that stopped for shutdown returns the task to the queue without an attempt
            // (ADR 0117). A panic still fails the attempt.
            (Some(CancelReason::Shutdown), Err(error)) if !error.is_panic() => {
                let released = self.release(task, false, span_outcome).await;
                return self.after_shutdown(task, released);
            }
            _ => {}
        }
        let after_shutdown = reason == Some(CancelReason::Shutdown);
        match result {
            Ok(value) => {
                let completed =
                    self.complete(task, value, slot, after_shutdown, span_outcome).await;
                if after_shutdown {
                    return self.after_shutdown(task, completed);
                }
                completed
            }
            Err(error) => self.fail_with_state(task, error, span_outcome).await,
        }
    }

    /// Logs a completion or a release after the shutdown cancellation that failed. The error then
    /// ends the run, and lease recovery settles the task. A lost lease is not a failed write, so it
    /// gets no record, and the caller makes it the outcome `lease_lost` (SM-2074).
    fn after_shutdown(
        &self,
        task: &ClaimedTask,
        settled: Result<Outcome, Error>,
    ) -> Result<Outcome, Error> {
        match &settled {
            Ok(_) | Err(Error::LeaseLost { .. }) => {}
            Err(error) => crate::stdout_log::worker_log!(
                self.log,
                warn,
                "workhorse.worker.shutdown_settlement_failed",
                "Worker could not settle a task after the shutdown abort",
                workhorse.task.id = %task.id,
                workhorse.task.type = %task.task_type,
                workhorse.task.attempt = task.attempt,
                workhorse.queue.name = %task.queue,
                workhorse.worker.id = %self.worker_id,
                error.type = %error.type_name()
            ),
        }
        settled
    }

    /// Settles a result that the task cannot store. After the shutdown cancellation, the worker
    /// returns the task to its queue without an attempt, so the next attempt meets the same check
    /// (ADR 0117). Otherwise the retry policy applies.
    async fn refuse_result(
        &self,
        task: &ClaimedTask,
        error: HandlerError,
        after_shutdown: bool,
        span_outcome: &SpanOutcome,
    ) -> Result<Outcome, Error> {
        if after_shutdown {
            return self.release(task, false, span_outcome).await;
        }
        self.fail_with_state(task, error, span_outcome).await
    }

    /// Asks PostgreSQL once to expire the task's ownership under its fence. If the expiry starts
    /// another attempt, `retry_state` names its state, and the worker records the `workhorse.retry`
    /// span and one `workhorse.tasks.retried` count, as the TypeScript worker does.
    async fn expire_owned_once(&self, task: &ClaimedTask) -> Result<OwnershipStatus, Error> {
        let rows = fenced_rows(
            &self.statements(),
            sql::EXPIRE_OWNED_TELEMETRY_V1,
            &[&task.id, &self.worker_id, &task.fence_token],
        )
        .await?;
        let row = exactly_one(&rows, "expire_owned_telemetry_v1")?;
        let status =
            OwnershipStatus::parse(row.try_get::<_, Option<String>>("status")?.as_deref())?;
        let retry_state = row.try_get::<_, Option<String>>("retry_state")?;
        if let Some(retry_state) = retry_state {
            let span = telemetry::retry_span(task);
            span.record("workhorse.retry.outcome", retry_state.as_str());
            self.metrics.add(
                Counter::Retried,
                1.0,
                &[
                    ("workhorse.queue.name", Attribute::Text(&task.queue)),
                    ("workhorse.task.type", Attribute::Text(&task.task_type)),
                ],
            );
        }
        crate::stdout_log::worker_log!(
            self.log,
            info,
            "workhorse.task.ownership_expired",
            "Owned task lease expired",
            workhorse.task.id = %task.id,
            workhorse.task.type = %task.task_type,
            workhorse.task.attempt = task.attempt,
            workhorse.queue.name = %task.queue,
            workhorse.expiration.status = status.as_str(),
            workhorse.worker.id = %self.worker_id
        );
        Ok(status)
    }

    /// Asks PostgreSQL to expire the task's ownership after the handler returned, retrying briefly
    /// while it is not yet due.
    pub(super) async fn expire_ownership(
        &self,
        task: &ClaimedTask,
    ) -> Result<OwnershipStatus, Error> {
        let budget = Instant::now() + EXPIRATION_BUDGET;
        loop {
            let status = self.expire_owned_once(task).await?;
            if status != OwnershipStatus::NotDue || Instant::now() + EXPIRATION_RETRY > budget {
                return Ok(status);
            }
            tokio::time::sleep(EXPIRATION_RETRY).await;
        }
    }

    fn warn_not_due(&self, task: &ClaimedTask) {
        crate::stdout_log::worker_log!(
            self.log,
            warn,
            _,
            "PostgreSQL did not accept ownership expiration before the retry budget elapsed",
            workhorse.task.id = %task.id,
            workhorse.queue.name = %task.queue,
            workhorse.worker.id = %self.worker_id
        );
    }

    /// Settles a deadline or an attempt timeout that a heartbeat or the handler cancellation
    /// reported, and returns the cause that PostgreSQL settled. A cancellation that won the fence
    /// before the expiry request is that cause.
    async fn settle_expiration(
        &self,
        task: &ClaimedTask,
        span_outcome: &SpanOutcome,
    ) -> Result<Outcome, Error> {
        match self.expire_ownership(task).await? {
            OwnershipStatus::CancelRequested => {
                self.acknowledge_delivered(task, span_outcome).await
            }
            OwnershipStatus::DeadlineExceeded => Ok("deadline_exceeded"),
            OwnershipStatus::TimeoutExceeded => Ok("timeout"),
            OwnershipStatus::NotDue => {
                self.warn_not_due(task);
                Ok("lease_lost")
            }
            OwnershipStatus::Stale | OwnershipStatus::Accepted => {
                Err(Error::LeaseLost { task_id: task.id, operation: Operation::Heartbeat })
            }
        }
    }

    /// Asks PostgreSQL to settle a requested cancellation under the fence, and returns whether it
    /// accepted.
    async fn acknowledge_cancel(&self, task: &ClaimedTask) -> Result<bool, Error> {
        let rows = fenced_rows(
            &self.statements(),
            sql::ACKNOWLEDGE_CANCEL_V1,
            &[&task.id, &self.worker_id, &task.fence_token],
        )
        .await?;
        let accepted = accepted(&rows, "acknowledge_cancel_v1")?;
        crate::stdout_log::worker_log!(
            self.log,
            info,
            "workhorse.task.cancellation_acknowledged",
            "Task cancellation acknowledged",
            workhorse.task.id = %task.id,
            workhorse.task.type = %task.task_type,
            workhorse.task.attempt = task.attempt,
            workhorse.queue.name = %task.queue,
            workhorse.cancel.accepted = accepted,
            workhorse.worker.id = %self.worker_id
        );
        Ok(accepted)
    }

    /// Settles a cancellation that a heartbeat or an expiry request outside a reconciliation
    /// delivered while the handler ran. If PostgreSQL refuses the acknowledgement, the attempt
    /// settled nothing, so it has no outcome and the worker continues, as TypeScript, Python, Ruby,
    /// the JVM, and .NET do. The span outcome is then `stale`, and `unknown` after a failed
    /// request.
    async fn acknowledge_delivered(
        &self,
        task: &ClaimedTask,
        span_outcome: &SpanOutcome,
    ) -> Result<Outcome, Error> {
        match self.acknowledge_cancel(task).await {
            Ok(true) => {
                span_outcome.set("canceled");
                Ok("canceled")
            }
            Ok(false) => {
                span_outcome.set("stale");
                Ok("unknown")
            }
            Err(error) => {
                span_outcome.set("unknown");
                Err(error)
            }
        }
    }

    /// Settles the cancellation that `fail_v1` or `release_owned_v1` answered with, or that
    /// `expire_owned_v1` answered with during the reconciliation of a refused settlement. If
    /// PostgreSQL refuses it, the attempt reports a lost lease, and the span outcome is `stale`, as
    /// in TypeScript. An accepted acknowledgement keeps the span outcome `cancel_requested` of the
    /// answer. An expiry request outside a reconciliation uses `acknowledge_delivered`.
    async fn acknowledge(
        &self,
        task: &ClaimedTask,
        span_outcome: &SpanOutcome,
    ) -> Result<Outcome, Error> {
        if self.acknowledge_cancel(task).await? {
            Ok("canceled")
        } else {
            span_outcome.set("stale");
            Err(Error::LeaseLost { task_id: task.id, operation: Operation::Heartbeat })
        }
    }

    /// Explains a rejected settlement: a cancellation or expiration that won, or a lost lease. It
    /// sets the cause that it settled as the span outcome.
    async fn reconcile(
        &self,
        task: &ClaimedTask,
        operation: Operation,
        span_outcome: &SpanOutcome,
    ) -> Result<Outcome, Error> {
        span_outcome.set("unknown");
        if self.acknowledge_cancel(task).await? {
            span_outcome.set("canceled");
            return Ok("canceled");
        }
        match self.expire_ownership(task).await? {
            OwnershipStatus::CancelRequested => {
                let acknowledged = self.acknowledge(task, span_outcome).await?;
                span_outcome.set("canceled");
                Ok(acknowledged)
            }
            OwnershipStatus::DeadlineExceeded => {
                span_outcome.set("deadline_exceeded");
                Ok("deadline_exceeded")
            }
            OwnershipStatus::TimeoutExceeded => {
                span_outcome.set("timeout_exceeded");
                Ok("timeout")
            }
            _ => {
                span_outcome.set("stale");
                Err(Error::LeaseLost { task_id: task.id, operation })
            }
        }
    }

    async fn complete(
        self: &Arc<Self>,
        task: &ClaimedTask,
        result: Value,
        slot: Option<&ActiveSlot>,
        after_shutdown: bool,
        span_outcome: &SpanOutcome,
    ) -> Result<Outcome, Error> {
        if let Some(version) = &task.contract_version {
            if let Err(error) = self.validate_result(task, version, &result).await {
                return self.refuse_result(task, error, after_shutdown, span_outcome).await;
            }
        }
        if holds_nul(&result) {
            let message = format!(
                "{} result contains a NUL character or an unpaired surrogate, which PostgreSQL \
                 jsonb cannot store",
                task.task_type
            );
            return self
                .refuse_result(task, HandlerError::new(message), after_shutdown, span_outcome)
                .await;
        }
        if let Some(limit) = task.result_max_bytes {
            // PostgreSQL would refuse the completion, which ends the settlement rather than the
            // attempt and leaves the task active until lease recovery.
            if jsonb_text_bytes(&result) > usize::try_from(limit).unwrap_or(0) {
                let message =
                    format!("{} result exceeds its configured size limit", task.task_type);
                let error = HandlerError::named("TaskValueSizeLimitError", message);
                return self.refuse_result(task, error, after_shutdown, span_outcome).await;
            }
        }
        let accepted = if task.fast_tier {
            self.complete_fast(task, result, slot).await?
        } else {
            self.complete_full(task, &result).await?
        };
        if !accepted {
            crate::stdout_log::worker_log!(
                self.log,
                info,
                "workhorse.task.completion_rejected",
                "Stale task completion rejected",
                workhorse.task.id = %task.id,
                workhorse.task.type = %task.task_type,
                workhorse.task.attempt = task.attempt,
                workhorse.queue.name = %task.queue,
                workhorse.complete.accepted = false,
                workhorse.worker.id = %self.worker_id
            );
            return self.reconcile(task, Operation::Complete, span_outcome).await;
        }
        self.metrics.add(
            Counter::Completed,
            1.0,
            &[
                ("workhorse.queue.name", Attribute::Text(&task.queue)),
                ("workhorse.task.type", Attribute::Text(&task.task_type)),
            ],
        );
        // A debug record: a successful task gives one info record, execution_finished (ADR 0131
        // section 6, item 1).
        crate::stdout_log::worker_log!(
            self.log,
            debug,
            "workhorse.task.completed",
            "Task completed",
            workhorse.task.id = %task.id,
            workhorse.task.type = %task.task_type,
            workhorse.task.attempt = task.attempt,
            workhorse.queue.name = %task.queue,
            workhorse.complete.accepted = true,
            workhorse.worker.id = %self.worker_id
        );
        Ok("succeeded")
    }

    async fn complete_full(&self, task: &ClaimedTask, result: &Value) -> Result<bool, Error> {
        let rows = fenced_rows(
            &self.statements(),
            sql::COMPLETE_V1,
            &[&task.id, &self.worker_id, &task.fence_token, result],
        )
        .await?;
        accepted(&rows, "complete_v1")
    }

    /// Completes a fast-tier attempt through the batched statement, which may also claim the
    /// successors this task's slot and its cohort's free slots can run (ADR 0076, rules 3, 12
    /// and 14).
    ///
    /// A queue that left the fast tier after the claim rejects that statement, so the attempt
    /// completes through `complete_v1` instead and claims nothing.
    async fn complete_fast(
        self: &Arc<Self>,
        task: &ClaimedTask,
        result: Value,
        slot: Option<&ActiveSlot>,
    ) -> Result<bool, Error> {
        let reservation = slot.and_then(|slot| slot.ticket.reserve());
        let (limit, cohort) = reservation
            .as_ref()
            .map_or((0, 0), |reservation| (reservation.limit(), reservation.cohort()));
        match self.complete_batched(task, result.clone(), limit, cohort).await {
            Ok((accepted, claimed)) => {
                if let (Some(reservation), Some(slot)) = (reservation, slot) {
                    if reservation.settle(Some(claimed)) {
                        slot.hand_over();
                    }
                }
                Ok(accepted)
            }
            Err(Error::FastTierUnsupported { .. }) => {
                // The fused claim never ran, so it hands nothing over and backs nothing off.
                drop(reservation);
                self.complete_full(task, &result).await
            }
            Err(error) => Err(error),
        }
    }

    /// Checks a result against the task's pinned contract, caching each compiled schema.
    async fn validate_result(
        &self,
        task: &ClaimedTask,
        version: &str,
        result: &Value,
    ) -> Result<(), HandlerError> {
        // A joined string would let a separator inside a type or version collide with another pair.
        let key = (task.task_type.clone(), version.to_owned());
        let cached = lock(&self.contracts).get(&key).cloned();
        let schema = match cached {
            Some(schema) => schema,
            None => {
                let schema = self.load_result_schema(task, version).await.map_err(|error| {
                    HandlerError::named("ContractUnavailable", error.to_string())
                })?;
                lock(&self.contracts).insert(key, Arc::clone(&schema));
                schema
            }
        };
        if schema.is_valid(result) {
            return Ok(());
        }
        Err(HandlerError::named(
            "ContractValidationError",
            format!("result does not match contract {}@{version}", task.task_type),
        ))
    }

    async fn load_result_schema(
        &self,
        task: &ClaimedTask,
        version: &str,
    ) -> Result<Arc<crate::contracts::ContractSchema>, Error> {
        let rows = self
            .statements()
            .rows(&crate::contracts::CONTRACT_DEFINITION_TEXT, &[&task.task_type, &Some(version)])
            .await?;
        let [row] = rows.as_slice() else {
            return Err(Error::ContractUnavailable {
                task_type: task.task_type.clone(),
                version: version.into(),
            });
        };
        let schema: String = row.try_get("schema")?;
        let result = crate::contracts::compile_stored_member(&schema, "result")?;
        match result {
            Some(result) => Ok(Arc::new(result)),
            None => Ok(Arc::new(crate::contracts::compile_contract_schema(&Value::Bool(true))?)),
        }
    }

    /// Returns an owned task to its queue without consuming an attempt.
    ///
    /// The worker writes `workhorse.task.release_processed` with the status that PostgreSQL
    /// returned, for each answer, as the other six SDKs do (SM-2086). The status is also the span
    /// outcome.
    async fn release(
        &self,
        task: &ClaimedTask,
        missing: bool,
        span_outcome: &SpanOutcome,
    ) -> Result<Outcome, Error> {
        if missing {
            crate::stdout_log::worker_log!(
                self.log,
                warn,
                "workhorse.handler.missing",
                "No handler registered for the claimed task type",
                workhorse.task.id = %task.id,
                workhorse.task.type = %task.task_type,
                workhorse.task.attempt = task.attempt,
                workhorse.queue.name = %task.queue,
                workhorse.worker.id = %self.worker_id
            );
        }
        let rows = fenced_rows(
            &self.statements(),
            sql::RELEASE_OWNED_V1,
            &[&task.id, &self.worker_id, &task.fence_token],
        )
        .await?;
        let status: Option<String> = exactly_one(&rows, "release_owned_v1")?.try_get("status")?;
        let status = status.unwrap_or_default();
        crate::stdout_log::worker_log!(
            self.log,
            info,
            "workhorse.task.release_processed",
            "Owned task release processed",
            workhorse.task.id = %task.id,
            workhorse.task.type = %task.task_type,
            workhorse.task.attempt = task.attempt,
            workhorse.queue.name = %task.queue,
            workhorse.worker.id = %self.worker_id,
            workhorse.release.status = status.as_str()
        );
        span_outcome.set(&status);
        match status.as_str() {
            "released" => Ok("released"),
            "cancel_requested" => self.acknowledge(task, span_outcome).await,
            "deadline_exceeded" => Ok("deadline_exceeded"),
            "timeout_exceeded" => Ok("timeout"),
            "stale" => self.reconcile(task, Operation::Release, span_outcome).await,
            "not_due" => Ok("lease_lost"),
            _ => Err(Error::UnexpectedStatus { operation: Operation::Release, status }),
        }
    }

    /// Submits a failure; PostgreSQL applies the retry policy and returns the resulting state.
    async fn fail_with_state(
        &self,
        task: &ClaimedTask,
        error: HandlerError,
        span_outcome: &SpanOutcome,
    ) -> Result<Outcome, Error> {
        // The settlement runs under the handler span. The handler error gets the error status
        // before the write, so the status stays when PostgreSQL then reports a lost lease, as in
        // TypeScript.
        tracing::Span::current().record("otel.status_code", "error");
        let envelope = failure_envelope(&error, task.redact_error_details);
        let delay = if error.is_conflict() {
            Some(-1)
        } else if error.uses_stored_retry_policy() {
            None
        } else {
            self.options
                .retry_delay
                .as_ref()
                .and_then(|delay| delay(task.attempt, task))
                .map(retry_delay_millis)
                .transpose()?
        };
        let span = telemetry::retry_span(task);
        let state = self.write_failure(task, &envelope, delay).instrument(span.clone()).await;
        let state = match state {
            Ok(state) => state,
            Err(error) => {
                // As on the handler span, the error is the span status. The worker writes no
                // exception event.
                span.record("otel.status_code", "error");
                span.record("otel.status_message", error.to_string().as_str());
                return Err(error);
            }
        };
        drop(span);
        // As in TypeScript, the span outcome is the state that fail_v1 returns, such as `ready` or
        // `scheduled` for a retry, unless a refused acknowledgement or a reconciliation replaces it.
        span_outcome.set(&state);
        match state.as_str() {
            "ready" | "scheduled" => Ok("retry"),
            "failed" => Ok("failed"),
            "cancel_requested" => self.acknowledge(task, span_outcome).await,
            "deadline_exceeded" => Ok("deadline_exceeded"),
            "timeout_exceeded" => Ok("timeout"),
            "stale" => self.reconcile(task, Operation::Fail, span_outcome).await,
            _ => Err(Error::UnexpectedStatus { operation: Operation::Fail, status: state }),
        }
    }

    /// Sends one failure to `fail_v1` under the `workhorse.retry` span and returns the state that
    /// PostgreSQL settled. The span covers the write, its metrics, and its log record, as in the
    /// TypeScript worker. A cancellation acknowledgement or a reconciliation that follows is outside
    /// the span.
    async fn write_failure(
        &self,
        task: &ClaimedTask,
        envelope: &Value,
        delay: Option<i32>,
    ) -> Result<String, Error> {
        let rows = fenced_rows(
            &self.statements(),
            sql::FAIL_V2,
            &[&task.id, &self.worker_id, &task.fence_token, envelope, &delay],
        )
        .await?;
        let state: Option<String> = exactly_one(&rows, "fail_v2")?.try_get("state")?;
        let state = state.unwrap_or_default();
        tracing::Span::current().record("workhorse.retry.outcome", state.as_str());
        // TypeScript writes this record for each answer, also for cancel_requested and stale.
        crate::stdout_log::worker_log!(
            self.log,
            info,
            "workhorse.task.failure_processed",
            "Task attempt failure processed",
            workhorse.task.id = %task.id,
            workhorse.task.type = %task.task_type,
            workhorse.task.attempt = task.attempt,
            workhorse.queue.name = %task.queue,
            workhorse.attempt.outcome = %state,
            workhorse.worker.id = %self.worker_id
        );
        if !matches!(
            state.as_str(),
            "ready" | "scheduled" | "failed" | "deadline_exceeded" | "timeout_exceeded"
        ) {
            return Ok(state);
        }
        let dimensions = [
            ("workhorse.queue.name", Attribute::Text(&task.queue)),
            ("workhorse.task.type", Attribute::Text(&task.task_type)),
        ];
        self.metrics.add(
            Counter::Failed,
            1.0,
            &[dimensions[0], dimensions[1], ("workhorse.attempt.outcome", Attribute::Text(&state))],
        );
        if matches!(state.as_str(), "ready" | "scheduled") {
            self.metrics.add(Counter::Retried, 1.0, &dimensions);
        }
        Ok(state)
    }
}

/// Makes a lost lease an outcome of the attempt, not an error. Any other error is a failed
/// statement, so the handler span gets the error status, as in TypeScript. A lost lease, a refused
/// acknowledgement, a cancellation, a timeout, a deadline, and a release give no error status.
fn lease_lost_is_an_outcome(
    span: &tracing::Span,
    settled: Result<Outcome, Error>,
) -> Result<Outcome, Error> {
    match settled {
        Err(Error::LeaseLost { .. }) => Ok("lease_lost"),
        Err(error) => {
            span.record("otel.status_code", "error");
            Err(error)
        }
        ok => ok,
    }
}

fn accepted(rows: &[tokio_postgres::Row], function: &str) -> Result<bool, Error> {
    Ok(exactly_one(rows, function)?.try_get::<_, Option<bool>>("accepted")?.unwrap_or(false))
}

/// Reports a string or key holding NUL, which jsonb refuses with SQLSTATE 22P05. A Rust string
/// cannot hold an unpaired surrogate, so NUL is the one character a result can carry that jsonb
/// cannot store.
fn holds_nul(value: &Value) -> bool {
    match value {
        Value::String(text) => text.contains('\0'),
        Value::Array(items) => items.iter().any(holds_nul),
        Value::Object(entries) => {
            entries.iter().any(|(key, entry)| key.contains('\0') || holds_nul(entry))
        }
        Value::Null | Value::Bool(_) | Value::Number(_) => false,
    }
}

/// The failure envelope of `protocol/v1/failures.json` that `fail_v2` stores for `error`.
fn failure_envelope(error: &HandlerError, redact: bool) -> Value {
    if redact {
        return json!({"name": "RedactedTaskError", "message": "Task handler failed; details redacted"});
    }
    let name = storable_text(error.name.as_deref().unwrap_or("Error"));
    let message = storable_text(&error.message);
    let stack = error.stack.as_deref().map(storable_text);
    let bounded_name = utf8_prefix(&name, ENVELOPE_NAME_MAX_BYTES);
    let bounded_message = utf8_prefix(&message, ENVELOPE_MESSAGE_MAX_BYTES);
    let bounded_stack = stack.as_deref().map(|text| utf8_prefix(text, ENVELOPE_STACK_MAX_BYTES));
    let truncated = bounded_name.len() != name.len()
        || bounded_message.len() != message.len()
        || bounded_stack.map(str::len) != stack.as_deref().map(str::len);
    let mut envelope = json!({
        "name": bounded_name,
        "message": bounded_message,
        "stack": bounded_stack,
    });
    if truncated {
        envelope["truncated"] = Value::Bool(true);
    }
    envelope
}

// The UTF-8 byte limit of each envelope field, as `protocol/v1/failures.json` states it (SM-1983).
// `bound_error_envelope_v1` applies the same cut, so `fail_v2` does not change this envelope.
const ENVELOPE_NAME_MAX_BYTES: usize = 1024;
const ENVELOPE_MESSAGE_MAX_BYTES: usize = 16_384;
const ENVELOPE_STACK_MAX_BYTES: usize = 65_536;

/// The longest prefix of `text` whose UTF-8 form has at most `max_bytes` bytes. A Rust string is
/// UTF-8, so the cut moves back to a character boundary.
fn utf8_prefix(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut cut = max_bytes;
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    &text[..cut]
}

/// Returns `text` with each NUL replaced by U+FFFD, as the JVM and .NET workers do. jsonb refuses
/// NUL, and a refused envelope would end the worker instead of recording the handler's failure. A
/// Rust string cannot hold the unpaired surrogate that those workers also replace.
fn storable_text(text: &str) -> String {
    text.replace('\0', "\u{FFFD}")
}

/// Converts a retry delay override to the milliseconds that `fail_v1` takes. The delay rounds to the
/// nearest millisecond, half up. A delay that rounds above the PostgreSQL integer maximum is an
/// error before `fail_v1`; the worker never clamps it (ADR 0111).
fn retry_delay_millis(delay: Duration) -> Result<i32, Error> {
    let millis = (delay.as_nanos() + 500_000) / 1_000_000;
    i32::try_from(millis).map_err(|_| {
        Error::invalid(format!(
            "retry_delay returned {delay:?}; it must return None or a duration from 0 through \
             2147483647 ms"
        ))
    })
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;

    use super::{failure_envelope, retry_delay_millis, storable_text, utf8_prefix};
    use crate::Error;
    use crate::HandlerError;

    #[test]
    fn storable_text_replaces_only_nul() {
        assert_eq!(storable_text("a\0b \u{1F600} \u{FFFD}"), "a\u{FFFD}b \u{1F600} \u{FFFD}");
        assert_eq!(storable_text("plain"), "plain");
    }

    // A handler names its own error, so the name is cleaned too (SM-1650).
    #[test]
    fn failure_envelope_cleans_every_field() {
        let mut error = HandlerError::named("Payment\0Declined", "card\0declined");
        error.stack = Some("at\0fixture".into());
        assert_eq!(
            failure_envelope(&error, false),
            json!({
                "name": "Payment\u{FFFD}Declined",
                "message": "card\u{FFFD}declined",
                "stack": "at\u{FFFD}fixture",
            })
        );
        assert_eq!(
            failure_envelope(&error, true),
            json!({"name": "RedactedTaskError", "message": "Task handler failed; details redacted"})
        );
    }

    // SM-1983: each field is cut at a character boundary to its UTF-8 byte limit.
    #[test]
    fn failure_envelope_cuts_each_field_without_splitting_a_character() {
        assert_eq!(utf8_prefix("a\u{e9}", 2), "a");
        assert_eq!(utf8_prefix("a\u{e9}", 3), "a\u{e9}");
        assert_eq!(utf8_prefix("\u{20ac}\u{20ac}", 5), "\u{20ac}");
        assert_eq!(utf8_prefix("a\u{1F600}", 4), "a");
        assert_eq!(utf8_prefix("a\u{1F600}", 5), "a\u{1F600}");
        let mut error =
            HandlerError::named(format!("a{}", "\u{20ac}".repeat(342)), "m".repeat(70_000));
        error.stack = Some(format!("a{}", "\u{1F600}".repeat(16_384)));
        assert_eq!(
            failure_envelope(&error, false),
            json!({
                "name": format!("a{}", "\u{20ac}".repeat(341)),
                "message": "m".repeat(16_384),
                "stack": format!("a{}", "\u{1F600}".repeat(16_383)),
                "truncated": true,
            })
        );
    }

    // fail_v1 takes an integer, so the override range ends at 2147483647 ms (SM-1668 PAR-06).
    #[test]
    fn retry_delay_millis_rounds_half_up_and_refuses_values_above_the_limit() {
        let limit = Duration::from_millis(2_147_483_647);
        assert_eq!(retry_delay_millis(limit).unwrap(), 2_147_483_647);
        assert_eq!(retry_delay_millis(limit + Duration::from_micros(499)).unwrap(), 2_147_483_647);
        assert_eq!(retry_delay_millis(Duration::ZERO).unwrap(), 0);
        assert_eq!(retry_delay_millis(Duration::from_micros(1_400)).unwrap(), 1);
        assert_eq!(retry_delay_millis(Duration::from_micros(1_500)).unwrap(), 2);
        for refused in [
            Duration::from_millis(2_147_483_648),
            limit + Duration::from_micros(500),
            Duration::MAX,
        ] {
            assert!(
                matches!(retry_delay_millis(refused), Err(Error::InvalidArgument(message)) if message.contains("retry_delay")),
                "{refused:?} must be refused"
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn rejected_beat_unregisters_task_from_heartbeat_loop_while_handler_runs() {
        use std::sync::Arc;

        use chrono::Utc;
        use futures_util::FutureExt;
        use tokio::sync::{oneshot, Notify};
        use tokio::time::Instant;
        use tokio_util::sync::CancellationToken as StopToken;
        use uuid::Uuid;

        use super::super::heartbeat::Beat;
        use super::super::{OwnershipStatus, Worker};
        use crate::{ClaimedTask, WorkerOptions};

        let mut config = deadpool_postgres::Config::new();
        config.host = Some("/nonexistent-workhorse-socket".into());
        config.dbname = Some("unused".into());
        config.pool = Some(deadpool_postgres::PoolConfig::new(3));
        let pool = config
            .create_pool(Some(deadpool_postgres::Runtime::Tokio1), tokio_postgres::NoTls)
            .unwrap();
        let worker = Worker::new(pool, WorkerOptions::default()).unwrap();
        let inner = Arc::clone(&worker.0);
        let task_id = Uuid::new_v4();
        let task = ClaimedTask {
            id: task_id,
            task_type: "work".into(),
            queue: "default".into(),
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
            claim_sent_at: Instant::now(),
            fast_tier: false,
        };
        let (started_tx, started_rx) = oneshot::channel();
        let started_tx = Arc::new(std::sync::Mutex::new(Some(started_tx)));
        let release = Arc::new(Notify::new());
        let held = Arc::clone(&release);
        let handler = Arc::new(move |_payload, _context| {
            let started_tx = Arc::clone(&started_tx);
            let held = Arc::clone(&held);
            async move {
                if let Some(tx) = started_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                held.notified().await;
                Ok(json!(null))
            }
            .boxed()
        });
        let run = tokio::spawn({
            let inner = Arc::clone(&inner);
            async move { inner.execute(task, handler, StopToken::new(), None).await }
        });
        started_rx.await.unwrap();

        let beats = inner.heartbeats.member_beats(task_id).expect("task registered for heartbeat");
        beats.send(Beat::Rejected(OwnershipStatus::Stale)).await.unwrap();
        tokio::task::yield_now().await;
        assert!(
            inner.heartbeats.member_beats(task_id).is_none(),
            "rejected task must leave the heartbeat loop before the handler exits"
        );

        release.notify_one();
        run.await.unwrap().unwrap();
    }

    /// A PostgreSQL socket that takes each connection and never answers, so a request on it
    /// stays in flight. Its directory goes away with it. It needs a Unix socket, so it and the
    /// tests that use it build only on Unix.
    #[cfg(unix)]
    struct SilentPostgres {
        directory: std::path::PathBuf,
        listener: std::os::unix::net::UnixListener,
        connections: Vec<std::os::unix::net::UnixStream>,
    }

    #[cfg(unix)]
    impl SilentPostgres {
        fn new() -> Self {
            let directory =
                std::env::temp_dir().join(format!("workhorse-silent-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir(&directory).unwrap();
            let listener =
                std::os::unix::net::UnixListener::bind(directory.join(".s.PGSQL.5432")).unwrap();
            listener.set_nonblocking(true).unwrap();
            Self { directory, listener, connections: Vec::new() }
        }

        /// Takes the connections that wait, and returns how many connected so far.
        fn connected(&mut self) -> usize {
            while let Ok((stream, _)) = self.listener.accept() {
                self.connections.push(stream);
            }
            self.connections.len()
        }
    }

    #[cfg(unix)]
    impl Drop for SilentPostgres {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.directory);
        }
    }

    /// One execution that a test holds. `release` lets the handler return.
    struct HeldExecution {
        inner: std::sync::Arc<super::super::Inner>,
        task_id: uuid::Uuid,
        /// The end of the first lease window.
        window_ends: tokio::time::Instant,
        cancellation: super::super::CancellationToken,
        release: std::sync::Arc<tokio::sync::Notify>,
        run: tokio::task::JoinHandle<Result<(), Error>>,
    }

    /// Starts one execution on a pool that reaches `host`, and waits until the handler runs. The
    /// handler returns only when the test releases it. A task with `deadline_at` asks PostgreSQL to
    /// expire it from that time on.
    async fn held_execution_on(
        host: &std::path::Path,
        deadline_at: Option<chrono::DateTime<chrono::Utc>>,
    ) -> HeldExecution {
        use std::sync::Arc;

        use chrono::Utc;
        use futures_util::FutureExt;
        use tokio::sync::{oneshot, Notify};
        use tokio::time::Instant;
        use tokio_util::sync::CancellationToken as StopToken;
        use uuid::Uuid;

        use super::super::Worker;
        use crate::{ClaimedTask, WorkerOptions};

        let mut config = deadpool_postgres::Config::new();
        config.host = Some(host.to_str().unwrap().into());
        config.dbname = Some("unused".into());
        config.pool = Some(deadpool_postgres::PoolConfig::new(3));
        let pool = config
            .create_pool(Some(deadpool_postgres::Runtime::Tokio1), tokio_postgres::NoTls)
            .unwrap();
        let worker = Worker::new(pool, WorkerOptions::default()).unwrap();
        let inner = Arc::clone(&worker.0);
        let task_id = Uuid::new_v4();
        let claim_sent_at = Instant::now();
        let task = ClaimedTask {
            id: task_id,
            task_type: "work".into(),
            queue: "default".into(),
            priority: 0,
            payload: json!({}),
            contract_version: None,
            result_max_bytes: None,
            redact_error_details: false,
            trace_context: None,
            attempt: 1,
            max_attempts: 1,
            retry_policy: json!({}),
            deadline_at,
            execution_timeout: None,
            attempt_timeout_at: None,
            fence_token: 1,
            lease_expires_at: Utc::now(),
            claim_sent_at,
            fast_tier: false,
        };
        let (started_tx, started_rx) = oneshot::channel();
        let started_tx = Arc::new(std::sync::Mutex::new(Some(started_tx)));
        let release = Arc::new(Notify::new());
        let held = Arc::clone(&release);
        let handler = Arc::new(move |_payload, context: crate::HandlerContext| {
            let started_tx = Arc::clone(&started_tx);
            let held = Arc::clone(&held);
            async move {
                if let Some(tx) = started_tx.lock().unwrap().take() {
                    let _ = tx.send(context.cancellation().clone());
                }
                held.notified().await;
                Ok(json!(null))
            }
            .boxed()
        });
        let run = tokio::spawn({
            let inner = Arc::clone(&inner);
            async move { inner.execute(task, handler, StopToken::new(), None).await }
        });
        let cancellation = started_rx.await.unwrap();
        let window_ends = claim_sent_at + inner.options.lease_duration;
        HeldExecution { inner, task_id, window_ends, cancellation, release, run }
    }

    /// Starts one execution whose handler does not return, on a pool that cannot connect.
    async fn held_execution() -> (
        std::sync::Arc<super::super::Inner>,
        uuid::Uuid,
        tokio::time::Instant,
        tokio::task::JoinHandle<Result<(), Error>>,
    ) {
        let held =
            held_execution_on(std::path::Path::new("/nonexistent-workhorse-socket"), None).await;
        (held.inner, held.task_id, held.window_ends, held.run)
    }

    // SM-2103: the heartbeat loop queues a renewal that PostgreSQL accepted 1 ms before the window
    // ends, and the execution reads it only at the end, for example after a slow log record. On the
    // paused current-thread clock, the test wakes at the end of the window in the same timer pass
    // as the watchdog and is polled first, so it queues the renewal while the watchdog is ready.
    // The execution then has two ready branches, and `select!` picks one at random. The case repeats
    // so that it reaches both. The renewal moves the window, so the task keeps its lease.
    #[tokio::test(start_paused = true)]
    async fn a_renewal_answered_inside_the_window_survives_a_late_read() {
        use super::super::heartbeat::Beat;

        for _ in 0..24 {
            let (inner, task_id, window_ends, run) = held_execution().await;
            tokio::time::sleep_until(window_ends).await;
            let beats = inner.heartbeats.member_beats(task_id).expect("task registered");
            let answered_at = window_ends - Duration::from_millis(1);
            beats.try_send(Beat::Renewed { sent_at: answered_at, answered_at }).unwrap();
            tokio::time::sleep(Duration::from_millis(1)).await;
            assert!(
                inner.heartbeats.member_beats(task_id).is_some(),
                "a renewal answered inside the window lost the lease"
            );
            run.abort();
        }
    }

    // SM-2103: a renewal whose answer arrived after the window ended does not open it again, also
    // when the execution reads it together with the watchdog.
    #[tokio::test(start_paused = true)]
    async fn a_renewal_answered_after_the_window_does_not_reopen_it() {
        use super::super::heartbeat::Beat;

        for _ in 0..8 {
            let (inner, task_id, window_ends, run) = held_execution().await;
            tokio::time::sleep_until(window_ends).await;
            let beats = inner.heartbeats.member_beats(task_id).expect("task registered");
            beats
                .try_send(Beat::Renewed { sent_at: window_ends, answered_at: window_ends })
                .unwrap();
            tokio::time::sleep(Duration::from_millis(1)).await;
            assert!(
                inner.heartbeats.member_beats(task_id).is_none(),
                "a renewal answered after the window kept the lease"
            );
            run.abort();
        }
    }

    // SM-2103: the watchdog fires while an expiry request is in flight. The beat channel holds a
    // renewal that PostgreSQL accepted 1 ms before the window ended, then a stale verdict. The beat
    // branch reads them in turn: the renewal moves the window, and the stale verdict waits for the
    // expiry answer. The watchdog must have the same result, so the handler keeps its lease. The
    // case repeats so that `select!` picks each ready branch.
    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn a_renewal_before_a_stale_verdict_keeps_the_lease_while_an_expiry_runs() {
        use super::super::heartbeat::Beat;
        use super::super::OwnershipStatus;

        for _ in 0..24 {
            let mut postgres = SilentPostgres::new();
            let held = held_execution_on(&postgres.directory, Some(chrono::Utc::now())).await;
            tokio::time::sleep_until(held.window_ends).await;
            let beats = held.inner.heartbeats.member_beats(held.task_id).expect("task registered");
            let answered_at = held.window_ends - Duration::from_millis(1);
            beats.try_send(Beat::Renewed { sent_at: answered_at, answered_at }).unwrap();
            beats.try_send(Beat::Rejected(OwnershipStatus::Stale)).unwrap();
            tokio::time::sleep(Duration::from_millis(1)).await;
            assert_eq!(postgres.connected(), 1, "the expiry request did not start");
            assert!(
                !held.cancellation.is_cancelled(),
                "a renewal before a stale verdict lost the lease while the expiry request ran: {:?}",
                held.cancellation.reason()
            );
            held.run.abort();
        }
    }

    // SM-2103: the handler returned, and the execution waits for the answer of its expiry request.
    // The watchdog fires with a timely renewal and then a stale verdict in the beat channel. The
    // renewal moves the window, so the execution keeps waiting until the new window ends.
    #[cfg(unix)]
    #[tokio::test(start_paused = true)]
    async fn a_renewal_before_a_stale_verdict_keeps_the_wait_for_the_expiry_answer() {
        use super::super::heartbeat::Beat;
        use super::super::OwnershipStatus;

        for _ in 0..24 {
            let mut postgres = SilentPostgres::new();
            let held = held_execution_on(&postgres.directory, Some(chrono::Utc::now())).await;
            tokio::time::sleep_until(held.window_ends - Duration::from_millis(2)).await;
            assert_eq!(postgres.connected(), 1, "the expiry request did not start");
            held.release.notify_one();
            tokio::time::sleep_until(held.window_ends).await;
            let beats = held.inner.heartbeats.member_beats(held.task_id).expect("task registered");
            let answered_at = held.window_ends - Duration::from_millis(1);
            beats.try_send(Beat::Renewed { sent_at: answered_at, answered_at }).unwrap();
            beats.try_send(Beat::Rejected(OwnershipStatus::Stale)).unwrap();
            tokio::time::sleep(Duration::from_millis(1)).await;
            assert!(
                !held.run.is_finished(),
                "a renewal before a stale verdict ended the wait for the expiry answer"
            );
            tokio::time::sleep_until(answered_at + held.inner.options.lease_duration).await;
            tokio::time::sleep(Duration::from_millis(1)).await;
            assert!(held.run.is_finished(), "the renewed window did not bound the wait");
            held.run.await.unwrap().unwrap();
        }
    }
}
