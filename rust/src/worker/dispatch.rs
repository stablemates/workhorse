//! The dispatch loop, which keeps a worker's slots full without one serial claim per task.
//!
//! ADR 0076 describes the design. A claim reserves the slots it asks for, so claimed tasks never
//! exceed the concurrency. With no claim in flight, any free slot starts one. While one is in
//! flight, another starts only once the unreserved free slots reach the refill batch, so a busy
//! worker claims in batches and its claims overlap. Starting a claim never blocks the loop.
//!
//! A fast-tier task that completes can claim its successors in the same statement. It reserves
//! that fused claim through its [`Ticket`] and hands its own slot over to the tasks it claims.
//! With more than one cohort, the slots split into cohorts, and a fused claim fills only its own
//! cohort (rules 10 to 15).
//!
//! A fused claim asks only the completing task's queue. So when another queue of the worker has
//! had no claim for a fairness interval, one completion claims nothing, and the next plain claim
//! continues the rotation (rule 17).
//!
//! While the pool identity holds no heartbeat connection, the gate is closed: no claim starts, and
//! a completion claims nothing (ADR 0071, rule 6). When the connection comes back, the loop claims
//! at once, unless a release wait still runs (SM-2086).
//!
//! A claim error or a failed execution ends the loop, as in the other six SDKs (SM-1830). The
//! loop then stops as for a shutdown, and the run gives the first error to its caller.
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::FutureExt;
use tokio::sync::{mpsc, watch, Notify};
use tokio::task::{Id, JoinError, JoinSet};
use tokio::time::Instant;

use super::{lock, random_fraction, record, MAX_NOTIFICATION_DELAY_MS};
use crate::Error;

/// What the dispatch loop needs from a worker. The unit tests substitute a fake.
pub(super) trait Dispatch: Send + Sync + 'static {
    type Task: Send + 'static;

    fn concurrency(&self) -> usize;
    fn cohorts(&self) -> usize;
    fn queue_count(&self) -> usize;
    /// The index of `task`'s queue in the configured queues.
    fn queue_index(&self, task: &Self::Task) -> usize;
    /// The time after which a queue that no claim asked makes a completion skip its fused claim:
    /// the poll interval, but at least the default poll interval.
    fn fairness_interval(&self) -> Duration;
    fn paused(&self) -> bool;
    /// Whether no queue is full-tier, so claims can fill one cohort at a time.
    fn fast_tier_only(&self) -> bool;
    /// Whether every queue answered its last claim on the fast tier.
    fn tiers_known(&self) -> bool;
    /// Whether the subscription is live.
    fn listening(&self) -> bool;
    /// The wait after `consecutive_empty` claims found nothing to run, with the subscription live
    /// or not.
    fn poll_delay(&self, consecutive_empty: u32, listening: bool) -> Duration;
    /// The log sink of the worker, for the records of the dispatch loop.
    fn log(&self) -> &crate::stdout_log::WorkerLog;
    /// Receives the empty wait each time the loop changes it: its deadline, and whether a
    /// notification can end it.
    fn observe_empty_wait(&self, _wait: Option<(Instant, bool)>) {}
    /// Receives, when a run starts, a reader of the claims in flight in that run. The reader
    /// returns zero after the run ends.
    fn observe_claims(&self, _claims: ClaimsInFlight) {}
    /// Whether the claim gate is open.
    fn claims_allowed(&self) -> bool {
        true
    }
    /// Changes when the claim gate opens or closes. `None` when it never closes.
    fn readiness(&self) -> Option<watch::Receiver<bool>> {
        None
    }
    /// The delay before a claim that a notification woke from idle. A short random delay spreads
    /// one notification's claims across workers.
    fn notification_delay(&self) -> Duration {
        let spread = (random_fraction() * (MAX_NOTIFICATION_DELAY_MS + 1) as f64) as u64;
        Duration::from_millis(spread)
    }
    /// Claims up to `limit` tasks, at most `fast_limit` of them from fast-tier queues, and tells
    /// `asked` each queue it asks. A failed claim returns what it leased first and its error. The
    /// error ends the run.
    fn claim(
        &self,
        limit: usize,
        fast_limit: usize,
        asked: AskedQueues<Self::Task>,
    ) -> impl Future<Output = (Vec<Self::Task>, Option<Error>)> + Send + 'static;
    /// Starts one claimed task, which holds `ticket` until it ends, and returns whether a
    /// registered handler runs it.
    fn launch(
        &self,
        executions: &mut JoinSet<Result<(), Error>>,
        task: Self::Task,
        ticket: Ticket<Self::Task>,
    ) -> bool;
    /// The identity of a claimed task, which stays the same across its claims.
    fn task_id(task: &Self::Task) -> u128;
}

/// Claims in a row that only release their tasks before the loop starts a release wait. A release
/// gives the task a new place behind the other ready tasks of its priority, so each claim of the
/// run reaches the next task (ADR 0126).
pub(super) const RELEASE_RUN_LIMIT: usize = 10;

/// Reads how many claims are in flight: plain claims and reserved fused claims.
pub(super) type ClaimsInFlight = Box<dyn Fn() -> usize + Send + Sync>;

/// Free slots that let a second claim start while one is in flight: a quarter of the concurrency,
/// rounded up.
pub(super) fn refill_batch(concurrency: usize) -> usize {
    concurrency.div_ceil(4)
}

/// The slots of each cohort: the concurrency split evenly, with the remainder going to the first
/// cohorts.
pub(super) fn cohort_capacities(concurrency: usize, cohorts: usize) -> Vec<usize> {
    let cohorts = cohorts.clamp(1, concurrency.max(1));
    (0..cohorts)
        .map(|index| concurrency / cohorts + usize::from(index < concurrency % cohorts))
        .collect()
}

#[derive(Default)]
struct Cohort {
    capacity: usize,
    /// Tasks holding a ticket in this cohort.
    active: usize,
    /// Active tasks whose slot a fused claim has taken over.
    handed_over: usize,
    reserved: usize,
    /// Plain claims in flight for this cohort.
    claims: usize,
}

impl Cohort {
    fn free(&self) -> isize {
        self.capacity as isize - self.active as isize + self.handed_over as isize
            - self.reserved as isize
    }
}

/// The slot accounting the loop and the fused claims of running tasks share.
struct Slots {
    concurrency: usize,
    refill_batch: usize,
    cohorts: Vec<Cohort>,
    reserved: usize,
    /// Plain claims in flight that fill any cohort.
    whole_claims: usize,
    stopping: bool,
    /// Mirrors the loop's empty wait: no fused claim starts while it lasts.
    waiting: bool,
    wake_version: u64,
    /// Fused claims reserved and not yet handed to the loop.
    fused: usize,
    /// The time when a claim last asked each queue for tasks. Empty with one queue.
    asked_at: Vec<Instant>,
    fairness_interval: Duration,
    /// Set when a completion skipped its fused claim. The next plain claim clears it, so only one
    /// completion at a time skips.
    fairness_skip_pending: bool,
}

impl Slots {
    fn free(&self) -> isize {
        let (active, handed_over) =
            self.cohorts.iter().fold((0, 0), |(active, handed_over), cohort| {
                (active + cohort.active, handed_over + cohort.handed_over)
            });
        self.concurrency as isize - active as isize + handed_over as isize - self.reserved as isize
    }

    /// Plain claims in flight, and fused claims reserved and not yet handed to the loop.
    fn claims_in_flight(&self) -> usize {
        self.whole_claims
            + self.cohorts.iter().map(|cohort| cohort.claims).sum::<usize>()
            + self.fused
    }

    /// Whether a queue other than `queue` has had no claim for the fairness interval.
    fn other_queue_waiting(&self, queue: usize, now: Instant) -> bool {
        self.asked_at.iter().enumerate().any(|(index, asked_at)| {
            index != queue && now.duration_since(*asked_at) >= self.fairness_interval
        })
    }

    /// The cohort with the most free slots, the first on a tie.
    fn roomiest(&self) -> usize {
        let mut best = 0;
        for (index, cohort) in self.cohorts.iter().enumerate() {
            if cohort.free() > self.cohorts[best].free() {
                best = index;
            }
        }
        best
    }

    /// Places a claimed task in `preferred` when it has room, and otherwise in the roomiest
    /// cohort.
    fn assign(&mut self, preferred: Option<usize>) -> usize {
        let cohort = match preferred {
            Some(cohort) if self.cohorts[cohort].free() > 0 => cohort,
            _ => self.roomiest(),
        };
        self.cohorts[cohort].active += 1;
        cohort
    }
}

/// A claim that finished outside the loop, and the tasks it hands to the loop to launch.
struct Handoff<T: Send + 'static> {
    tasks: Option<Vec<(T, Ticket<T>)>>,
    wake_version: u64,
}

struct Shared<T: Send + 'static> {
    slots: Mutex<Slots>,
    handoffs: mpsc::UnboundedSender<Handoff<T>>,
    paused: Box<dyn Fn() -> bool + Send + Sync>,
    claims_allowed: Box<dyn Fn() -> bool + Send + Sync>,
}

/// Records the time when a plain claim asks a queue for tasks (ADR 0076, rule 17).
pub(super) struct AskedQueues<T: Send + 'static>(Arc<Shared<T>>);

impl<T: Send + 'static> AskedQueues<T> {
    /// Records that a claim asks the queue at `queue` now.
    pub(super) fn record(&self, queue: usize) {
        if let Some(asked_at) = lock(&self.0.slots).asked_at.get_mut(queue) {
            *asked_at = Instant::now();
        }
    }
}

/// A running task's hold on its slot. Dropping it frees the slot.
pub(super) struct Ticket<T: Send + 'static> {
    shared: Arc<Shared<T>>,
    cohort: usize,
    /// The index of the task's queue.
    queue: usize,
    handed_over: AtomicBool,
}

