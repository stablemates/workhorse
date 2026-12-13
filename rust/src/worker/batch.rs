//! A process-local rendezvous that hands tasks of one type to a handler together.
//!
//! Each member keeps its own claim, lease and settlement. The batch only shares one handler call,
//! and each member waits for its positional outcome or its own cancellation.
use std::collections::HashMap;
use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use futures_util::future::BoxFuture;
use futures_util::FutureExt;
use serde_json::Value;
use tokio::sync::oneshot;
use tokio::time::Instant;
use uuid::Uuid;

use super::handler::{self, ErasedHandler};
use super::{lock, sql, Inner, Worker};
use crate::fenced_write::fenced_rows;
use crate::telemetry::{Attribute, Histogram};
use crate::{
    BatchHandlerContext, BatchItem, BatchOptions, BatchResult, HandlerContext, HandlerError,
};

const MAX_BATCH_SIZE: usize = 100;
const MAX_BATCH_LINGER: Duration = Duration::from_secs(60);

type BatchHandler<P, R> =
    Arc<dyn Fn(Vec<BatchItem<P>>) -> BoxFuture<'static, Vec<BatchResult<R>>> + Send + Sync>;

struct Member<P, R> {
    arrival: u64,
    arrived: Instant,
    item: BatchItem<P>,
    /// Dropped once the dispatch finishes (including any failure evidence write), waking normal
    /// members.
    result: oneshot::Sender<()>,
    /// Dropped as soon as the callback outcome is saved in `returned`, before any failure evidence
    /// write, so a cancelled member does not wait for a blocked evidence write during shutdown.
    saved: oneshot::Sender<()>,
    /// The outcome of the callback for this member. The dispatch saves it, with the cancellation
    /// reason when the callback returned, under this lock and before the failure evidence write.
    /// Only the dispatch and this member take the lock (ADR 0117).
    returned: Returned<R>,
}

type Returned<R> = Arc<Mutex<Option<Result<R, HandlerError>>>>;

/// The outcome of a member that the dispatch woke: the saved outcome of its callback, or the
/// abandoned error if the dispatch ended without one.
fn delivered<R>(returned: &Returned<R>) -> Result<R, HandlerError> {
    lock(returned).take().unwrap_or_else(|| Err(abandoned()))
}

struct Pending<P, R> {
    next: u64,
    queues: HashMap<String, Vec<Member<P, R>>>,
}

/// Removes a member from its queue when the execution that added it ends, however it ends.
///
/// Removing a member that a callback already took finds nothing, so the guard is harmless after
/// a dispatch.
struct Registration<'a, P, R> {
    coordinator: &'a Coordinator<P, R>,
    queue: &'a str,
    arrival: u64,
}

impl<P, R> Drop for Registration<'_, P, R> {
    fn drop(&mut self) {
        let _ = self.coordinator.remove(self.queue, self.arrival);
    }
}

struct Coordinator<P, R> {
    /// Weak, because the worker's handler map owns this coordinator through the erased handler.
    worker: Weak<Inner>,
    task_type: String,
    options: BatchOptions,
    handler: BatchHandler<P, R>,
    pending: Mutex<Pending<P, R>>,
    /// Runs with the arrival's number once it has released the lock it was added under.
    #[cfg(test)]
    arrived: Box<dyn Fn(u64) + Send + Sync>,
}