impl<T: Send + 'static> Ticket<T> {
    fn new(shared: &Arc<Shared<T>>, cohort: usize, queue: usize) -> Self {
        Self { shared: Arc::clone(shared), cohort, queue, handed_over: AtomicBool::new(false) }
    }

    /// Reserves a fused claim for this task's completion, or returns `None` when the task should
    /// complete without one (ADR 0076, rules 3, 12, 14 and 17).
    ///
    /// The claim may fill the free slots of the task's cohort plus the slot the task hands over.
    /// While a plain claim that can fill that cohort is in flight, it claims the other free slots
    /// only when that would fill at least a refill batch. It always refills the slot the task hands
    /// over, because a limit of zero would make that slot wait for a plain claim (SM-1833). A
    /// paused worker starts no claim, and neither does a worker whose claim gate is closed: its
    /// completion uses a claim limit of zero. When another queue has had no claim for the fairness
    /// interval, one completion also claims nothing.
    pub(super) fn reserve(&self) -> Option<Reservation<'_, T>> {
        if (self.shared.paused)() || !(self.shared.claims_allowed)() {
            return None;
        }
        let mut slots = lock(&self.shared.slots);
        if slots.stopping || slots.waiting || self.handed_over.load(Ordering::SeqCst) {
            return None;
        }
        // The completion gives its slot back, so the next plain claim continues the rotation.
        let now = Instant::now();
        if !slots.fairness_skip_pending && slots.other_queue_waiting(self.queue, now) {
            slots.fairness_skip_pending = true;
            return None;
        }
        let cohort = &slots.cohorts[self.cohort];
        let free = (slots.free().min(cohort.free()) + 1).max(0) as usize;
        let held = (slots.whole_claims > 0 || cohort.claims > 0) && free < slots.refill_batch;
        // Until the plain claim after a skip starts, a fused claim refills only its own slot, so it
        // cannot take the slot that the skipped completion gave back.
        let limit = if held || slots.fairness_skip_pending { free.min(1) } else { free };
        if limit > 0 {
            if let Some(asked_at) = slots.asked_at.get_mut(self.queue) {
                *asked_at = now;
            }
        }
        slots.reserved += limit;
        slots.cohorts[self.cohort].reserved += limit;
        slots.cohorts[self.cohort].handed_over += 1;
        self.handed_over.store(true, Ordering::SeqCst);
        slots.fused += 1;
        Some(Reservation { ticket: self, limit, wake_version: slots.wake_version, settled: false })
    }
}

impl<T: Send + 'static> Ticket<T> {
    /// Starts no other claim in this run. An execution that fails calls it before it drops its
    /// ticket, because the error ends the run (SM-1830) and the freed slot must not get a claim
    /// before the loop reads the error.
    pub(super) fn close_claims(&self) {
        lock(&self.shared.slots).stopping = true;
    }
}

impl<T: Send + 'static> Drop for Ticket<T> {
    fn drop(&mut self) {
        let mut slots = lock(&self.shared.slots);
        let cohort = &mut slots.cohorts[self.cohort];
        cohort.active -= 1;
        if *self.handed_over.get_mut() {
            cohort.handed_over -= 1;
        }
    }
}

/// The slots a fused claim holds until it settles.
pub(super) struct Reservation<'a, T: Send + 'static> {
    ticket: &'a Ticket<T>,
    limit: usize,
    wake_version: u64,
    settled: bool,
}

impl<T: Send + 'static> Reservation<'_, T> {
    /// The most tasks the fused claim may take.
    pub(super) fn limit(&self) -> usize {
        self.limit
    }

    /// The cohort the claimed tasks join.
    pub(super) fn cohort(&self) -> usize {
        self.ticket.cohort
    }

    /// Returns the reserved slots and hands the claimed tasks to the loop. `None` means the claim
    /// failed. Returns whether it claimed a task, so the completed task's slot now belongs to
    /// the claimed tasks.
    pub(super) fn settle(mut self, claimed: Option<Vec<T>>) -> bool {
        self.settled = true;
        self.finish(claimed)
    }

    fn finish(&mut self, claimed: Option<Vec<T>>) -> bool {
        let shared = &self.ticket.shared;
        let cohort = self.ticket.cohort;
        let handed_over = claimed.as_ref().is_some_and(|tasks| !tasks.is_empty());
        let unsent = {
            let mut slots = lock(&shared.slots);
            slots.reserved -= self.limit;
            slots.cohorts[cohort].reserved -= self.limit;
            if !handed_over {
                slots.cohorts[cohort].handed_over -= 1;
                self.ticket.handed_over.store(false, Ordering::SeqCst);
            }
            let tasks = claimed.map(|tasks| {
                tasks
                    .into_iter()
                    .map(|task| {
                        (task, Ticket::new(shared, slots.assign(Some(cohort)), self.ticket.queue))
                    })
                    .collect()
            });
            let handoff = Handoff { tasks, wake_version: self.wake_version };
            // The loop sees this handoff before it sees the count fall, so it drains every
            // claimed task at stop.
            let unsent = shared.handoffs.send(handoff).err();
            slots.fused -= 1;
            unsent
        };
        // A ticket locks the slots when it drops.
        drop(unsent);
        handed_over
    }
}

impl<T: Send + 'static> Drop for Reservation<'_, T> {
    fn drop(&mut self) {
        if !self.settled {
            self.finish(None);
        }
    }
}

/// A finished claim. `tasks` is `None` when the loop stopped or paused during the notification
/// delay, so no claim was sent. `error` is the error of a failed claim.
struct Claimed<T> {
    wake_version: u64,
    tasks: Option<Vec<T>>,
    error: Option<Error>,
}

/// The slots a plain claim reserved: `limit` in total, and `cohort_limit` in `cohort` when it
/// fills one cohort.
struct PlainClaim {
    limit: usize,
    cohort: Option<usize>,
    cohort_limit: usize,
}

struct Dispatcher<D: Dispatch> {
    worker: Arc<D>,
    shared: Arc<Shared<D::Task>>,
    handoffs: mpsc::UnboundedReceiver<Handoff<D::Task>>,
    claims: JoinSet<Claimed<D::Task>>,
    plain: HashMap<Id, PlainClaim>,
    consecutive_empty: u32,
    /// Whether the subscription was live when the loop chose its last wait.
    listened_at_last_wait: bool,
    /// Counts the notifications the loop has observed.
    wake_version: u64,
    notification_delay_pending: bool,
    /// Set by a claim that found nothing to run. No claim starts until its deadline, or until a
    /// notification arrives after that claim started. A version of `None` marks a release wait,
    /// which follows a claim that released every task it claimed. Each release notifies the queue,
    /// so a notification does not end that wait: only its deadline, a stop, or a pause does. A
    /// closed claim gate also does not end it.
    empty_wait: Option<(Instant, Option<u64>)>,
    /// The release run: the claims in a row that released every task they claimed, and the ids of
    /// those tasks. A claim that ran a handler, an empty claim, or a release wait ends it
    /// (ADR 0126).
    release_run_claims: usize,
    release_run_tasks: HashSet<u128>,
    stopping: Arc<AtomicBool>,
}

impl<D: Dispatch> Dispatcher<D> {
    fn new(worker: &Arc<D>) -> Self {
        let concurrency = worker.concurrency();
        let cohorts = cohort_capacities(concurrency, worker.cohorts())
            .into_iter()
            .map(|capacity| Cohort { capacity, ..Cohort::default() })
            .collect();
        let (sender, handoffs) = mpsc::unbounded_channel();
        // Every queue counts as asked when the run starts, so the first completions keep their
        // fused claims.
        let queue_count = worker.queue_count();
        let asked_at = if queue_count > 1 { vec![Instant::now(); queue_count] } else { Vec::new() };
        let slots = Slots {
            concurrency,
            refill_batch: refill_batch(concurrency),
            cohorts,
            reserved: 0,
            whole_claims: 0,
            stopping: false,
            waiting: false,
            wake_version: 0,
            fused: 0,
            asked_at,
            fairness_interval: worker.fairness_interval(),
            fairness_skip_pending: false,
        };
        let shared = Arc::new(Shared {
            slots: Mutex::new(slots),
            handoffs: sender,
            paused: Box::new({
                let worker = Arc::clone(worker);
                move || worker.paused()
            }),
            claims_allowed: Box::new({
                let worker = Arc::clone(worker);
                move || worker.claims_allowed()
            }),
        });
        worker.observe_claims({
            // A weak reference, so the worker does not keep the slots of an ended run.
            let shared = Arc::downgrade(&shared);
            Box::new(move || {
                shared.upgrade().map_or(0, |shared| lock(&shared.slots).claims_in_flight())
            })
        });
        Self {
            worker: Arc::clone(worker),
            shared,
            handoffs,
            claims: JoinSet::new(),
            plain: HashMap::new(),
            consecutive_empty: 0,
            listened_at_last_wait: false,
            wake_version: 0,
            notification_delay_pending: false,
            empty_wait: None,
            release_run_claims: 0,
            release_run_tasks: HashSet::new(),
            stopping: Arc::new(AtomicBool::new(false)),
        }
    }

    fn set_empty_wait(&mut self, empty_wait: Option<(Instant, Option<u64>)>) {
        let changed = self.empty_wait != empty_wait;
        self.empty_wait = empty_wait;
        lock(&self.shared.slots).waiting = empty_wait.is_some();
        if changed {
            self.worker.observe_empty_wait(
                empty_wait.map(|(deadline, version)| (deadline, version.is_some())),
            );
        }
    }

    fn fill(&mut self) {
        // A failed execution closes the claims before it frees its slot (`Ticket::close_claims`),
        // so the loop does not claim for that slot before it reads the error.
        if lock(&self.shared.slots).stopping {
            return;
        }
        let cohort_dispatch = self.shared_cohorts() > 1 && self.worker.fast_tier_only();
        if cohort_dispatch {
            // Only a fast-tier completion refills its cohort, so one plain claim at a time fills
            // the roomiest cohort (rule 15).
            let (free, cohort, cohort_free) = {
                let slots = lock(&self.shared.slots);
                let cohort = slots.roomiest();
                (slots.free(), cohort, slots.cohorts[cohort].free())
            };
            if self.claims.is_empty() && free > 0 {
                let cohort_limit = free.min(cohort_free).max(0) as usize;
                // Until every queue has answered on the fast tier, a full-tier queue may fill
                // any free slot.
                let limit = if self.worker.tiers_known() { cohort_limit } else { free as usize };
                if limit > 0 {
                    self.start_claim(limit, Some(cohort), cohort_limit);
                }
            }
            return;
        }
        loop {
            let (free, refill_batch) = {
                let slots = lock(&self.shared.slots);
                (slots.free(), slots.refill_batch as isize)
            };
            if free <= 0 || (!self.claims.is_empty() && free < refill_batch) {
                return;
            }
            self.start_claim(free as usize, None, free as usize);
        }
    }

    fn shared_cohorts(&self) -> usize {
        lock(&self.shared.slots).cohorts.len()
    }

    fn start_claim(&mut self, limit: usize, cohort: Option<usize>, cohort_limit: usize) {
        {
            let mut slots = lock(&self.shared.slots);
            slots.reserved += limit;
            slots.fairness_skip_pending = false;
            match cohort {
                Some(cohort) => {
                    slots.cohorts[cohort].claims += 1;
                    slots.cohorts[cohort].reserved += cohort_limit;
                }
                None => slots.whole_claims += 1,
            }
        }
        // The notification delay spreads idle workers that one notification woke together. A worker
        // whose last claim found work would claim now anyway, so it claims without the delay.
        let delayed =
            std::mem::take(&mut self.notification_delay_pending) && self.consecutive_empty > 0;
        let wake_version = self.wake_version;
        let worker = Arc::clone(&self.worker);
        let stopping = Arc::clone(&self.stopping);
        let asked = AskedQueues(Arc::clone(&self.shared));
        let handle = self.claims.spawn(async move {
            if delayed {
                tokio::time::sleep(worker.notification_delay()).await;
                if stopping.load(Ordering::SeqCst) || worker.paused() {
                    return Claimed { wake_version, tasks: None, error: None };
                }
            }
            let (tasks, error) = worker.claim(limit, cohort_limit, asked).await;
            Claimed { wake_version, tasks: Some(tasks), error }
        });
        self.plain.insert(handle.id(), PlainClaim { limit, cohort, cohort_limit });
    }

    /// Places each claimed task in a cohort and launches it, and reports whether a handler runs
    /// any of them.
    fn launch(
        &self,
        tasks: Vec<D::Task>,
        cohort: Option<usize>,
        executions: &mut JoinSet<Result<(), Error>>,
    ) -> bool {
        let mut handled = false;
        for task in tasks {
            let assigned = lock(&self.shared.slots).assign(cohort);
            let ticket = Ticket::new(&self.shared, assigned, self.worker.queue_index(&task));
            handled |= self.worker.launch(executions, task, ticket);
        }
        handled
    }

    /// Settles a finished claim. The error of a failed claim goes to `first_error`, unless an
    /// earlier error is there.
    fn settle(
        &mut self,
        result: Result<(Id, Claimed<D::Task>), JoinError>,
        executions: &mut JoinSet<Result<(), Error>>,
        first_error: &mut Option<Error>,
    ) {
        let (id, claimed) = match result {
            Ok((id, claimed)) => (id, Some(claimed)),
            Err(error) => {
                crate::stdout_log::worker_log!(
                    self.worker.log(),
                    warn,
                    _,
                    "task claim panicked",
                    error.type = if error.is_panic() { "panic" } else { "cancelled" }
                );
                if error.is_panic() {
                    // A panicked claim is a claim error, and it ends the run, as Go turns the panic
                    // of a claim into an error (SM-1830).
                    self.stop_claims();
                    first_error
                        .get_or_insert(Error::invalid(format!("task claim panicked: {error}")));
                }
                (error.id(), None)
            }
        };
        if claimed.as_ref().is_some_and(|claimed| claimed.error.is_some()) {
            // The error ends the run (SM-1830). The loop closes the reservations before the slots of
            // the claim come back, so no running task reserves a fused claim with them.
            self.stop_claims();
        }
        let cohort = self.plain.remove(&id).and_then(|claim| {
            let mut slots = lock(&self.shared.slots);
            slots.reserved -= claim.limit;
            match claim.cohort {
                Some(cohort) => {
                    slots.cohorts[cohort].claims -= 1;
                    slots.cohorts[cohort].reserved -= claim.cohort_limit;
                }
                None => slots.whole_claims -= 1,
            }
            claim.cohort
        });
        let Some(Claimed { wake_version, tasks, error }) = claimed else { return };
        let Some(tasks) = tasks else { return };
        if let Some(error) = error {
            // The reservations are closed, so no task that the failed claim returned can reserve a
            // fused claim. Each task still runs, because it holds a lease.
            first_error.get_or_insert(error);
            self.launch(tasks, cohort, executions);
            return;
        }
        let ids: Vec<u128> = tasks.iter().map(D::task_id).collect();
        // A claimed task holds a lease, so it runs even when the loop is stopping.
        let handled = self.launch(tasks, cohort, executions);
        if handled {
            self.consecutive_empty = 0;
            self.set_empty_wait(None);
            self.end_release_run();
            return;
        }
        // An empty claim inside a run can find only the tasks whose release is still in flight. It
        // starts the release wait too, so the notification of that release does not end the wait.
        if ids.is_empty() {
            let releasing = self.release_run_claims > 0;
            self.end_release_run();
            if releasing {
                self.release_wait();
            } else {
                self.back_off(wake_version);
            }
            return;
        }
        // A claim that only handed its tasks back moved each of them behind the other ready tasks
        // of its priority. The next claim reaches the next task, so the run claims again at once.
        // A task that comes back, or a long run, starts the release wait: claiming again then
        // would spin on a task no handler here can run.
        let mut repeated = false;
        for id in ids {
            repeated |= !self.release_run_tasks.insert(id);
        }
        self.release_run_claims += 1;
        if !repeated && self.release_run_claims < RELEASE_RUN_LIMIT {
            return;
        }
        self.end_release_run();
        self.release_wait();
    }

    /// Starts no other claim: a fused claim gets no reservation, and a claim in its notification
    /// delay sends nothing.
    fn stop_claims(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        lock(&self.shared.slots).stopping = true;
    }

    /// Ends an empty wait that a notification can end. A release wait keeps its deadline.
    fn end_ordinary_wait(&mut self) {
        if matches!(self.empty_wait, Some((_, Some(_)))) {
            self.set_empty_wait(None);
        }
    }

    fn end_release_run(&mut self) {
        self.release_run_claims = 0;
        self.release_run_tasks.clear();
    }

    /// Launches the tasks a fused claim handed over.
    fn receive(&mut self, handoff: Handoff<D::Task>, executions: &mut JoinSet<Result<(), Error>>) {
        let Some(tasks) = handoff.tasks else { return };
        let empty = tasks.is_empty();
        let mut handled = false;
        for (task, ticket) in tasks {
            handled |= self.worker.launch(executions, task, ticket);
        }
        if handled {
            self.consecutive_empty = 0;
        } else if empty && self.worker.queue_count() == 1 {
            // Another queue may still have work, so only a single-queue worker backs off here.
            self.back_off(handoff.wake_version);
        }
    }

    /// The wait after an empty claim. When the subscription is lost, the backoff restarts: the
    /// empty claims of the live period do not count.
    fn poll_delay(&mut self) -> Duration {
        let listening = self.worker.listening();
        if !listening && self.listened_at_last_wait {
            self.consecutive_empty = self.consecutive_empty.min(1);
        }
        self.listened_at_last_wait = listening;
        self.worker.poll_delay(self.consecutive_empty, listening)
    }

    fn back_off(&mut self, wake_version: u64) {
        self.consecutive_empty = self.consecutive_empty.saturating_add(1);
        if self.empty_wait.is_none() {
            let deadline = Instant::now() + self.poll_delay();
            self.set_empty_wait(Some((deadline, Some(wake_version))));
        }
    }

    /// Backs off after a claim that released every task it claimed. The release replaces an empty
    /// wait that a notification could end, so its own notification cannot end the wait.
    fn release_wait(&mut self) {
        self.consecutive_empty = self.consecutive_empty.saturating_add(1);
        if !matches!(self.empty_wait, Some((_, None))) {
            let deadline = Instant::now() + self.poll_delay();
            self.set_empty_wait(Some((deadline, None)));
        }
    }
}