impl Worker {
    /// Registers a batch handler for `task_type`, replacing any earlier handler.
    ///
    /// The handler returns one [`BatchResult`] per item, in item order. Each claim of the worker
    /// names `task_type` from the next claim after this call, as for [`Worker::handle`].
    ///
    /// # Panics
    ///
    /// Panics when `task_type` is empty, when `max_size` is outside 1 to 100 or above the
    /// worker's concurrency, when `linger` is not whole milliseconds up to 60 seconds,
    /// or when the task type already has a versioned handler.
    pub fn handle_batch<P, R, F, Fut>(
        &self,
        task_type: &str,
        options: BatchOptions,
        handler: F,
    ) -> &Self
    where
        P: serde::de::DeserializeOwned + Send + 'static,
        R: serde::Serialize + Send + 'static,
        F: Fn(Vec<BatchItem<P>>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Vec<BatchResult<R>>> + Send + 'static,
    {
        self.register_batch(task_type, None, options, handler)
    }

    /// Applies the version rules of [`Worker::handle_versioned`] to a batch handler.
    ///
    /// # Panics
    ///
    /// Panics for invalid batch options or if [`Worker::handle_versioned`] would panic.
    pub fn handle_batch_versioned<P, R, F, Fut>(
        &self,
        task_type: &str,
        version: &str,
        options: BatchOptions,
        handler: F,
    ) -> &Self
    where
        P: serde::de::DeserializeOwned + Send + 'static,
        R: serde::Serialize + Send + 'static,
        F: Fn(Vec<BatchItem<P>>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Vec<BatchResult<R>>> + Send + 'static,
    {
        self.register_batch(task_type, Some(version), options, handler)
    }

    fn register_batch<P, R, F, Fut>(
        &self,
        task_type: &str,
        version: Option<&str>,
        options: BatchOptions,
        handler: F,
    ) -> &Self
    where
        P: serde::de::DeserializeOwned + Send + 'static,
        R: serde::Serialize + Send + 'static,
        F: Fn(Vec<BatchItem<P>>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Vec<BatchResult<R>>> + Send + 'static,
    {
        assert!(!task_type.is_empty(), "worker task type must not be empty");
        assert!(
            (1..=MAX_BATCH_SIZE).contains(&options.max_size),
            "batch maximum size must be between 1 and {MAX_BATCH_SIZE}"
        );
        assert!(
            options.max_size <= self.0.options.concurrency,
            "batch maximum size must not exceed worker concurrency"
        );
        assert!(
            options.linger <= MAX_BATCH_LINGER && super::whole_millis(options.linger),
            "batch linger must be a whole number of milliseconds between zero and 1m0s"
        );
        let handler = Arc::new(handler);
        let coordinator = Arc::new(Coordinator {
            worker: Arc::downgrade(&self.0),
            task_type: task_type.into(),
            options,
            handler: Arc::new(move |items: Vec<BatchItem<P>>| handler(items).boxed()),
            pending: Mutex::new(Pending { next: 0, queues: HashMap::new() }),
            #[cfg(test)]
            arrived: Box::new(|_| {}),
        });
        let erased: ErasedHandler = Arc::new(move |payload: Value, context: HandlerContext| {
            let coordinator = Arc::clone(&coordinator);
            async move {
                let payload = handler::decode(payload)?;
                coordinator.join(payload, context).await.and_then(handler::encode)
            }
            .boxed()
        });
        self.0.register_handler(task_type, version, erased);
        crate::stdout_log::worker_log!(
            self.0.log,
            debug,
            "workhorse.handler.registered",
            "Batch task handler registered",
            workhorse.task.type = task_type,
            workhorse.handler.batch.max_size = options.max_size,
            workhorse.handler.batch.linger_ms = options.linger.as_millis() as u64,
            workhorse.worker.id = %self.0.worker_id
        );
        self
    }
}

impl<P, R> Coordinator<P, R> {
    /// Removes `arrival` from `queue` if it is still pending, returning whether it was present.
    fn remove(&self, queue: &str, arrival: u64) -> bool {
        let mut pending = lock(&self.pending);
        let Some(members) = pending.queues.get_mut(queue) else {
            return false;
        };
        let before = members.len();
        members.retain(|member| member.arrival != arrival);
        let removed = members.len() != before;
        if members.is_empty() {
            pending.queues.remove(queue);
        }
        removed
    }
}

impl<P: Send + 'static, R: Send + 'static> Coordinator<P, R> {
    async fn join(self: Arc<Self>, payload: P, context: HandlerContext) -> Result<R, HandlerError> {
        let queue = context.task().queue.clone();
        let cancellation = context.cancellation().clone();
        let (sender, mut receiver) = oneshot::channel::<()>();
        let (saved_tx, mut saved_rx) = oneshot::channel::<()>();
        let returned: Returned<R> = Arc::new(Mutex::new(None));
        // The arrival that fills the batch takes it under the same lock that added it. A separate
        // take would let a concurrent arrival take this member's batch and leave its own behind.
        let (arrival, first_arrival, batch) = {
            let mut pending = lock(&self.pending);
            let arrival = pending.next;
            pending.next += 1;
            let members = pending.queues.entry(queue.clone()).or_default();
            members.push(Member {
                arrival,
                arrived: Instant::now(),
                item: BatchItem { payload, context: BatchHandlerContext::new(context) },
                result: sender,
                saved: saved_tx,
                returned: Arc::clone(&returned),
            });
            let first_arrival = members[0].arrived;
            let ready = members.len() >= self.options.max_size || self.options.linger.is_zero();
            (
                arrival,
                first_arrival,
                ready.then(|| self.take(&mut pending, &queue, arrival)).flatten(),
            )
        };
        // Dropping this execution drops the guard, so an abandoned member never joins a later batch.
        let _registration = Registration { coordinator: &self, queue: &queue, arrival };
        #[cfg(test)]
        (self.arrived)(arrival);
        // The member that dispatches runs the callback in its own execution, so the callback holds
        // that slot and the shutdown drain counts it, whatever happens to the member's cancellation.
        let mut cancelled_after_select = false;
        if let Some(batch) = batch {
            self.dispatch(batch).await;
        } else {
            let linger = tokio::time::sleep_until(first_arrival + self.options.linger);
            tokio::select! {
                _ = &mut receiver => return delivered(&returned),
                () = linger => {
                    let batch = self.take(&mut lock(&self.pending), &queue, arrival);
                    if let Some(batch) = batch {
                        self.dispatch(batch).await;
                    }
                }
                () = cancellation.cancelled() => {
                    if self.remove(&queue, arrival) {
                        cancellation.mark_returned();
                        return Err(cancelled());
                    }
                    cancelled_after_select = true;
                }
            }
        }
        // Once selected for dispatch, the callback owns this member's outcome until it returns.
        // A cancelled member takes its saved outcome as soon as the callback finishes, even if a
        // failure evidence write blocks during shutdown.
        if !cancelled_after_select {
            tokio::select! {
                biased;
                _ = &mut receiver => return delivered(&returned),
                () = cancellation.cancelled() => {}
            }
        }
        tokio::select! {
            biased;
            _ = &mut receiver => delivered(&returned),
            _ = &mut saved_rx => delivered(&returned),
        }
    }

    /// Removes every member pending on `queue`, ordered by priority and then arrival.
    ///
    /// A queue never holds a full batch between arrivals, so the batch always fits. Only a member
    /// still pending takes it: a member another callback already took would otherwise run a second
    /// callback before it could take the outcome the first one delivered.
    fn take(
        &self,
        pending: &mut Pending<P, R>,
        queue: &str,
        arrival: u64,
    ) -> Option<Vec<Member<P, R>>> {
        let members = pending.queues.get(queue)?;
        if !members.iter().any(|member| member.arrival == arrival) {
            return None;
        }
        let mut batch = pending.queues.remove(queue)?;
        batch.sort_by(|left, right| {
            right
                .item
                .context
                .task()
                .priority
                .cmp(&left.item.context.task().priority)
                .then(left.arrival.cmp(&right.arrival))
        });
        Some(batch)
    }

    async fn dispatch(&self, batch: Vec<Member<P, R>>) {
        let Some(worker) = self.worker.upgrade() else {
            // Each member finds no saved outcome and settles as abandoned.
            drop(batch);
            return;
        };
        let queue = batch[0].item.context.task().queue.clone();
        let full = batch.len() == self.options.max_size;
        let linger =
            batch.iter().map(|member| member.arrived).min().unwrap_or_else(Instant::now).elapsed();
        let attributes = [
            ("workhorse.queue.name", Attribute::Text(&queue)),
            ("workhorse.task.type", Attribute::Text(&self.task_type)),
            ("workhorse.handler.batch.full", Attribute::Bool(full)),
        ];
        let linger_ms = linger.as_secs_f64() * 1000.0;
        worker.metrics.record(Histogram::BatchSize, batch.len() as f64, &attributes);
        worker.metrics.record(Histogram::BatchLinger, linger_ms, &attributes);
        crate::stdout_log::worker_log!(
            worker.log,
            info,
            "workhorse.handler.batch_dispatched",
            "Task batch dispatched",
            workhorse.queue.name = %queue,
            workhorse.task.type = %self.task_type,
            workhorse.worker.id = %worker.worker_id,
            workhorse.handler.batch.size = batch.len(),
            workhorse.handler.batch.linger_ms = linger_ms,
            workhorse.handler.batch.full = full
        );
        let batch_id = Uuid::new_v4();
        let mut items = Vec::with_capacity(batch.len());
        let mut senders = Vec::with_capacity(batch.len());
        let mut saved_senders = Vec::with_capacity(batch.len());
        let mut returns = Vec::with_capacity(batch.len());
        for member in batch {
            let task = member.item_task();
            returns.push((member.item.context.cancellation().clone(), member.returned));
            senders.push((member.result, task));
            saved_senders.push(member.saved);
            items.push(member.item);
        }
        let tasks: Vec<_> = senders.iter().map(|(_, task)| *task).collect();
        let evidence = Evidence { queue: &queue, task_type: &self.task_type, full, batch_id };
        evidence.record(&worker, "dispatch", &tasks).await;
        let expected = items.len();
        // The callback runs inside the caught future, so a panic before it returns its future is
        // caught like a panic while that future is polled.
        let outcomes = AssertUnwindSafe(async { (self.handler)(items).await })
            .catch_unwind()
            .await
            .map_err(|panic| HandlerError::from_panic(&self.task_type, true, panic))
            .and_then(|outcomes| {
                if outcomes.len() == expected {
                    return Ok(outcomes);
                }
                Err(HandlerError::new(format!(
                    "batch handler for {} returned {} outcomes for {expected} tasks",
                    self.task_type,
                    outcomes.len()
                )))
            });
        // Each member records the reason at the return of the callback and saves its outcome under
        // its own lock, before the failure evidence write. A stop during that write then cannot turn
        // a failure into a release, or replace its error with the cancellation (ADR 0117).
        match outcomes {
            Ok(outcomes) => {
                for ((token, returned), outcome) in returns.iter().zip(outcomes) {
                    let mut saved = lock(returned);
                    token.mark_returned();
                    *saved = Some(match outcome {
                        BatchResult::Succeeded(value) => Ok(value),
                        BatchResult::Failed(error) => Err(error),
                    });
                }
                drop(saved_senders);
                drop(senders);
            }
            Err(error) => {
                for (token, returned) in &returns {
                    let mut saved = lock(returned);
                    token.mark_returned();
                    *saved = Some(Err(error.clone()));
                }
                drop(saved_senders);
                evidence.record(&worker, "failure", &tasks).await;
                drop(senders);
            }
        }
    }
}

/// The batch that one dispatch records for operators.
struct Evidence<'a> {
    queue: &'a str,
    task_type: &'a str,
    full: bool,
    batch_id: Uuid,
}

impl Evidence<'_> {
    /// Records batch membership for operators; a failed write never affects settlement. It logs
    /// `workhorse.handler.batch_evidence_failed`, and the worker still calls the batch callback.
    async fn record(&self, worker: &Inner, phase: &'static str, tasks: &[(Uuid, i32, i64)]) {
        let statement = match phase {
            "dispatch" => sql::RECORD_BATCH_DISPATCH_V1,
            _ => sql::RECORD_BATCH_FAILURE_V1,
        };
        let (mut ids, mut attempts, mut fences) = (Vec::new(), Vec::new(), Vec::new());
        for &(id, attempt, fence) in tasks {
            ids.push(id);
            attempts.push(attempt);
            fences.push(fence);
        }
        let params: [&(dyn tokio_postgres::types::ToSql + Sync); 5] =
            [&self.batch_id, &ids, &attempts, &fences, &worker.worker_id];
        if let Err(error) = fenced_rows(&worker.statements(), statement, &params).await {
            crate::stdout_log::worker_log!(
                worker.log,
                warn,
                "workhorse.handler.batch_evidence_failed",
                "Batch execution evidence could not be persisted",
                workhorse.queue.name = self.queue,
                workhorse.task.type = self.task_type,
                workhorse.handler.batch.full = self.full,
                workhorse.handler.batch.size = tasks.len(),
                workhorse.handler.batch.evidence_phase = phase,
                workhorse.worker.id = %worker.worker_id,
                error.type = %error.type_name()
            );
        }
    }
}

impl<P, R> Member<P, R> {
    fn item_task(&self) -> (Uuid, i32, i64) {
        let task = self.item.context.task();
        (task.id, task.attempt, task.fence_token)
    }
}

fn cancelled() -> HandlerError {
    HandlerError::named("Cancelled", "batch member was cancelled before its batch finished")
}

fn abandoned() -> HandlerError {
    HandlerError::named("BatchAbandoned", "batch dispatch ended without an outcome for this task")
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use chrono::Utc;
    use serde_json::json;
    use tokio::sync::{mpsc, Semaphore};
    use tokio::task::JoinHandle;

    use super::*;
    use crate::worker::handler::CancellationToken;
    use crate::CancelReason;
    use crate::{ClaimedTask, WorkerOptions};

    const LINGER: Duration = Duration::from_secs(1);

    /// A pool whose every connection fails at once, so a membership record never waits.
    fn pool() -> deadpool_postgres::Pool {
        let mut config = deadpool_postgres::Config::new();
        config.host = Some("/nonexistent-workhorse-socket".into());
        config.dbname = Some("unused".into());
        // The smallest pool a worker accepts: one heartbeat connection and two more.
        config.pool = Some(deadpool_postgres::PoolConfig::new(3));
        config.create_pool(Some(deadpool_postgres::Runtime::Tokio1), tokio_postgres::NoTls).unwrap()
    }

    fn coordinator<F, Fut>(handler: F) -> Arc<Coordinator<i64, i64>>
    where
        F: Fn(Vec<BatchItem<i64>>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Vec<BatchResult<i64>>> + Send + 'static,
    {
        observed(handler, |_| {})
    }

    /// A coordinator that runs `arrived` with each arrival's number once that arrival has released
    /// the lock it was added under.
    fn observed<F, Fut>(
        handler: F,
        arrived: impl Fn(u64) + Send + Sync + 'static,
    ) -> Arc<Coordinator<i64, i64>>
    where
        F: Fn(Vec<BatchItem<i64>>) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Vec<BatchResult<i64>>> + Send + 'static,
    {
        let options = WorkerOptions { concurrency: 3, ..Default::default() };
        let worker = Worker::new(pool(), options).unwrap();
        let coordinator = Arc::new(Coordinator {
            worker: Arc::downgrade(&worker.0),
            task_type: "batch".into(),
            options: BatchOptions { max_size: 2, linger: LINGER },
            handler: Arc::new(move |items| handler(items).boxed()),
            pending: Mutex::new(Pending { next: 0, queues: HashMap::new() }),
            arrived: Box::new(arrived),
        });
        // The coordinator holds its worker weakly, so the test keeps the worker alive.
        std::mem::forget(worker);
        coordinator
    }

    fn join(coordinator: &Arc<Coordinator<i64, i64>>, payload: i64) -> JoinHandle<i64> {
        let joined = joined(coordinator, payload, CancellationToken::default());
        tokio::spawn(async move { joined.await.unwrap() })
    }

    fn joined(
        coordinator: &Arc<Coordinator<i64, i64>>,
        payload: i64,
        token: CancellationToken,
    ) -> impl Future<Output = Result<i64, HandlerError>> {
        let task = ClaimedTask {
            id: Uuid::new_v4(),
            task_type: "batch".into(),
            queue: "queue".into(),
            priority: 0,
            payload: payload.into(),
            contract_version: None,
            result_max_bytes: None,
            redact_error_details: false,
            trace_context: None,
            attempt: 1,
            max_attempts: 1,
            retry_policy: Value::Null,
            deadline_at: None,
            execution_timeout: None,
            attempt_timeout_at: None,
            fence_token: 1,
            lease_expires_at: Utc::now(),
            claim_sent_at: Instant::now(),
            fast_tier: false,
        };
        let context = HandlerContext::new(
            Arc::new(task),
            token,
            pool(),
            Duration::from_secs(5),
            "worker".into(),
            crate::stdout_log::WorkerLog::off(),
        );
        Arc::clone(coordinator).join(payload, context)
    }

    // ADR 0117: the callback returned before the shutdown cancellation of a waiting member. The
    // member then settles with its own outcome, also when the cancellation reaches it first, and the
    // reason at its return holds no cancellation. The first wait of a member is not biased, so the
    // run repeats the order.
    #[tokio::test(start_paused = true)]
    async fn a_waiting_member_keeps_its_outcome_when_the_cancellation_follows_the_callback() {
        for _ in 0..20 {
            let gate = Arc::new(Semaphore::new(0));
            let held = Arc::clone(&gate);
            let coordinator = coordinator(move |items: Vec<BatchItem<i64>>| {
                let results = times_ten(&items);
                let gate = Arc::clone(&held);
                async move {
                    let _permit = gate.acquire().await.unwrap();
                    results
                }
            });
            let token = CancellationToken::default();
            let waiting = tokio::spawn(joined(&coordinator, 1, token.clone()));
            tokio::task::yield_now().await;
            // The member that fills the batch runs the callback and delivers each outcome. Its task
            // then cancels the waiting member at once, before that member runs again.
            let fill = joined(&coordinator, 2, CancellationToken::default());
            let stop = token.clone();
            let filling = tokio::spawn(async move {
                let outcome = fill.await;
                stop.cancel(CancelReason::Shutdown);
                outcome
            });
            tokio::task::yield_now().await;
            gate.add_permits(1);
            assert_eq!(filling.await.unwrap().map_err(|error| error.to_string()), Ok(20));
            let outcome = waiting.await.unwrap();
            assert_eq!(outcome.map_err(|error| error.to_string()), Ok(10));
            assert_eq!(token.reason_at_return(), None);
        }
    }

    fn pending(coordinator: &Coordinator<i64, i64>) -> usize {
        lock(&coordinator.pending).queues.get("queue").map_or(0, Vec::len)
    }

    fn times_ten(items: &[BatchItem<i64>]) -> Vec<BatchResult<i64>> {
        items.iter().map(|item| BatchResult::Succeeded(item.payload * 10)).collect()
    }

    // The second member is held after it releases the lock it was added under, until the third has
    // arrived. A take apart from the insertion would let the third take the first two and leave its
    // own member pending with no linger to wake it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_member_that_fills_a_batch_dispatches_its_own() {
        let (called, mut calls) = mpsc::unbounded_channel();
        let (arrivals, mut arrived) = mpsc::unbounded_channel();
        let (third_arrived, third) = std::sync::mpsc::channel();
        let third = Mutex::new(third);
        let handler = move |items: Vec<BatchItem<i64>>| {
            let _ = called.send(items.iter().map(|item| item.payload).collect::<Vec<_>>());
            let results = times_ten(&items);
            async move { results }
        };
        let coordinator = observed(handler, move |arrival| {
            let _ = arrivals.send(arrival);
            match arrival {
                // The second member waits for the third. The bound only keeps a broken run finite.
                1 => drop(lock(&third).recv_timeout(Duration::from_secs(5))),
                2 => drop(third_arrived.send(())),
                _ => {}
            }
        });
        let first = join(&coordinator, 1);
        assert_eq!(arrived.recv().await, Some(0));
        let second = join(&coordinator, 2);
        assert_eq!(arrived.recv().await, Some(1));
        let third = join(&coordinator, 3);
        for (member, expected) in [(first, 10), (second, 20), (third, 30)] {
            let outcome = tokio::time::timeout(LINGER * 5, member).await;
            assert_eq!(outcome.expect("a member never received its outcome").unwrap(), expected);
        }
        assert_eq!(calls.recv().await.unwrap(), vec![1, 2]);
        assert_eq!(calls.recv().await.unwrap(), vec![3]);
    }

    // The first member's linger ends while the full batch it belongs to is still running and a
    // third member waits. Taking that third member would hold the first behind a second callback.
    #[tokio::test(start_paused = true)]
    async fn a_member_taken_by_one_callback_never_waits_on_the_next() {
        let gates = [Arc::new(Semaphore::new(0)), Arc::new(Semaphore::new(0))];
        let held = gates.clone();
        let (called, mut calls) = mpsc::unbounded_channel();
        let coordinator = coordinator(move |items: Vec<BatchItem<i64>>| {
            // The full batch holds the first gate; the third member's batch holds the second.
            let gate = Arc::clone(&held[usize::from(items.len() == 1)]);
            let _ = called.send(items.iter().map(|item| item.payload).collect::<Vec<_>>());
            let results = times_ten(&items);
            async move {
                let _permit = gate.acquire().await.unwrap();
                results
            }
        });
        let first = join(&coordinator, 1);
        tokio::task::yield_now().await;
        let second = join(&coordinator, 2);
        assert_eq!(calls.recv().await.unwrap(), vec![1, 2]);
        tokio::time::advance(LINGER / 2).await;
        let third = join(&coordinator, 3);
        tokio::task::yield_now().await;
        assert_eq!(pending(&coordinator), 1, "the third member is pending");
        // Only the first member's linger has ended; the third member's ends half a linger later.
        tokio::time::advance(LINGER / 2 + Duration::from_millis(1)).await;
        tokio::task::yield_now().await;
        assert_eq!(pending(&coordinator), 1, "the first member's linger took the third member");
        gates[0].add_permits(1);
        for (member, expected) in [(first, 10), (second, 20)] {
            let outcome = tokio::time::timeout(LINGER / 10, member).await;
            assert_eq!(outcome.expect("a member waited on the next callback").unwrap(), expected);
        }
        gates[1].add_permits(1);
        assert_eq!(tokio::time::timeout(LINGER * 5, third).await.unwrap().unwrap(), 30);
        assert_eq!(calls.recv().await.unwrap(), vec![3]);
    }

    // SM-1085: dropping a join while it lingers abandons its member (ADR 0074). The retained
    // coordinator would otherwise hand the abandoned payload to the next callback on this worker.
    #[tokio::test(start_paused = true)]
    async fn a_dropped_join_leaves_no_member_for_the_next_callback() {
        let (called, mut calls) = mpsc::unbounded_channel();
        let coordinator = coordinator(move |items: Vec<BatchItem<i64>>| {
            let _ = called.send(items.iter().map(|item| item.payload).collect::<Vec<_>>());
            let results = times_ten(&items);
            async move { results }
        });
        let dropped = join(&coordinator, 1);
        tokio::task::yield_now().await;
        assert_eq!(pending(&coordinator), 1, "the first member is pending");
        dropped.abort();
        assert!(dropped.await.unwrap_err().is_cancelled());
        assert_eq!(pending(&coordinator), 0, "the dropped join left its member pending");

        let surviving = join(&coordinator, 2);
        tokio::task::yield_now().await;
        assert_eq!(pending(&coordinator), 1, "only the surviving member is pending");
        assert_eq!(tokio::time::timeout(LINGER * 5, surviving).await.unwrap().unwrap(), 20);
        assert_eq!(calls.recv().await.unwrap(), vec![2]);
    }

    fn context() -> HandlerContext {
        let task = ClaimedTask {
            id: Uuid::new_v4(),
            task_type: "batched".into(),
            queue: "batch-queue".into(),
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
        HandlerContext::new(
            Arc::new(task),
            CancellationToken::default(),
            pool(),
            Duration::from_secs(5),
            "worker".into(),
            crate::stdout_log::WorkerLog::off(),
        )
    }

    fn options() -> BatchOptions {
        BatchOptions { max_size: 1, linger: Duration::ZERO }
    }

    #[tokio::test]
    async fn dropping_the_last_worker_handle_frees_a_worker_with_a_batch_handler() {
        let worker = Worker::new(pool(), WorkerOptions::default()).unwrap();
        let captured = Arc::new(());
        let held = Arc::clone(&captured);
        worker.handle_batch("batched", options(), move |items: Vec<BatchItem<Value>>| {
            let _held = &held;
            async move { items.into_iter().map(|_| BatchResult::Succeeded(json!(null))).collect() }
        });
        let inner = Arc::downgrade(&worker.0);
        drop(worker);
        assert!(inner.upgrade().is_none(), "the batch handler kept its worker alive");
        assert_eq!(Arc::strong_count(&captured), 1, "the handler's captured state outlived it");
    }

    #[tokio::test]
    async fn a_batch_whose_worker_is_gone_abandons_its_members_without_calling_the_handler() {
        let worker = Worker::new(pool(), WorkerOptions::default()).unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let counted = Arc::clone(&calls);
        worker.handle_batch("batched", options(), move |items: Vec<BatchItem<Value>>| {
            counted.fetch_add(1, Ordering::SeqCst);
            async move { items.into_iter().map(|_| BatchResult::Succeeded(json!(null))).collect() }
        });
        let erased = worker.0.handler("batched").unwrap();
        drop(worker);
        let error = erased(json!({}), context()).await.unwrap_err();
        assert_eq!(error, abandoned());
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn a_selected_member_waits_for_the_callback_when_cancelled_during_dispatch() {
        let gate = Arc::new(Semaphore::new(0));
        let held = Arc::clone(&gate);
        let (started_tx, started_rx) = oneshot::channel();
        let started_tx = Arc::new(Mutex::new(Some(started_tx)));
        let coordinator = coordinator(move |items: Vec<BatchItem<i64>>| {
            let results = times_ten(&items);
            let gate = Arc::clone(&held);
            let started_tx = Arc::clone(&started_tx);
            async move {
                if let Some(tx) = lock(&started_tx).take() {
                    let _ = tx.send(());
                }
                let _permit = gate.acquire().await.unwrap();
                results
            }
        });
        let token = CancellationToken::default();
        let first = tokio::spawn(joined(&coordinator, 1, token.clone()));
        tokio::task::yield_now().await;
        let second = tokio::spawn(joined(&coordinator, 2, CancellationToken::default()));
        started_rx.await.unwrap();

        // Cancel the non-dispatcher member while the callback is still running.
        token.cancel(CancelReason::Shutdown);
        tokio::task::yield_now().await;
        assert!(
            !first.is_finished(),
            "selected batch member must wait for the running callback instead of settling early"
        );

        gate.add_permits(1);
        assert_eq!(second.await.unwrap().map_err(|error| error.to_string()), Ok(20));
        assert_eq!(first.await.unwrap().map_err(|error| error.to_string()), Ok(10));
        assert_eq!(token.reason_at_return(), Some(CancelReason::Shutdown));
    }

    #[tokio::test(start_paused = true)]
    async fn a_pending_member_cancelled_before_dispatch_leaves_the_batch_immediately() {
        let (called, mut calls) = mpsc::unbounded_channel();
        let coordinator = coordinator(move |items: Vec<BatchItem<i64>>| {
            let _ = called.send(items.iter().map(|item| item.payload).collect::<Vec<_>>());
            let results = times_ten(&items);
            async move { results }
        });
        let token = CancellationToken::default();
        let first = tokio::spawn(joined(&coordinator, 1, token.clone()));
        tokio::task::yield_now().await;
        assert_eq!(pending(&coordinator), 1);

        token.cancel(CancelReason::Shutdown);
        let error = first.await.unwrap().unwrap_err();
        assert_eq!(error, cancelled());
        assert_eq!(token.reason_at_return(), Some(CancelReason::Shutdown));
        assert_eq!(pending(&coordinator), 0);

        let second = join(&coordinator, 2);
        assert_eq!(tokio::time::timeout(LINGER * 5, second).await.unwrap().unwrap(), 20);
        assert_eq!(calls.recv().await.unwrap(), vec![2]);
    }

    #[tokio::test(start_paused = true)]
    async fn a_cancelled_member_takes_its_saved_error_while_failure_evidence_blocks() {
        let coordinator =
            coordinator(|items: Vec<BatchItem<i64>>| async move { times_ten(&items) });
        let token = CancellationToken::default();
        let first = tokio::spawn(joined(&coordinator, 1, token.clone()));
        tokio::task::yield_now().await;

        // Simulate dispatch taking the member, saving its batch-wide failure, and dropping `saved`
        // while keeping `result` alive (as when `record_batch_failure_v1` blocks during shutdown).
        let mut batch = {
            let mut pending = lock(&coordinator.pending);
            coordinator.take(&mut pending, "queue", 0).expect("member was pending")
        };
        let member = batch.pop().unwrap();
        let Member { result: held_result, saved, returned, item, .. } = member;
        let expected_error = HandlerError::new("batch callback failed");
        {
            let mut slot = lock(&returned);
            item.context.cancellation().mark_returned();
            *slot = Some(Err(expected_error.clone()));
        }
        drop(saved);
        tokio::task::yield_now().await;
        assert!(
            !first.is_finished(),
            "uncancelled member should wait for failure evidence to finish"
        );

        // Shutdown cancels the non-dispatching member while `held_result` is still blocked.
        token.cancel(CancelReason::Shutdown);
        let outcome = tokio::time::timeout(Duration::from_millis(100), first)
            .await
            .expect("cancelled member hung while failure evidence blocked")
            .unwrap();
        assert_eq!(outcome.unwrap_err(), expected_error);
        assert_eq!(token.reason_at_return(), None);
        drop(held_result);
    }
}