/// Claims and launches tasks until `shutdown` resolves or the run fails, and returns the shutdown
/// deadline.
///
/// A claim error or a failed execution ends the loop as `shutdown` does, and `first_error` keeps
/// the first of them (SM-1830). The deadline is `grace` after the loop observes `shutdown` or the
/// first error. Before it returns, every claim
/// still in flight settles by that deadline and its tasks join `executions`, so the caller's drain
/// covers them. A claim still pending at the deadline is dropped, and PostgreSQL recovers any task
/// it claimed once that lease expires.
pub(super) async fn dispatch<D: Dispatch, F: Future<Output = ()>>(
    worker: &Arc<D>,
    executions: &mut JoinSet<Result<(), Error>>,
    mut shutdown: Pin<&mut F>,
    notification: &Notify,
    registry: &Notify,
    first_error: &mut Option<Error>,
    grace: Duration,
) -> Instant {
    let mut dispatcher = Dispatcher::new(worker);
    let mut readiness = worker.readiness();
    loop {
        if first_error.is_some() || shutdown.as_mut().now_or_never().is_some() {
            break;
        }
        // A change of the gate ends an ordinary empty wait where the loop reads it. The gate can
        // close and open again before the loop runs, and another event can wake the loop first,
        // so the wake of the change alone is not enough (SM-2086).
        if readiness.as_mut().is_some_and(|readiness| readiness.has_changed().unwrap_or(false)) {
            if let Some(readiness) = readiness.as_mut() {
                readiness.borrow_and_update();
            }
            dispatcher.end_ordinary_wait();
        }
        // The pause comes before the gate, as in TypeScript and Go, so a pause during a closed gate
        // also ends a release wait.
        let wake_at = if worker.paused() {
            // A pause ends the empty wait, so a resume claims at once. A release wait ignores the
            // wake of the resume, so it must end here.
            if dispatcher.empty_wait.is_some() {
                dispatcher.set_empty_wait(None);
            }
            Some(Instant::now() + dispatcher.poll_delay())
        } else if !worker.claims_allowed() {
            // A closed gate ends an ordinary empty wait, so the loop claims as soon as the gate
            // opens. A release wait keeps its deadline: a claim at once would lease again a task
            // that no handler here can run, as in the other six SDKs (SM-2086).
            dispatcher.end_ordinary_wait();
            None
        } else if let Some((deadline, version)) = dispatcher.empty_wait {
            let woken = version.is_some_and(|version| dispatcher.wake_version != version);
            if Instant::now() >= deadline || woken {
                dispatcher.set_empty_wait(None);
                continue;
            }
            Some(deadline)
        } else {
            dispatcher.fill();
            None
        };
        let timer = async move {
            match wake_at {
                Some(at) => tokio::time::sleep_until(at).await,
                None => std::future::pending().await,
            }
        };
        let gate = async {
            let changed = match readiness.as_mut() {
                Some(readiness) => readiness.changed().await.is_ok(),
                None => false,
            };
            if !changed {
                std::future::pending::<()>().await;
            }
        };
        tokio::select! {
            () = shutdown.as_mut() => break,
            Some(result) = executions.join_next() => {
                record(worker.log(), result, first_error);
                if first_error.is_some() {
                    // A failed execution ends the run (SM-1830), so no running task reserves a
                    // fused claim after it.
                    dispatcher.stop_claims();
                }
            }
            Some(result) = dispatcher.claims.join_next_with_id() => {
                dispatcher.settle(result, executions, first_error);
            }
            Some(handoff) = dispatcher.handoffs.recv() => dispatcher.receive(handoff, executions),
            () = timer => {}
            // `changed` marks the change seen, so this arm ends the wait itself. When another arm
            // wins, the loop reads the change at its start.
            () = gate => dispatcher.end_ordinary_wait(),
            () = notification.notified() => {
                dispatcher.wake_version += 1;
                lock(&dispatcher.shared.slots).wake_version = dispatcher.wake_version;
                dispatcher.notification_delay_pending = true;
            }
            () = registry.notified() => {}
        }
    }
    let deadline = Instant::now() + grace;
    dispatcher.stop_claims();
    // Plain claims and fused claims reserved before the stop settle together, so one that stalls
    // past the deadline does not strand the tasks the other returned within it.
    let mut handoffs_open = true;
    loop {
        let fused_settled = lock(&dispatcher.shared.slots).fused == 0;
        if dispatcher.claims.is_empty() && (fused_settled || !handoffs_open) {
            break;
        }
        tokio::select! {
            Some(result) = dispatcher.claims.join_next_with_id() => {
                dispatcher.settle(result, executions, first_error);
            }
            handoff = dispatcher.handoffs.recv(), if handoffs_open => match handoff {
                Some(handoff) => dispatcher.receive(handoff, executions),
                None => handoffs_open = false,
            },
            () = tokio::time::sleep_until(deadline) => break,
        }
    }
    // The deadline can win the select while a claim that returned in time waits to be joined.
    while let Some(result) = dispatcher.claims.try_join_next_with_id() {
        dispatcher.settle(result, executions, first_error);
    }
    while let Ok(handoff) = dispatcher.handoffs.try_recv() {
        dispatcher.receive(handoff, executions);
    }
    deadline
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;

    use tokio::sync::{mpsc, oneshot};

    use super::*;

    const WAIT: Duration = Duration::from_secs(5);
    /// Longer than any wait a test makes for a claim it expects at once.
    const NOTIFICATION_DELAY: Duration = Duration::from_millis(300);

    /// A claimed task. `gate` holds its handler until the test finishes it. A `fuse` task then
    /// completes on the fast tier and asks for a fused claim.
    struct FakeTask {
        /// The identity of the task. Tasks that a test makes with `ready` share one.
        id: u128,
        handled: bool,
        fuse: bool,
        gate: Option<oneshot::Receiver<()>>,
        /// The index of the task's queue.
        queue: usize,
        /// The execution ends with an error, as a failed settlement write does.
        settlement_fails: bool,
        /// The task asks for a fused claim when it launches, as a handler that finishes at once on
        /// another thread does. The fake keeps the limit that it reserved.
        reserves_at_launch: bool,
    }

    impl FakeTask {
        fn ready() -> Self {
            Self {
                id: 0,
                handled: true,
                fuse: false,
                gate: None,
                queue: 0,
                settlement_fails: false,
                reserves_at_launch: false,
            }
        }

        fn unhandled(id: u128) -> Self {
            Self { id, handled: false, ..Self::ready() }
        }
    }

    /// A fused claim the fake reports: the limit it reserved, or `None` when it was refused, and
    /// its cohort. The test answers with the claimed tasks, or `None` for a failed claim.
    struct FusedRequest {
        limit: Option<usize>,
        cohort: usize,
        queue: usize,
        answer: oneshot::Sender<Option<Vec<FakeTask>>>,
    }

    struct Fake {
        concurrency: usize,
        cohorts: usize,
        queue_count: usize,
        fast_tier_only: AtomicBool,
        tiers_known: AtomicBool,
        poll: Duration,
        /// Whether the subscription is live. It is live unless a test ends it.
        listening: AtomicBool,
        /// The empty-claim counts that the loop chose its waits with.
        polls: Mutex<Vec<u32>>,
        paused: AtomicBool,
        claims: mpsc::UnboundedSender<ClaimRequest>,
        fused: mpsc::UnboundedSender<FusedRequest>,
        started: Arc<AtomicUsize>,
        released: AtomicUsize,
        /// The claim gate, open unless a test closes it.
        gate: watch::Sender<bool>,
        /// Makes the next claim that the test answers fail after it returns its tasks.
        claim_fails: Arc<AtomicBool>,
        /// The fused claim limits that tasks reserved when they launched, `None` when refused.
        launch_reservations: Mutex<Vec<Option<usize>>>,
        /// Makes the next claim panic before it sends its request.
        claim_panics: AtomicBool,
        /// The registry wake of the loop. A failing execution wakes the loop with it.
        registry: Arc<Notify>,
        /// Each plain claim asks one queue, in rotation.
        next_queue: AtomicUsize,
        /// The queue the last plain claim asked.
        last_asked: AtomicUsize,
        log: crate::stdout_log::WorkerLog,
    }

    impl Dispatch for Fake {
        type Task = FakeTask;

        fn concurrency(&self) -> usize {
            self.concurrency
        }

        fn cohorts(&self) -> usize {
            self.cohorts
        }

        fn queue_count(&self) -> usize {
            self.queue_count
        }

        fn queue_index(&self, task: &FakeTask) -> usize {
            task.queue
        }

        fn fairness_interval(&self) -> Duration {
            self.poll
        }

        fn paused(&self) -> bool {
            self.paused.load(Ordering::SeqCst)
        }

        fn fast_tier_only(&self) -> bool {
            self.fast_tier_only.load(Ordering::SeqCst)
        }

        fn tiers_known(&self) -> bool {
            self.tiers_known.load(Ordering::SeqCst)
        }

        fn listening(&self) -> bool {
            self.listening.load(Ordering::SeqCst)
        }

        fn poll_delay(&self, consecutive_empty: u32, _: bool) -> Duration {
            lock(&self.polls).push(consecutive_empty);
            self.poll
        }

        fn log(&self) -> &crate::stdout_log::WorkerLog {
            &self.log
        }

        fn claims_allowed(&self) -> bool {
            *self.gate.borrow()
        }

        fn readiness(&self) -> Option<watch::Receiver<bool>> {
            Some(self.gate.subscribe())
        }

        fn notification_delay(&self) -> Duration {
            NOTIFICATION_DELAY
        }

        fn claim(
            &self,
            limit: usize,
            fast_limit: usize,
            asked: AskedQueues<FakeTask>,
        ) -> impl Future<Output = (Vec<FakeTask>, Option<Error>)> + Send + 'static {
            let queue = self.next_queue.fetch_add(1, Ordering::SeqCst) % self.queue_count;
            asked.record(queue);
            self.last_asked.store(queue, Ordering::SeqCst);
            let (answer, answered) = oneshot::channel();
            let _ = self.claims.send((limit, fast_limit, answer));
            let claim_fails = Arc::clone(&self.claim_fails);
            let claim_panics = self.claim_panics.swap(false, Ordering::SeqCst);
            async move {
                assert!(!claim_panics, "the claim panicked");
                let tasks = answered.await.unwrap_or_default();
                let error = claim_fails
                    .swap(false, Ordering::SeqCst)
                    .then(|| Error::invalid("the claim failed"));
                (tasks, error)
            }
        }

        fn launch(
            &self,
            executions: &mut JoinSet<Result<(), Error>>,
            task: FakeTask,
            ticket: Ticket<FakeTask>,
        ) -> bool {
            if !task.handled {
                self.released.fetch_add(1, Ordering::SeqCst);
                executions.spawn(async move {
                    drop(ticket);
                    Ok(())
                });
                return false;
            }
            self.started.fetch_add(1, Ordering::SeqCst);
            if task.reserves_at_launch {
                let limit = ticket.reserve().as_ref().map(Reservation::limit);
                lock(&self.launch_reservations).push(limit);
            }
            let fused = self.fused.clone();
            let registry = Arc::clone(&self.registry);
            executions.spawn(async move {
                if let Some(gate) = task.gate {
                    let _ = gate.await;
                }
                if task.settlement_fails {
                    // As `spawn_execution` does, the failed execution closes the claims before it
                    // frees its slot. Then another event wakes the loop before the error arrives.
                    ticket.close_claims();
                    drop(ticket);
                    registry.notify_one();
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    return Err(Error::invalid("the settlement write failed"));
                }
                if task.fuse {
                    let reservation = ticket.reserve();
                    let (answer, answered) = oneshot::channel();
                    let _ = fused.send(FusedRequest {
                        limit: reservation.as_ref().map(Reservation::limit),
                        cohort: ticket.cohort,
                        queue: ticket.queue,
                        answer,
                    });
                    if let Some(reservation) = reservation {
                        reservation.settle(answered.await.unwrap_or_default());
                    }
                }
                drop(ticket);
                Ok(())
            });
            true
        }

        fn task_id(task: &FakeTask) -> u128 {
            task.id
        }
    }

    type ClaimRequest = (usize, usize, oneshot::Sender<Vec<FakeTask>>);

    impl Fake {
        fn start(
            setup: &Setup,
        ) -> (Arc<Self>, mpsc::UnboundedReceiver<ClaimRequest>, mpsc::UnboundedReceiver<FusedRequest>)
        {
            let (sender, claims) = mpsc::unbounded_channel();
            let (fused_sender, fused) = mpsc::unbounded_channel();
            let worker = Arc::new(Self {
                concurrency: setup.concurrency,
                cohorts: setup.cohorts,
                queue_count: setup.queue_count,
                fast_tier_only: AtomicBool::new(setup.fast_tier_only),
                tiers_known: AtomicBool::new(setup.tiers_known),
                poll: setup.poll,
                listening: AtomicBool::new(true),
                polls: Mutex::default(),
                paused: AtomicBool::new(setup.paused),
                claims: sender,
                fused: fused_sender,
                started: Arc::new(AtomicUsize::new(0)),
                released: AtomicUsize::new(0),
                gate: watch::Sender::new(true),
                claim_fails: Arc::new(AtomicBool::new(false)),
                launch_reservations: Mutex::default(),
                claim_panics: AtomicBool::new(false),
                registry: Arc::new(Notify::new()),
                next_queue: AtomicUsize::new(0),
                last_asked: AtomicUsize::new(0),
                log: crate::stdout_log::WorkerLog::off(),
            });
            (worker, claims, fused)
        }
    }

    struct Harness {
        worker: Arc<Fake>,
        claims: mpsc::UnboundedReceiver<ClaimRequest>,
        fused: mpsc::UnboundedReceiver<FusedRequest>,
        notification: Arc<Notify>,
        stop: Option<oneshot::Sender<()>>,
        /// Returns the first error of the run.
        running: tokio::task::JoinHandle<Option<Error>>,
    }

    struct Setup {
        concurrency: usize,
        cohorts: usize,
        queue_count: usize,
        fast_tier_only: bool,
        tiers_known: bool,
        poll: Duration,
        paused: bool,
        grace: Duration,
    }

    impl Default for Setup {
        fn default() -> Self {
            Self {
                concurrency: 1,
                cohorts: 1,
                queue_count: 1,
                fast_tier_only: true,
                tiers_known: true,
                poll: Duration::from_secs(60),
                paused: false,
                grace: Duration::from_secs(60),
            }
        }
    }

    impl Harness {
        fn start_plain(concurrency: usize, poll: Duration, paused: bool) -> Self {
            Self::start(Setup { concurrency, poll, paused, ..Setup::default() })
        }

        fn start(setup: Setup) -> Self {
            let (worker, claims, fused) = Fake::start(&setup);
            let notification = Arc::new(Notify::new());
            let (stop, stopped) = oneshot::channel::<()>();
            let running = {
                let (worker, notification) = (Arc::clone(&worker), Arc::clone(&notification));
                tokio::spawn(async move {
                    let mut executions = JoinSet::new();
                    let mut first_error = None;
                    let registry = Arc::clone(&worker.registry);
                    let shutdown = std::pin::pin!(async move {
                        let _ = stopped.await;
                    });
                    dispatch(
                        &worker,
                        &mut executions,
                        shutdown,
                        &notification,
                        &registry,
                        &mut first_error,
                        setup.grace,
                    )
                    .await;
                    while executions.join_next().await.is_some() {}
                    first_error
                })
            };
            Self { worker, claims, fused, notification, stop: Some(stop), running }
        }

        async fn next_claim(&mut self) -> ClaimRequest {
            tokio::time::timeout(WAIT, self.claims.recv())
                .await
                .expect("the loop never claimed")
                .expect("the loop dropped its claim channel")
        }

        /// Answers two claims with the same task that no handler serves. The second claim gets back
        /// the task that the first one released, so the loop starts a release wait.
        async fn release_twice(&mut self) {
            for _ in 0..2 {
                let (_, _, answer) = self.next_claim().await;
                let _ = answer.send(vec![FakeTask::unhandled(1)]);
            }
        }

        async fn next_fused(&mut self) -> FusedRequest {
            tokio::time::timeout(WAIT, self.fused.recv())
                .await
                .expect("no task completed")
                .expect("the fake dropped its fused channel")
        }

        /// Waits until the loop ends without a stop, and returns the first error of the run.
        async fn ended(mut self) -> Option<Error> {
            tokio::time::timeout(WAIT, &mut self.running)
                .await
                .expect("the loop did not end")
                .expect("the loop panicked")
        }

        /// Stops the loop. Claims the test has not answered return nothing.
        async fn stop(mut self) -> Arc<Fake> {
            let _ = self.stop.take().expect("stopped once").send(());
            self.claims.close();
            while self.claims.try_recv().is_ok() {}
            self.fused.close();
            while self.fused.try_recv().is_ok() {}
            tokio::time::timeout(WAIT, &mut self.running)
                .await
                .expect("the loop never stopped")
                .expect("the loop panicked");
            self.worker
        }
    }

    fn gated(count: usize) -> (Vec<FakeTask>, Vec<oneshot::Sender<()>>) {
        gated_with(count, false)
    }

    fn gated_with(count: usize, fuse: bool) -> (Vec<FakeTask>, Vec<oneshot::Sender<()>>) {
        (0..count)
            .map(|_| {
                let (finish, gate) = oneshot::channel();
                (FakeTask { handled: true, fuse, gate: Some(gate), ..FakeTask::ready() }, finish)
            })
            .unzip()
    }

    async fn settled() {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    #[test]
    fn refill_batch_is_a_quarter_rounded_up() {
        assert_eq!(
            [1, 4, 5, 8, 16, 100].map(refill_batch),
            [1, 1, 2, 2, 4, 25],
            "refill batches for concurrency 1, 4, 5, 8, 16 and 100"
        );
    }

    #[tokio::test]
    async fn a_busy_worker_refills_with_overlapping_batched_claims() {
        let mut harness = Harness::start_plain(8, Duration::from_secs(60), false);
        let (limit, _, answer) = harness.next_claim().await;
        assert_eq!(limit, 8);
        let (tasks, mut finishers) = gated(8);
        let _ = answer.send(tasks);

        let _ = finishers.remove(0).send(());
        let (second, _, held_second) = harness.next_claim().await;
        assert_eq!(second, 1);
        let _ = finishers.remove(0).send(());
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(harness.claims.try_recv().is_err(), "one free slot started a second claim");
        let _ = finishers.remove(0).send(());
        let (third, _, held_third) = harness.next_claim().await;
        assert_eq!(third, 2, "the refill batch at concurrency 8 is 2");

        let _ = held_second.send(Vec::new());
        let _ = held_third.send(Vec::new());
        drop(finishers);
        harness.stop().await;
    }

    #[tokio::test]
    async fn stopping_still_runs_the_tasks_of_a_claim_in_flight() {
        let mut harness = Harness::start_plain(4, Duration::from_secs(60), false);
        let (limit, _, answer) = harness.next_claim().await;
        assert_eq!(limit, 4);
        let _ = harness.stop.take().expect("not stopped").send(());
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(!harness.running.is_finished(), "the loop returned with a claim in flight");
        let tasks = (0..2).map(|_| FakeTask::ready()).collect();
        let _ = answer.send(tasks);
        tokio::time::timeout(WAIT, &mut harness.running)
            .await
            .expect("the loop never stopped")
            .expect("the loop panicked");
        assert_eq!(harness.worker.started.load(Ordering::SeqCst), 2);
        assert!(harness.claims.try_recv().is_err(), "the loop claimed after the stop");
    }

    #[tokio::test]
    async fn stopping_gives_up_on_a_claim_that_outlives_the_grace_period() {
        let grace = Duration::from_millis(200);
        let mut harness = Harness::start(Setup { concurrency: 4, grace, ..Setup::default() });
        let (_, _, held) = harness.next_claim().await;
        let stopped = Instant::now();
        let _ = harness.stop.take().expect("not stopped").send(());
        tokio::time::timeout(WAIT, &mut harness.running)
            .await
            .expect("the loop waited past its grace period for a claim")
            .expect("the loop panicked");
        assert!(stopped.elapsed() >= grace, "the loop returned before its grace period ended");
        let _ = held.send(vec![FakeTask::ready()]);
        assert_eq!(harness.worker.started.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_stalled_plain_claim_does_not_strand_a_fused_claim_that_returns_within_grace() {
        let grace = Duration::from_millis(300);
        let mut harness =
            Harness::start(Setup { concurrency: 4, queue_count: 2, grace, ..Setup::default() });
        let (limit, _, answer) = harness.next_claim().await;
        assert_eq!(limit, 4);
        let (tasks, mut fused) = gated_with(2, true);
        let _ = answer.send(tasks);
        let (_, _, held) = harness.next_claim().await;
        let _ = fused.remove(0).send(());
        let request = harness.next_fused().await;
        assert!(request.limit.is_some(), "the completed task reserved a fused claim");

        let _ = harness.stop.take().expect("not stopped").send(());
        settled().await;
        let _ = request.answer.send(Some(vec![FakeTask::ready()]));
        drop(fused);
        tokio::time::timeout(WAIT, &mut harness.running)
            .await
            .expect("the loop waited past its grace period for a claim")
            .expect("the loop panicked");
        assert_eq!(
            harness.worker.started.load(Ordering::SeqCst),
            3,
            "the fused claim returned within grace, so its task ran"
        );
        drop(held);
    }

    /// Polls `future` once, so the test decides what is ready when the loop next looks.
    async fn poll_once<T>(future: Pin<&mut impl Future<Output = T>>) -> std::task::Poll<T> {
        let mut future = Some(future);
        std::future::poll_fn(|context| {
            std::task::Poll::Ready(future.take().expect("polled once").poll(context))
        })
        .await
    }

    #[tokio::test]
    async fn a_claim_that_returned_within_grace_runs_when_the_deadline_is_also_ready() {
        let grace = Duration::from_millis(20);
        // The select picks among ready branches at random, so each round gives the deadline a
        // fresh chance to win. A loop that drops the returned claim fails nearly every run.
        for round in 0..32 {
            let setup = Setup { concurrency: 4, grace, ..Setup::default() };
            let (worker, mut claims, _fused) = Fake::start(&setup);
            let (notification, registry) = (Notify::new(), Notify::new());
            let (mut executions, mut first_error) = (JoinSet::new(), None);
            let (stop, stopped) = oneshot::channel::<()>();
            let shutdown = std::pin::pin!(async move {
                let _ = stopped.await;
            });
            let mut running = std::pin::pin!(dispatch(
                &worker,
                &mut executions,
                shutdown,
                &notification,
                &registry,
                &mut first_error,
                grace,
            ));
            assert!(poll_once(running.as_mut()).await.is_pending());
            let (_, _, answer) = tokio::time::timeout(WAIT, claims.recv())
                .await
                .expect("the loop never claimed")
                .expect("the loop dropped its claim channel");

            let _ = stop.send(());
            assert!(poll_once(running.as_mut()).await.is_pending(), "the claim is still out");
            let _ = answer.send(vec![FakeTask::ready()]);
            // The loop is not polled while the claim returns and the deadline passes.
            tokio::time::sleep(grace * 3).await;
            assert!(poll_once(running.as_mut()).await.is_ready(), "the deadline has passed");
            assert_eq!(
                worker.started.load(Ordering::SeqCst),
                1,
                "round {round}: the claim returned within grace, so its task ran"
            );
        }
    }

    #[tokio::test]
    async fn a_paused_worker_starts_no_claim() {
        let mut harness = Harness::start_plain(4, Duration::from_millis(10), true);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(harness.claims.try_recv().is_err(), "a paused worker claimed");
        harness.worker.paused.store(false, Ordering::SeqCst);
        let (limit, _, answer) = harness.next_claim().await;
        assert_eq!(limit, 4);
        let _ = answer.send(Vec::new());
        harness.stop().await;
    }

    // SM-1572: no claim starts while the gate is closed. When it opens, the loop claims at once,
    // and does not wait for the rest of an empty wait. Paused time advances only when every task
    // waits, so the absence of a claim does not depend on the speed of the host.
    #[tokio::test(start_paused = true)]
    async fn a_closed_gate_starts_no_claim_and_an_opened_gate_claims_at_once() {
        let mut harness = Harness::start_plain(4, Duration::from_secs(60), false);
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(Vec::new());
        harness.worker.gate.send_replace(false);
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(harness.claims.try_recv().is_err(), "a worker claimed with its gate closed");
        let opened = Instant::now();
        harness.worker.gate.send_replace(true);
        let (limit, _, answer) = harness.next_claim().await;
        assert_eq!(limit, 4);
        assert_eq!(opened.elapsed(), Duration::ZERO, "the claim waited for a timer");
        let _ = answer.send(Vec::new());
        harness.stop().await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_closed_gate_gives_a_completion_a_claim_limit_of_zero() {
        let mut harness = Harness::start(Setup { concurrency: 2, ..Setup::default() });
        let (_, _, answer) = harness.next_claim().await;
        let (tasks, mut fused) = gated_with(2, true);
        let _ = answer.send(tasks);
        settled().await;
        harness.worker.gate.send_replace(false);
        let _ = fused.remove(0).send(());
        let request = harness.next_fused().await;
        assert_eq!(request.limit, None, "a completion claimed with the gate closed");
        harness.worker.gate.send_replace(true);
        let _ = fused.remove(0).send(());
        let request = harness.next_fused().await;
        // The opened gate also started a plain claim for the first slot, which holds that slot.
        assert_eq!(request.limit, Some(1), "an open gate lets the completion claim again");
        let _ = request.answer.send(Some(Vec::new()));
        harness.stop().await;
    }

    #[tokio::test]
    async fn an_empty_claim_waits_for_the_poll_interval() {
        let poll = Duration::from_millis(200);
        let mut harness = Harness::start_plain(2, poll, false);
        let (_, _, answer) = harness.next_claim().await;
        let answered = Instant::now();
        let _ = answer.send(Vec::new());
        let (_, _, answer) = harness.next_claim().await;
        let waited = answered.elapsed();
        assert!(waited >= poll, "the next claim came {waited:?} after an empty one");
        let _ = answer.send(Vec::new());
        harness.stop().await;
    }

    // SM-1648: when the subscription is lost, the empty claims of the live period do not count. So
    // the backoff starts again at the polling-only base, and not at its ceiling.
    #[tokio::test]
    async fn a_lost_subscription_restarts_the_backoff() {
        let mut harness = Harness::start_plain(1, Duration::from_secs(60), false);
        // With a live subscription, each empty claim adds to the count. A notification ends each
        // wait.
        for _ in 0..5 {
            let (_, _, answer) = harness.next_claim().await;
            let _ = answer.send(Vec::new());
            settled().await;
            harness.notification.notify_one();
        }
        // The subscription is lost before the next empty claim chooses its wait.
        harness.worker.listening.store(false, Ordering::SeqCst);
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(Vec::new());
        settled().await;
        harness.notification.notify_one();
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(Vec::new());
        settled().await;
        let worker = harness.stop().await;
        // The first wait without a subscription restarts at one empty claim, and the next one
        // continues from there.
        assert_eq!(*lock(&worker.polls), [1, 2, 3, 4, 5, 1, 2]);
    }

    #[tokio::test]
    async fn a_notification_ends_the_empty_wait() {
        let mut harness = Harness::start_plain(2, Duration::from_secs(60), false);
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(Vec::new());
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(harness.claims.try_recv().is_err(), "an empty claim did not wait");
        harness.notification.notify_one();
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(Vec::new());
        harness.stop().await;
    }

    // SM-933: a dependency release notifies the queue on every completion. A busy worker that paid
    // the notification delay on each of those claims spent most of its time asleep.
    #[tokio::test]
    async fn a_notified_claim_waits_only_after_a_claim_that_found_nothing() {
        let mut harness = Harness::start_plain(2, Duration::from_secs(60), false);
        let (_, _, answer) = harness.next_claim().await;
        let (tasks, mut finishers) = gated(2);
        let _ = answer.send(tasks);
        settled().await;

        // The last claim found work, so the claim a notification precedes starts at once.
        harness.notification.notify_one();
        settled().await;
        let freed = Instant::now();
        let _ = finishers.remove(0).send(());
        let (limit, _, answer) = harness.next_claim().await;
        assert_eq!(limit, 1);
        assert!(freed.elapsed() < NOTIFICATION_DELAY, "a busy worker waited out the delay");

        // After an empty claim the worker is idle, so a notification ends its wait with the delay.
        let _ = answer.send(Vec::new());
        settled().await;
        let notified = Instant::now();
        harness.notification.notify_one();
        let (_, _, answer) = harness.next_claim().await;
        assert!(notified.elapsed() >= NOTIFICATION_DELAY, "an idle worker skipped the delay");
        let _ = answer.send(Vec::new());
        drop(finishers);
        harness.stop().await;
    }

    // SM-1905: each release puts its task behind the other ready tasks, so the next claim reaches
    // the next task. The loop claims again at once until the release run reaches its limit.
    #[tokio::test]
    async fn a_claim_of_only_unhandled_tasks_claims_again_up_to_the_release_run_limit() {
        let poll = Duration::from_millis(300);
        let mut harness = Harness::start_plain(1, poll, false);
        for id in 0..RELEASE_RUN_LIMIT as u128 {
            let (_, _, answer) = harness.next_claim().await;
            let _ = answer.send(vec![FakeTask::unhandled(id)]);
        }
        tokio::time::sleep(poll / 2).await;
        assert!(harness.claims.try_recv().is_err(), "the run claimed past its limit");
        let worker = harness.stop().await;
        assert_eq!(worker.released.load(Ordering::SeqCst), RELEASE_RUN_LIMIT);
        assert_eq!(worker.started.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn a_claim_that_returns_a_task_of_the_release_run_counts_as_empty() {
        let poll = Duration::from_millis(300);
        let mut harness = Harness::start_plain(1, poll, false);
        harness.release_twice().await;
        tokio::time::sleep(poll / 2).await;
        assert!(harness.claims.try_recv().is_err(), "a returned task claimed again at once");
        let worker = harness.stop().await;
        assert_eq!(worker.released.load(Ordering::SeqCst), 2);
        assert_eq!(worker.started.load(Ordering::SeqCst), 0);
    }

    // With more than one slot, the claim after a release can run before the release commits and
    // find no task. If its wait were an empty wait, the notification of that release would end it.
    #[tokio::test]
    async fn an_empty_claim_inside_a_release_run_starts_the_release_wait() {
        let mut harness = Harness::start_plain(1, Duration::from_secs(60), false);
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(vec![FakeTask::unhandled(1)]);
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(Vec::new());
        settled().await;
        harness.notification.notify_one();
        tokio::time::sleep(NOTIFICATION_DELAY * 2).await;
        assert!(harness.claims.try_recv().is_err(), "a notification ended the release wait");
        harness.stop().await;
    }

    #[tokio::test]
    async fn a_claim_that_runs_a_handler_ends_the_release_run() {
        let mut harness = Harness::start_plain(1, Duration::from_secs(60), false);
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(vec![FakeTask::unhandled(1)]);
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(vec![FakeTask::ready()]);
        // The handler ended the run, so the same task starts a new run.
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(vec![FakeTask::unhandled(1)]);
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(Vec::new());
        harness.stop().await;
    }

    // SM-1247: each release notifies the queue. If that notification ended the wait, the worker
    // claimed and released the same task again after the notification delay only.
    #[tokio::test]
    async fn a_notification_does_not_end_a_release_wait() {
        let mut harness = Harness::start_plain(1, Duration::from_secs(60), false);
        harness.release_twice().await;
        settled().await;
        harness.notification.notify_one();
        tokio::time::sleep(NOTIFICATION_DELAY * 2).await;
        assert!(harness.claims.try_recv().is_err(), "a notification ended the release wait");
        harness.stop().await;
    }

    #[tokio::test]
    async fn a_pause_ends_a_release_wait() {
        let mut harness = Harness::start_plain(1, Duration::from_secs(60), false);
        harness.release_twice().await;
        settled().await;
        harness.worker.paused.store(true, Ordering::SeqCst);
        harness.notification.notify_one();
        settled().await;
        // A resume wakes the loop, and the worker claims without the rest of the release wait.
        harness.worker.paused.store(false, Ordering::SeqCst);
        harness.notification.notify_one();
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(Vec::new());
        harness.stop().await;
    }

    // SM-2086: the claim gate closes and opens during a release wait. A claim at once would lease
    // again the task that no handler here can run, so the wait keeps its deadline, as in the other
    // six SDKs.
    #[tokio::test(start_paused = true)]
    async fn a_closed_gate_does_not_end_a_release_wait() {
        let poll = Duration::from_secs(60);
        let mut harness = Harness::start_plain(1, poll, false);
        harness.release_twice().await;
        settled().await;
        harness.worker.gate.send_replace(false);
        settled().await;
        harness.worker.gate.send_replace(true);
        tokio::time::sleep(poll / 2).await;
        assert!(harness.claims.try_recv().is_err(), "an opened gate ended the release wait");
        tokio::time::sleep(poll / 2).await;
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(Vec::new());
        harness.stop().await;
    }

    // SM-1830: a claim error ends the run, as in the other six SDKs. The task that the failed claim
    // returned still runs, and the loop starts no other claim for the free slot.
    #[tokio::test]
    async fn a_claim_error_ends_the_run_after_the_tasks_of_the_claim() {
        let mut harness = Harness::start_plain(2, Duration::from_secs(60), false);
        let (_, _, answer) = harness.next_claim().await;
        harness.worker.claim_fails.store(true, Ordering::SeqCst);
        let (tasks, mut finishers) = gated(1);
        let _ = answer.send(tasks);
        settled().await;
        assert!(harness.claims.try_recv().is_err(), "the loop claimed again after a claim error");
        assert_eq!(harness.worker.started.load(Ordering::SeqCst), 1);
        let _ = finishers.remove(0).send(());
        let error = harness.ended().await.map(|error| error.to_string());
        assert!(
            error.as_deref().is_some_and(|error| error.contains("the claim failed")),
            "{error:?}"
        );
    }

    // SM-1830: a claim fails after it leased a task. The task runs, but it cannot reserve a fused
    // claim: the error closed the reservations before the task launched. The fake reserves at
    // launch, as a handler that finishes at once on another thread can.
    #[tokio::test]
    async fn a_task_of_a_failed_claim_reserves_no_fused_claim() {
        let mut harness = Harness::start_plain(4, Duration::from_secs(60), false);
        let (_, _, answer) = harness.next_claim().await;
        harness.worker.claim_fails.store(true, Ordering::SeqCst);
        let _ = answer.send(vec![FakeTask { reserves_at_launch: true, ..FakeTask::ready() }]);
        let worker = Arc::clone(&harness.worker);
        assert!(harness.ended().await.is_some(), "the claim error did not end the run");
        assert_eq!(*lock(&worker.launch_reservations), [None], "a task reserved a fused claim");
    }

    // SM-1830: a claim that panics is a claim error. It ends the run, as Go turns the panic of a
    // claim into an error. Before, the Rust loop logged the panic and claimed again.
    #[tokio::test]
    async fn a_panicked_claim_ends_the_run() {
        let harness = Harness::start(Setup { concurrency: 1, paused: true, ..Setup::default() });
        harness.worker.claim_panics.store(true, Ordering::SeqCst);
        harness.worker.paused.store(false, Ordering::SeqCst);
        harness.notification.notify_one();
        let error = harness.ended().await.map(|error| error.to_string());
        assert!(error.as_deref().is_some_and(|error| error.contains("panicked")), "{error:?}");
    }

    // SM-2086: the gate closes and opens again, and a registry wake reaches the loop at the same
    // time. Whichever event the loop takes first, the change ends the ordinary empty wait. The
    // test repeats the race, because the loop picks among ready events at random.
    #[tokio::test(start_paused = true)]
    async fn a_gate_change_ends_an_ordinary_empty_wait_when_another_event_wins() {
        let poll = Duration::from_secs(60);
        let mut harness = Harness::start_plain(1, poll, false);
        for _ in 0..16 {
            let (_, _, answer) = harness.next_claim().await;
            let _ = answer.send(Vec::new());
            settled().await;
            let flipped = Instant::now();
            harness.worker.gate.send_replace(false);
            harness.worker.gate.send_replace(true);
            harness.worker.registry.notify_one();
            let (_, _, answer) = harness.next_claim().await;
            assert!(flipped.elapsed() < poll / 2, "the empty wait outlived the reconnect");
            let _ = answer.send(vec![FakeTask::ready()]);
        }
        harness.stop().await;
    }

    // SM-2086: a pause and a resume while the gate is closed end a release wait, as in TypeScript
    // and Go. When the gate opens, the worker claims at once.
    #[tokio::test(start_paused = true)]
    async fn a_pause_while_the_gate_is_closed_ends_a_release_wait() {
        let poll = Duration::from_secs(60);
        let mut harness = Harness::start_plain(1, poll, false);
        harness.release_twice().await;
        settled().await;
        harness.worker.gate.send_replace(false);
        settled().await;
        harness.worker.paused.store(true, Ordering::SeqCst);
        harness.notification.notify_one();
        settled().await;
        harness.worker.paused.store(false, Ordering::SeqCst);
        harness.notification.notify_one();
        settled().await;
        let opened = Instant::now();
        harness.worker.gate.send_replace(true);
        let (_, _, answer) = harness.next_claim().await;
        assert!(opened.elapsed() < poll / 2, "the release wait outlived the pause");
        let _ = answer.send(Vec::new());
        harness.stop().await;
    }

    // SM-2086: the gate closes and opens again before the loop reads it. The change still ends an
    // ordinary empty wait, so the worker claims at once, as Go does on its reconnect wake.
    #[tokio::test(start_paused = true)]
    async fn a_gate_that_closes_and_opens_at_once_ends_an_ordinary_empty_wait() {
        let poll = Duration::from_secs(60);
        let mut harness = Harness::start_plain(1, poll, false);
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(Vec::new());
        settled().await;
        let flipped = Instant::now();
        harness.worker.gate.send_replace(false);
        harness.worker.gate.send_replace(true);
        let (_, _, answer) = harness.next_claim().await;
        assert!(flipped.elapsed() < poll / 2, "the empty wait outlived the reconnect");
        let _ = answer.send(Vec::new());
        harness.stop().await;
    }

    // SM-1830: a failed execution frees its slot, and another event wakes the loop before the
    // error arrives. The loop does not claim for that slot, because the execution closed the
    // claims first.
    #[tokio::test]
    async fn a_failed_execution_gets_no_claim_for_its_slot() {
        let mut harness = Harness::start_plain(1, Duration::from_secs(60), false);
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(vec![FakeTask { settlement_fails: true, ..FakeTask::ready() }]);
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(harness.claims.try_recv().is_err(), "the loop claimed the freed slot");
        assert!(harness.ended().await.is_some(), "the failed execution did not end the run");
    }

    // SM-1830: a failed settlement write ends the run, as in the other six SDKs. Before, the Rust
    // loop claimed again and gave the error only at the stop.
    #[tokio::test]
    async fn a_failed_settlement_write_ends_the_run() {
        let mut harness = Harness::start_plain(1, Duration::from_secs(60), false);
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(vec![FakeTask { settlement_fails: true, ..FakeTask::ready() }]);
        settled().await;
        assert!(harness.claims.try_recv().is_err(), "the loop claimed again after the failure");
        let error = harness.ended().await.map(|error| error.to_string());
        assert!(
            error.as_deref().is_some_and(|error| error.contains("the settlement write failed")),
            "{error:?}"
        );
    }

    #[tokio::test]
    async fn a_claim_that_ran_a_handler_claims_again_at_once() {
        let mut harness = Harness::start_plain(2, Duration::from_secs(60), false);
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(vec![FakeTask::ready()]);
        let (_, _, answer) = harness.next_claim().await;
        let _ = answer.send(Vec::new());
        let worker = harness.stop().await;
        assert_eq!(worker.started.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn cohorts_split_the_concurrency_with_the_remainder_first() {
        assert_eq!(cohort_capacities(8, 1), [8]);
        assert_eq!(cohort_capacities(16, 2), [8, 8]);
        assert_eq!(cohort_capacities(10, 3), [4, 3, 3]);
        assert_eq!(cohort_capacities(100, 8), [13, 13, 13, 13, 12, 12, 12, 12]);
        assert_eq!(cohort_capacities(3, 3), [1, 1, 1]);
    }

    #[tokio::test]
    async fn plain_claims_fill_one_cohort_at_a_time() {
        let mut harness = Harness::start(Setup { concurrency: 16, cohorts: 2, ..Setup::default() });
        let (limit, fast_limit, answer) = harness.next_claim().await;
        assert_eq!((limit, fast_limit), (8, 8), "the first claim fills cohort 0");
        let (tasks, first) = gated(8);
        let _ = answer.send(tasks);
        let (limit, fast_limit, answer) = harness.next_claim().await;
        assert_eq!((limit, fast_limit), (8, 8), "the second claim fills cohort 1");
        let (tasks, second) = gated(8);
        let _ = answer.send(tasks);
        drop((first, second));
        harness.stop().await;
    }

    #[tokio::test]
    async fn a_full_tier_queue_disables_cohort_claims() {
        let mut harness = Harness::start(Setup {
            concurrency: 16,
            cohorts: 2,
            fast_tier_only: false,
            ..Setup::default()
        });
        let (limit, fast_limit, answer) = harness.next_claim().await;
        assert_eq!((limit, fast_limit), (16, 16), "a full-tier queue fills the whole worker");
        let _ = answer.send(Vec::new());
        harness.stop().await;

        let mut harness = Harness::start(Setup {
            concurrency: 16,
            cohorts: 2,
            tiers_known: false,
            ..Setup::default()
        });
        let (limit, fast_limit, answer) = harness.next_claim().await;
        assert_eq!(
            (limit, fast_limit),
            (16, 8),
            "an unprobed queue may fill any slot, and a fast-tier one only the cohort"
        );
        let _ = answer.send(Vec::new());
        harness.stop().await;
    }

    #[tokio::test]
    async fn a_fused_claim_fills_only_the_free_slots_of_its_cohort() {
        let mut harness = Harness::start(Setup {
            concurrency: 16,
            cohorts: 2,
            queue_count: 2,
            ..Setup::default()
        });
        let (_, _, answer) = harness.next_claim().await;
        let (tasks, mut fused) = gated_with(8, true);
        let _ = answer.send(tasks);
        let (_, _, answer) = harness.next_claim().await;
        let (tasks, mut plain) = gated(8);
        let _ = answer.send(tasks);

        // Cohort 1 frees a slot, which a plain claim reserves, and then frees one more.
        let _ = plain.remove(0).send(());
        let (limit, _, held) = harness.next_claim().await;
        assert_eq!(limit, 1);
        let _ = plain.remove(0).send(());
        settled().await;

        let _ = fused.remove(0).send(());
        let request = harness.next_fused().await;
        assert_eq!(request.cohort, 0);
        assert_eq!(
            request.limit,
            Some(1),
            "cohort 0 has no free slot, so only the completed task's slot refills"
        );
        let _ = request.answer.send(Some(vec![FakeTask::ready()]));
        settled().await;
        assert_eq!(harness.worker.started.load(Ordering::SeqCst), 17);

        let _ = held.send(Vec::new());
        drop((fused, plain));
        harness.stop().await;
    }

    // SM-1833: a completion below the refill batch claimed nothing while a plain claim was in
    // flight. Its slot then waited for the next plain claim, and the completions during that claim
    // did the same, so the worker stayed in plain claims.
    #[tokio::test]
    async fn a_fused_claim_below_the_refill_batch_refills_only_its_own_slot_beside_a_plain_claim() {
        let mut harness =
            Harness::start(Setup { concurrency: 8, queue_count: 2, ..Setup::default() });
        let (limit, _, answer) = harness.next_claim().await;
        assert_eq!(limit, 8);
        let (tasks, mut fused) = gated_with(8, true);
        let _ = answer.send(tasks);

        let _ = fused.remove(0).send(());
        let request = harness.next_fused().await;
        assert_eq!(request.limit, Some(1), "a full worker with no claim in flight fuses");
        let _ = request.answer.send(Some(Vec::new()));

        // The claim found nothing, so the freed slot starts a plain claim.
        let (limit, _, held) = harness.next_claim().await;
        assert_eq!(limit, 1);
        let _ = fused.remove(0).send(());
        let request = harness.next_fused().await;
        assert_eq!(request.limit, Some(1), "below the refill batch of 2, it refills its own slot");
        let _ = request.answer.send(Some(Vec::new()));

        let _ = held.send(Vec::new());
        drop(fused);
        harness.stop().await;
    }

    #[tokio::test]
    async fn a_paused_worker_starts_no_fused_claim() {
        let mut harness = Harness::start(Setup { concurrency: 2, ..Setup::default() });
        let (_, _, answer) = harness.next_claim().await;
        let (tasks, mut fused) = gated_with(2, true);
        let _ = answer.send(tasks);
        settled().await;
        harness.worker.paused.store(true, Ordering::SeqCst);
        let _ = fused.remove(0).send(());
        let request = harness.next_fused().await;
        assert_eq!(request.limit, None);
        drop(fused);
        harness.stop().await;
    }

    #[tokio::test]
    async fn stopping_runs_the_tasks_of_a_fused_claim_in_flight() {
        let mut harness = Harness::start(Setup { concurrency: 2, ..Setup::default() });
        let (_, _, answer) = harness.next_claim().await;
        let (tasks, mut fused) = gated_with(2, true);
        let _ = answer.send(tasks);
        let _ = fused.remove(0).send(());
        let request = harness.next_fused().await;
        assert_eq!(request.limit, Some(1));

        let _ = harness.stop.take().expect("not stopped").send(());
        settled().await;
        assert!(!harness.running.is_finished(), "the loop returned with a fused claim in flight");
        let _ = request.answer.send(Some(vec![FakeTask::ready()]));
        let _ = fused.remove(0).send(());
        let request = harness.next_fused().await;
        assert_eq!(request.limit, None, "a stopping worker starts no fused claim");
        tokio::time::timeout(WAIT, &mut harness.running)
            .await
            .expect("the loop never stopped")
            .expect("the loop panicked");
        assert_eq!(harness.worker.started.load(Ordering::SeqCst), 3);
        assert!(harness.claims.try_recv().is_err(), "the loop claimed after the stop");
    }
    // SM-1676: a fused claim asks only the completing task's queue. While that queue had a
    // backlog, each completion refilled the slot, and no plain claim asked the other queue.
    #[tokio::test(start_paused = true)]
    async fn gives_another_queue_a_claim_while_a_fast_queue_keeps_a_backlog() {
        let backlog = 100;
        // The tasks that wait in queue a (index 0) and queue b (index 1).
        let mut waiting = [backlog, 1];
        let mut take = |queue: usize, limit: usize| {
            let count = limit.min(waiting[queue]);
            waiting[queue] -= count;
            let (mut tasks, finishers) = gated_with(count, true);
            for task in &mut tasks {
                task.queue = queue;
            }
            (tasks, finishers)
        };
        let mut harness = Harness::start(Setup {
            queue_count: 2,
            poll: Duration::from_millis(20),
            ..Setup::default()
        });
        // The queue of each task, in start order, and the fused limit of each completion of a.
        let (mut ran, mut fused) = (Vec::new(), Vec::new());
        let mut source: Option<FusedRequest> = None;
        while !ran.contains(&1) && ran.len() <= backlog {
            let (queue, mut finishers) = match source.take() {
                Some(FusedRequest { limit: Some(limit), queue, answer, .. }) => {
                    let (tasks, finishers) = take(queue, limit);
                    let _ = answer.send(Some(tasks));
                    (queue, finishers)
                }
                _ => {
                    let (limit, _, answer) = harness.next_claim().await;
                    let queue = harness.worker.last_asked.load(Ordering::SeqCst);
                    let (tasks, finishers) = take(queue, limit);
                    let _ = answer.send(tasks);
                    (queue, finishers)
                }
            };
            let Some(finisher) = finishers.pop() else { continue };
            ran.push(queue);
            tokio::time::sleep(Duration::from_millis(2)).await;
            let _ = finisher.send(());
            let request = harness.next_fused().await;
            if request.queue == 0 {
                fused.push(request.limit);
            }
            source = Some(request);
        }
        drop(source);
        harness.stop().await;

        // Once queue b has waited a poll interval, one completion of a claims nothing. Its slot
        // goes to a plain claim, which asks b next. The completions before it refill their slot.
        let cold = ran.iter().position(|&queue| queue == 1).expect("the task of b never ran");
        assert!(cold < backlog / 2, "the task of b ran after {cold} tasks of a");
        let skip = fused.iter().position(Option::is_none).expect("no completion skipped");
        assert!(skip > 0, "the first completion skipped its fused claim");
        assert!(fused[..skip].iter().all(|limit| *limit == Some(1)), "{fused:?}");
        assert_eq!(skip, cold - 1, "the completion just before the task of b skipped");
    }

    // SM-1676: while a plain claim was in flight, a second completion took the slot that a
    // fairness skip gave back. Every slot was full again, so no plain claim asked queue b.
    #[tokio::test(start_paused = true)]
    async fn keeps_the_slot_of_a_fairness_skip_free_for_a_plain_claim() {
        let mut harness = Harness::start(Setup {
            concurrency: 4,
            cohorts: 2,
            queue_count: 2,
            poll: Duration::from_millis(40),
            ..Setup::default()
        });
        // Cohort 0 runs the first two tasks, and cohort 1 runs the next two.
        let (limit, _, answer) = harness.next_claim().await;
        assert_eq!(limit, 2);
        let (tasks, mut zero) = gated_with(2, true);
        let _ = answer.send(tasks);
        let (limit, _, answer) = harness.next_claim().await;
        assert_eq!(limit, 2);
        let (tasks, mut one) = gated_with(2, true);
        let _ = answer.send(tasks);

        // A cohort 1 completion skips its fused claim, and the test holds the plain claim that
        // takes its slot.
        tokio::time::sleep(Duration::from_millis(60)).await;
        let _ = one.remove(0).send(());
        let request = harness.next_fused().await;
        assert_eq!((request.cohort, request.limit), (1, None));
        let (limit, _, held) = harness.next_claim().await;
        assert_eq!(limit, 1);

        // Queue b waits a fairness interval again while that claim is in flight.
        tokio::time::sleep(Duration::from_millis(60)).await;
        let _ = zero.remove(0).send(());
        let skipped = harness.next_fused().await;
        settled().await;
        let _ = zero.remove(0).send(());
        let capped = harness.next_fused().await;
        assert_eq!((skipped.cohort, skipped.limit), (0, None), "the first completion skips");
        assert_eq!(
            (capped.cohort, capped.limit),
            (0, Some(1)),
            "the next completion refills only its own slot"
        );

        let _ = capped.answer.send(Some(Vec::new()));
        let _ = held.send(Vec::new());
        drop((zero, one));
        harness.stop().await;
    }
}
