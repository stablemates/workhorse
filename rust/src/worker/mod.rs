//! The worker runtime: claim, execute under a fenced lease, settle, and drain on shutdown.
//!
//! PostgreSQL owns every state transition. The worker supervises handler futures, renews their
//! leases in one batched round, and runs the maintenance and registry loops ADR 0072 describes.
mod batch;
mod completion;
mod database_now;
mod dispatch;
mod execute;
mod handler;
mod heartbeat;
mod notifications;
mod process;
mod shared;

/// The scratch databases of the integration tests, for the unit tests that need PostgreSQL.
///
/// The integration tests build `WorkerOptions` from its default and then set fields, because the
/// type is `#[non_exhaustive]` outside this crate. Inside the crate clippy prefers a struct literal.
#[cfg(test)]
#[allow(clippy::field_reassign_with_default)]
#[path = "../../tests/support/mod.rs"]
pub(crate) mod scratch;

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use chrono::{DateTime, Utc};
use futures_util::FutureExt;
use serde_json::Value;
use tokio::sync::{watch, Notify, OwnedSemaphorePermit, Semaphore};
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::{timeout_at, Instant};
use tokio_postgres::types::ToSql;
use tokio_util::sync::CancellationToken as StopToken;
use uuid::Uuid;

pub use handler::{
    BatchItem, BatchOptions, BatchResult, CancellationToken, ClaimedTask, HandlerError,
};
pub use notifications::ListenTls;
pub use process::run_worker_process;

use crate::contracts::ContractSchema;
use crate::queue::Rows as _;
use crate::queue::{exactly_one, BoundedPool};
use crate::sql_catalogue_generated as sql;
use crate::stdout_log::WorkerLog;
use crate::telemetry::{contain, Attribute, Counter, Histogram, Metrics};
use crate::HandlerContext;
use crate::{Error, Operation};
use database_now::DatabaseNow;
use handler::ErasedHandler;

const DEFAULT_LEASE: Duration = Duration::from_secs(30);
const MIN_LEASE: Duration = Duration::from_millis(100);
const MAX_LEASE: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_SHUTDOWN_GRACE: Duration = Duration::from_secs(24 * 60 * 60);
const GRACE_RANGE: &str =
    "worker shutdown grace period must be a whole number of milliseconds between 1 and 86400000";
const POLL_RANGE: &str = "worker poll interval must be between 1 and 2147483647 whole milliseconds";
const LISTENING_POLL: Duration = Duration::from_secs(5);
const POLLING_POLL: Duration = Duration::from_millis(250);
const MAX_EMPTY_POLL: Duration = Duration::from_secs(5);
const LISTENER_STARTUP_GRACE: Duration = Duration::from_secs(5);
const MAX_NOTIFICATION_DELAY_MS: u128 = 50;
const MAX_CONCURRENCY: usize = 100;
const MAX_VERSIONED_TASK_TYPES: usize = 100;
// register_worker_v2 takes each maintenance, routine, and registry interval as a PostgreSQL
// integer, and its check refuses a value below 100 ms. Every SDK accepts this range (ADR 0112).
const MIN_INTERVAL: Duration = Duration::from_millis(100);
const MAX_INTERVAL: Duration = Duration::from_millis(i32::MAX as u64);
const MAX_CATCHUP_LIMIT: i32 = 10_000;
const PROMOTE_LIMIT: i32 = 100;
const RECOVER_LIMIT: i32 = 100;
/// How long a stopped handler may unwind after its cancellation fires at the end of grace.
/// `docs/architecture/schema-and-protocol.md` states this value.
const UNWIND_WINDOW: Duration = Duration::from_millis(250);
/// How long shutdown waits, past its deadline, for the registry loop and the listener to stop and
/// for the worker to deregister. `docs/architecture/schema-and-protocol.md` states this value.
const CLEANUP_WINDOW: Duration = Duration::from_secs(1);
/// The heartbeat connection plus one claim and one settlement.
const MIN_DEDICATED_POOL: usize = 3;
/// The startup budget is the larger of the heartbeat interval and this floor (ADR 0071, rule 3).
const STARTUP_FLOOR: Duration = Duration::from_secs(5);
/// A worker statement waits for a pooled connection for the larger of the lease and this floor.
const CHECKOUT_FLOOR: Duration = Duration::from_secs(5);
/// How long a worker claims a full-tier queue through `claim_many` before it reads the tier
/// again. A queue can change tier only while it holds no live tasks (ADR 0077).
const TIER_PROBE_INTERVAL: Duration = Duration::from_secs(30);

/// The ownership outcome PostgreSQL reports for a heartbeat, expiration or release.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OwnershipStatus {
    Accepted,
    CancelRequested,
    DeadlineExceeded,
    TimeoutExceeded,
    Stale,
    NotDue,
}

impl OwnershipStatus {
    pub(crate) fn parse(status: Option<&str>) -> Result<Self, Error> {
        let status = status
            .ok_or_else(|| Error::invalid("PostgreSQL returned an invalid ownership result"))?;
        Ok(match status {
            "accepted" => Self::Accepted,
            "cancel_requested" => Self::CancelRequested,
            "deadline_exceeded" => Self::DeadlineExceeded,
            "timeout_exceeded" => Self::TimeoutExceeded,
            "stale" => Self::Stale,
            "not_due" => Self::NotDue,
            other => {
                return Err(Error::UnexpectedStatus {
                    operation: Operation::Heartbeat,
                    status: other.into(),
                })
            }
        })
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Accepted => "accepted",
            Self::CancelRequested => "cancel_requested",
            Self::DeadlineExceeded => "deadline_exceeded",
            Self::TimeoutExceeded => "timeout_exceeded",
            Self::Stale => "stale",
            Self::NotDue => "not_due",
        }
    }
}

/// Receives a registry write failure; the worker keeps running without it.
///
/// If the hook panics, the worker catches the panic, logs it through `tracing`, and continues. It
/// logs at most one such panic in each minute.
pub type RegistrationErrorHook = Arc<dyn Fn(&Error) + Send + Sync>;
/// Overrides the persisted retry delay for a failed attempt; `None` keeps the task's policy.
///
/// The worker rounds the duration to the nearest millisecond, half up. A duration that rounds above
/// 2147483647 ms makes the failure settlement return [`Error::InvalidArgument`] before `fail_v1`.
/// The worker does not clamp it.
pub type RetryDelay = Arc<dyn Fn(i32, &ClaimedTask) -> Option<Duration> + Send + Sync>;

/// How a worker claims, leases, maintains and drains. `Default` gives the ADR 0072 values.
///
/// A later release can add a field, so a caller starts from `WorkerOptions::default()` and sets the
/// fields it needs.
#[derive(Clone)]
#[non_exhaustive]
pub struct WorkerOptions {
    /// The queues claimed round-robin. Empty names and duplicates are dropped.
    pub queues: Vec<String>,
    pub worker_name: Option<String>,
    /// Concurrent handler executions, between 1 and 100.
    pub concurrency: usize,
    /// Slot cohorts for fast-tier dispatch, between 1 and `concurrency` (ADR 0076, rules 10 to
    /// 15). One cohort keeps every slot in one group. Defaults to one below concurrency 8, and
    /// otherwise to one per 8 slots between 2 and 8, capped by the pool's spare connections.
    pub cohorts: Option<usize>,
    /// Whole milliseconds between 100ms and 24h.
    pub lease_duration: Duration,
    /// Defaults to the larger of 100ms and a third of the lease. The smallest supported value is
    /// 100ms. The worker accepts a shorter value, but on a loaded host it can renew no lease.
    pub heartbeat_interval: Option<Duration>,
    /// The wait after an empty claim. Defaults to 5s while the notification listener is connected.
    /// Without a connected listener, it defaults to 250ms, which doubles toward 5s after each empty
    /// claim. An explicit value takes whole milliseconds from 1ms through 2147483647ms (ADR 0112).
    pub poll_interval: Option<Duration>,
    /// The maintenance tick cadence. Defaults to 1s. This interval, `maintenance_routine_interval`,
    /// and `registry_interval` each take whole milliseconds from 100ms through 2147483647ms
    /// (ADR 0112).
    pub maintenance_interval: Duration,
    /// How often this worker offers the slow retention routines. Defaults to 60s.
    pub maintenance_routine_interval: Duration,
    /// The registry refresh cadence. Defaults to 5s. `disable_registry` turns registration off.
    pub registry_interval: Duration,
    /// Skips registration, so operator surfaces neither see nor pause this worker. An unregistered
    /// worker does not shorten the expired-lease scan spacing, which follows the shortest
    /// maintenance interval among live registered workers. While any are live, an expired lease can
    /// wait up to that interval for recovery.
    pub disable_registry: bool,
    /// Schedule namespaces this worker fires during maintenance. Empty fires none.
    pub schedule_namespaces: Vec<String>,
    pub schedule_catchup_limit: i32,
    /// How long shutdown may take before running handlers see their cancellation, counted from the
    /// moment the worker observes shutdown. Draining claims and refreshing the registration spend
    /// from the same period. `Worker::new` accepts whole milliseconds from 1 ms through one day.
    pub shutdown_grace_period: Duration,
    /// Never opens the `LISTEN` connection.
    pub polling_only: bool,
    /// The connection the notification listener opens, outside the pool. Without it the worker
    /// polls. All workers on clones of one pool share one listener, so a worker whose value
    /// differs from that of a running worker on the same pool refuses to start.
    pub listen_config: Option<tokio_postgres::Config>,
    /// The TLS connector the notification listener uses for `listen_config`. Defaults to `NoTls`.
    pub listen_tls: Option<ListenTls>,
    pub on_registration_error: Option<RegistrationErrorHook>,
    pub retry_delay: Option<RetryDelay>,
}

impl Default for WorkerOptions {
    fn default() -> Self {
        Self {
            queues: vec!["default".into()],
            worker_name: None,
            concurrency: 1,
            cohorts: None,
            lease_duration: DEFAULT_LEASE,
            heartbeat_interval: None,
            poll_interval: None,
            maintenance_interval: Duration::from_secs(1),
            maintenance_routine_interval: Duration::from_secs(60),
            registry_interval: Duration::from_secs(5),
            disable_registry: false,
            schedule_namespaces: Vec::new(),
            schedule_catchup_limit: 100,
            shutdown_grace_period: Duration::from_secs(25),
            polling_only: false,
            listen_config: None,
            listen_tls: None,
            on_registration_error: None,
            retry_delay: None,
        }
    }
}

impl std::fmt::Debug for WorkerOptions {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("WorkerOptions")
            .field("queues", &self.queues)
            .field("concurrency", &self.concurrency)
            .field("cohorts", &self.cohorts)
            .field("lease_duration", &self.lease_duration)
            .field("heartbeat_interval", &self.heartbeat_interval)
            .field("poll_interval", &self.poll_interval)
            .field("shutdown_grace_period", &self.shutdown_grace_period)
            .finish_non_exhaustive()
    }
}

fn whole_millis(duration: Duration) -> bool {
    duration.subsec_nanos() % 1_000_000 == 0
}

fn valid_interval(interval: Duration) -> bool {
    whole_millis(interval) && (MIN_INTERVAL..=MAX_INTERVAL).contains(&interval)
}

fn millis_i32(duration: Duration) -> i32 {
    i32::try_from(duration.as_millis()).unwrap_or(i32::MAX)
}

fn unique_names(names: &[String]) -> Vec<String> {
    let mut unique: Vec<String> = Vec::with_capacity(names.len());
    for name in names {
        if !name.is_empty() && !unique.contains(name) {
            unique.push(name.clone());
        }
    }
    unique
}

/// A uniform fraction in `[0, 1)`.
fn random_fraction() -> f64 {
    (Uuid::new_v4().as_u128() >> 75) as f64 / (1u64 << 53) as f64
}

/// `delay` scaled by a random factor from 0.9 through 1.1, with a floor of 1 millisecond. The
/// jitter keeps workers that wait at the same time from waking at the same time.
fn jitter(delay: Duration) -> Duration {
    delay.mul_f64(0.9 + 0.2 * random_fraction()).max(Duration::from_millis(1))
}

fn worker_uuid(
    fill: impl FnOnce(&mut [u8]) -> Result<(), getrandom::Error>,
) -> Result<Uuid, Error> {
    let mut bytes = [0; 16];
    fill(&mut bytes).map_err(|_| Error::invalid("worker ID could not be generated"))?;
    Ok(uuid::Builder::from_random_bytes(bytes).into_uuid())
}

fn hostname() -> String {
    #[cfg(unix)]
    {
        let mut buffer = [0u8; 256];
        // SAFETY: gethostname writes at most `buffer.len()` bytes into a buffer this frame owns.
        if unsafe { libc::gethostname(buffer.as_mut_ptr().cast(), buffer.len()) } == 0 {
            let end = buffer.iter().position(|byte| *byte == 0).unwrap_or(buffer.len());
            let name = String::from_utf8_lossy(&buffer[..end]).into_owned();
            if !name.is_empty() {
                return name;
            }
        }
    }
    "rust-worker".into()
}

/// Validates options, rejecting what Go's worker rejects with the same messages.
fn validate(
    options: &mut WorkerOptions,
    pool: &deadpool_postgres::Pool,
) -> Result<Duration, Error> {
    let invalid = |message: &str| Err(Error::invalid(message));
    if let Some(name) = &options.worker_name {
        if name.is_empty() || name.contains('\0') {
            return invalid("worker name must be non-empty Unicode text without U+0000");
        }
        crate::names::check("worker name", name)?;
    }
    options.queues = unique_names(&options.queues);
    if options.queues.is_empty() {
        return invalid("worker queues must contain at least one non-empty queue name");
    }
    // Registration refuses a queue name of more than 256 UTF-8 bytes (ADR 0133), so the worker
    // refuses it here, before it starts.
    for queue in &options.queues {
        crate::names::check_queue_name(queue)?;
    }
    if !(1..=MAX_CONCURRENCY).contains(&options.concurrency) {
        return invalid("worker concurrency must be between 1 and 100");
    }
    if options.cohorts.is_some_and(|cohorts| !(1..=options.concurrency).contains(&cohorts)) {
        return invalid("worker cohorts must be between 1 and concurrency");
    }
    let lease = options.lease_duration;
    if !whole_millis(lease) || !(MIN_LEASE..=MAX_LEASE).contains(&lease) {
        return invalid("worker lease duration must be a whole number of milliseconds between 100ms and 24h0m0s");
    }
    let heartbeat = options
        .heartbeat_interval
        // The default never goes below the smallest supported interval, as in every SDK.
        .unwrap_or_else(|| Duration::from_millis((lease.as_millis() / 3).max(100) as u64));
    if !whole_millis(heartbeat) || heartbeat.is_zero() || heartbeat >= lease {
        return invalid("worker heartbeat interval must be a whole number of milliseconds greater than zero and shorter than the lease duration");
    }
    // Every SDK accepts the same explicit poll range. It also keeps the jitter and the `Instant`
    // arithmetic of the wait from an overflow (ADR 0112).
    if options.poll_interval.is_some_and(|poll| {
        !whole_millis(poll) || !(Duration::from_millis(1)..=MAX_INTERVAL).contains(&poll)
    }) {
        return invalid(POLL_RANGE);
    }
    if !valid_interval(options.maintenance_interval) {
        return invalid(
            "worker maintenance interval must be between 100 and 2147483647 whole milliseconds",
        );
    }
    if !valid_interval(options.maintenance_routine_interval) {
        return invalid(
            "worker maintenance routine interval must be between 100 and 2147483647 whole milliseconds",
        );
    }
    if !valid_interval(options.registry_interval) {
        return invalid(
            "worker registry interval must be between 100 and 2147483647 whole milliseconds",
        );
    }
    if options.schedule_namespaces.iter().any(String::is_empty) {
        return invalid("worker schedule namespaces must contain only non-empty names");
    }
    options.schedule_namespaces = unique_names(&options.schedule_namespaces);
    if !(1..=MAX_CATCHUP_LIMIT).contains(&options.schedule_catchup_limit) {
        return invalid("worker schedule catch-up limit must be between 1 and 10000");
    }
    // The upper limit is the one Ruby, the JVM, and .NET use. It also keeps `Instant::now() +
    // grace` in the run from an overflow.
    let grace = options.shutdown_grace_period;
    if !whole_millis(grace) || grace.is_zero() || grace > MAX_SHUTDOWN_GRACE {
        return invalid(GRACE_RANGE);
    }
    let capacity = pool.status().max_size;
    // deadpool always knows the maximum size of a pool, so no pool has an unknown size.
    if capacity < MIN_DEDICATED_POOL {
        return Err(Error::invalid(format!(
            "worker needs a pool with a known maximum size of at least {MIN_DEDICATED_POOL} connections (found {capacity}); give the worker a pool with a maximum size of at least {MIN_DEDICATED_POOL}"
        )));
    }
    Ok(heartbeat)
}

/// The slot cohorts a worker without a `cohorts` option uses (ADR 0076, rule 11). It keeps one
/// pooled connection per cohort after the heartbeat connection takes its own. The notification
/// listener opens a connection outside the pool.
fn default_cohorts(concurrency: usize, spare_connections: usize) -> usize {
    let cohorts = if concurrency < 8 { 1 } else { concurrency.div_ceil(8).clamp(2, 8) };
    cohorts.min(spare_connections).max(1)
}

struct RegisteredHandler {
    handler: ErasedHandler,
    version: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct ClaimFilter {
    task_types: Vec<String>,
    versions: Option<Value>,
}

impl ClaimFilter {
    fn statement(&self, legacy: &'static str, versioned: &'static str) -> &'static str {
        if self.versions.is_some() {
            versioned
        } else {
            legacy
        }
    }

    fn parameters<'a>(&'a self, base: &[&'a (dyn ToSql + Sync)]) -> Vec<&'a (dyn ToSql + Sync)> {
        let mut params = Vec::with_capacity(base.len() + 2);
        params.extend_from_slice(base);
        params.push(&self.task_types);
        if let Some(versions) = &self.versions {
            params.push(versions);
        }
        params
    }
}

pub(crate) struct Inner {
    /// The sink of each worker record (ADR 0131). Each handler context holds a clone.
    log: WorkerLog,
    options: WorkerOptions,
    pool: deadpool_postgres::Pool,
    worker_id: String,
    hostname: String,
    heartbeat_interval: Duration,
    poll_interval: Duration,
    listener_expected: bool,
    cohorts: usize,
    heartbeats: heartbeat::Heartbeats,
    metrics: Metrics,
    handlers: RwLock<HashMap<String, RegisteredHandler>>,
    run_permit: Arc<Semaphore>,
    instance: Mutex<Uuid>,
    registered: AtomicBool,
    paused: AtomicBool,
    draining: AtomicBool,
    active: AtomicUsize,
    last_routine: Mutex<Option<Instant>>,
    /// The start of the last pass whose tick and due routines succeeded.
    last_tick: Mutex<Option<Instant>>,
    next_queue: AtomicUsize,
    /// Compiled result schemas, keyed by task type and contract version.
    contracts: Mutex<HashMap<(String, String), Arc<ContractSchema>>>,
    /// Queues that read or answered as full-tier, with the instant to probe them again.
    full_tier_until: Mutex<HashMap<String, Instant>>,
    /// Queues whose last claim answered on the fast tier.
    fast_tier_queues: Mutex<HashSet<String>>,
    /// Each claim statement the worker sends, so a test can check what a probe sends.
    #[cfg(test)]
    claim_statements: Mutex<Vec<&'static str>>,
    /// A delay after each tier read, so a test can make the read slower than the lease.
    #[cfg(test)]
    tier_read_delay: Mutex<Option<Duration>>,
    completions: completion::Batcher,
    /// The shared connections of the pool identity, while a run holds them.
    subscription: Mutex<Option<shared::Subscription>>,
    /// The claim gate of the current run.
    run_gate: Mutex<Option<Arc<RunGate>>>,
    /// Registry statements of an ended run that outlived its stop deadline. The next run waits
    /// for them before it registers, so they cannot change that run.
    late: Mutex<Vec<JoinHandle<()>>>,
    /// When the worker last logged a panic of `on_registration_error`.
    registration_reporter: Mutex<ReporterFailures>,
    /// The active slots, the draining state, and the pause state of the last
    /// `workhorse.worker.registered` event of this run. `None` before the first registration.
    logged_registration: Mutex<Option<(usize, bool, bool)>>,
    /// The empty wait of the dispatch loop: its deadline, and whether a notification can end it.
    empty_wait: Mutex<Option<(Instant, bool)>>,
    /// Reads the claims in flight of the dispatch loop. `None` before the first run.
    claims_in_flight: Mutex<Option<dispatch::ClaimsInFlight>>,
}

/// A reporter callback that always fails logs at most once in this interval.
const REPORTER_FAILURE_REPORT_INTERVAL: Duration = Duration::from_secs(60);

/// When the worker last logged a failure of one reporter callback.
#[derive(Default)]
struct ReporterFailures {
    reported_at: Option<Instant>,
    /// Failures since `reported_at` that the worker did not log.
    suppressed: u64,
}

impl ReporterFailures {
    /// Whether the worker logs this failure, and how many failures it did not log since the last
    /// one it logged.
    fn admit(&mut self, now: Instant) -> Option<u64> {
        if self
            .reported_at
            .is_some_and(|at| now.duration_since(at) < REPORTER_FAILURE_REPORT_INTERVAL)
        {
            self.suppressed += 1;
            return None;
        }
        self.reported_at = Some(now);
        Some(std::mem::take(&mut self.suppressed))
    }
}

/// Calls an application reporter callback so that its panic never reaches the run. A reporter
/// observes the worker. It is not part of the dispatch contract, so its failure must not stop
/// claims or change the result of the run. The worker log is the diagnostic path, so the worker
/// never calls the failed reporter again for its own failure.
///
/// `value` is the bounded `workhorse.worker.reporter` value that every SDK shares, and the body
/// names the callback with it (ADR 0131 section 6, item 5). The worker logs
/// `workhorse.worker.reporter_failed` with the error type `panic`. It never logs the panic payload,
/// because that payload can hold an error message.
fn call_reporter(
    log: &WorkerLog,
    value: &str,
    worker_id: &str,
    failures: &Mutex<ReporterFailures>,
    call: impl FnOnce(),
) {
    let Err(panic) = std::panic::catch_unwind(std::panic::AssertUnwindSafe(call)) else {
        return;
    };
    let suppressed = lock(failures).admit(Instant::now());
    // A panic payload can panic when it drops, and a tracing subscriber can panic too. The
    // diagnostic path must not become a second failure.
    contain(move || drop(panic));
    let Some(suppressed) = suppressed else {
        return;
    };
    let detail = if suppressed > 0 {
        format!(" after {suppressed} unreported failures")
    } else {
        String::new()
    };
    crate::stdout_log::worker_log!(
        log,
        error,
        "workhorse.worker.reporter_failed",
        format!("Workhorse worker {value} reporter failed{detail}"),
        workhorse.worker.id = %worker_id,
        workhorse.worker.reporter = value,
        error.type = "panic"
    );
}

/// The claim gate of one run. It holds the shared heartbeat connection of that run, and it closes
/// for good when the run ends. A statement keeps the gate of the run that started it, so a
/// statement that outlives its run claims nothing, also after a later run opens its own gate.
pub(super) struct RunGate {
    open: AtomicBool,
    heartbeat: Arc<shared::HeartbeatConnection>,
}

impl RunGate {
    /// Whether a claim can start now.
    fn is_open(&self) -> bool {
        self.open.load(Ordering::SeqCst) && self.heartbeat.ready()
    }

    /// A permit for one claim statement, if the gate is open. The permit keeps the reservation of
    /// the heartbeat connection valid until the statement ends.
    pub(super) fn permit(&self) -> Option<crate::queue::GatePermit> {
        if !self.open.load(Ordering::SeqCst) {
            return None;
        }
        self.heartbeat.claim_permit().map(|permit| Box::new(permit) as crate::queue::GatePermit)
    }

    fn close(&self) {
        self.open.store(false, Ordering::SeqCst);
    }
}

fn lock<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Releases one active slot when an execution ends, including when shutdown aborts it.
///
/// A fused claim that leases successors hands the slot over to them before the execution ends.
struct ActiveSlot {
    inner: Arc<Inner>,
    ticket: dispatch::Ticket<ClaimedTask>,
    counted: AtomicBool,
}

impl ActiveSlot {
    /// Stops counting this execution as active, because the tasks its completion claimed
    /// now hold its slot.
    fn hand_over(&self) {
        if self.counted.swap(false, Ordering::SeqCst) {
            self.inner.active.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

impl Drop for ActiveSlot {
    fn drop(&mut self) {
        // A panic of the execution also ends the run, so claims close before the ticket frees the
        // slot.
        if std::thread::panicking() {
            self.ticket.close_claims();
        }
        if *self.counted.get_mut() {
            self.inner.active.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

/// The error of a failed maintenance pass and the token that stops the dispatch of the run.
#[derive(Clone, Default)]
struct MaintenanceFailure {
    error: Arc<Mutex<Option<Error>>>,
    failed: StopToken,
}

/// What one `run` or `run_once` owns beyond its own future: the run permit, the background loops,
/// the heartbeat loop, the registry row and the subscription to the shared connections.
///
/// Startup and teardown each run as one task on the runtime the scope opened on, so cancelling the
/// run future, even inside [`RunScope::start`] or [`RunScope::close`], cannot skip a step.
/// Teardown waits for a startup still in flight, stops the loops and joins them, deregisters, then
/// releases the connection. The permit goes with the teardown task, so the next run of the same
/// worker starts only after the cleanup ends.
struct RunScope {
    inner: Arc<Inner>,
    runtime: tokio::runtime::Handle,
    permit: Option<OwnedSemaphorePermit>,
    starting: Option<JoinHandle<Result<bool, Error>>>,
    background: StopToken,
    loops: Vec<JoinHandle<()>>,
    /// The registry loop. Teardown never aborts it, because its statement could still change the
    /// registry row after the run ended.
    registry: Option<JoinHandle<()>>,
    /// The draining registry refresh. The scope holds it before the run waits for it, so a dropped
    /// run hands it to teardown.
    refresh: Option<JoinHandle<()>>,
    /// Tracks the notification listener's startup grace period and disconnects for this run.
    polling_monitor: Option<Arc<PollingOnlyMonitor>>,
}

impl RunScope {
    fn new(inner: &Arc<Inner>, permit: OwnedSemaphorePermit) -> Self {
        Self {
            inner: Arc::clone(inner),
            runtime: tokio::runtime::Handle::current(),
            permit: Some(permit),
            starting: None,
            background: StopToken::new(),
            loops: Vec::new(),
            registry: None,
            refresh: None,
            polling_monitor: None,
        }
    }

    fn stop_polling_monitor(&mut self) {
        if let Some(monitor) = self.polling_monitor.take() {
            monitor.stop();
        }
    }

    /// Starts the worker in a task the scope owns. Returns `Ok(false)` when teardown began first.
    ///
    /// PostgreSQL may still execute an initial registration the dropped run already sent, so
    /// teardown waits for it to answer before it deregisters. Teardown stops the waits of startup,
    /// and the startup budget bounds them, so that wait is short.
    async fn start(&mut self, wake: Option<Arc<Notify>>) -> Result<bool, Error> {
        let on_listening: Option<shared::ListeningCallback> =
            if wake.is_some() && self.inner.listener_expected {
                let inner_for_warn = Arc::clone(&self.inner);
                let monitor = Arc::new(PollingOnlyMonitor::start(
                    LISTENER_STARTUP_GRACE,
                    Box::new(move || inner_for_warn.log_polling_only()),
                ));
                self.polling_monitor = Some(Arc::clone(&monitor));
                let monitor_for_timer = Arc::clone(&monitor);
                let stop = self.background.clone();
                self.loops.push(self.runtime.spawn(async move {
                    tokio::select! {
                        () = stop.cancelled() => {}
                        () = tokio::time::sleep(LISTENER_STARTUP_GRACE) => {
                            monitor_for_timer.on_grace_elapsed();
                        }
                    }
                }));
                Some(Arc::new(move |listening, seq| monitor.on_listening(listening, seq)))
            } else {
                None
            };
        let (inner, stop) = (Arc::clone(&self.inner), self.background.clone());
        let starting = self
            .starting
            .insert(self.runtime.spawn(async move { inner.start(stop, wake, on_listening).await }));
        let started = starting.await;
        self.starting = None;
        // Nothing aborts the startup task, so it ends only by returning or panicking.
        started.unwrap_or_else(|error| std::panic::resume_unwind(error.into_panic()))
    }

    /// Waits for the teardown, which keeps running if this future is dropped.
    ///
    /// With a `cleanup` deadline, every wait of teardown ends by it. Teardown aborts a loop that
    /// outlives it and stops waiting for a heartbeat round in flight, which then releases its
    /// connection itself. A startup, a registry refresh, or a deregistration that outlives it keeps
    /// running as a late statement of the worker, which the next run waits for.
    async fn close(mut self, cleanup: Option<Instant>) {
        if let Some(teardown) = self.teardown(cleanup) {
            let _ = teardown.await;
        }
    }

    fn teardown(&mut self, cleanup: Option<Instant>) -> Option<JoinHandle<()>> {
        let permit = self.permit.take()?;
        self.stop_polling_monitor();
        self.background.cancel();
        // Every execution has ended or is being dropped, so no renewal is still owed.
        self.inner.abandon_heartbeats();
        // A statement of this run that outlives it claims nothing from here on.
        self.inner.end_run();
        let (inner, starting) = (Arc::clone(&self.inner), self.starting.take());
        let loops = std::mem::take(&mut self.loops);
        let registry = self.registry.take();
        let refresh = self.refresh.take();
        Some(self.runtime.spawn(async move {
            // The startup can still be in its first registration, which teardown cannot stop.
            if let Some(mut starting) = starting {
                if !until(cleanup, &mut starting).await {
                    crate::stdout_log::worker_log!(
                        inner.log,
                        warn,
                        _,
                        "the first registration outlived the shutdown cleanup window",
                        workhorse.worker.id = %inner.worker_id
                    );
                    inner.own_late(tokio::spawn(async move {
                        let _ = starting.await;
                    }));
                }
            }
            for mut statement in [registry, refresh].into_iter().flatten() {
                if !until(cleanup, &mut statement).await {
                    crate::stdout_log::worker_log!(
                        inner.log,
                        warn,
                        _,
                        "a registry refresh outlived the shutdown cleanup window",
                        workhorse.worker.id = %inner.worker_id
                    );
                    inner.own_late(statement);
                }
            }
            for running in loops {
                join_until(running, cleanup).await;
            }
            // A round in flight finishes before its connection can go back to the pool, so the
            // loop is never aborted: one that outlives the deadline returns the connection itself
            // when it is the last user.
            if let Some(heartbeats) = inner.heartbeat_loop() {
                match cleanup {
                    Some(cleanup) => drop(timeout_at(cleanup, heartbeats).await),
                    None => drop(heartbeats.await),
                }
            }
            inner.stop(cleanup).await;
            drop(permit);
        }))
    }
}

impl Drop for RunScope {
    /// A dropped run gets one cleanup window too. A registry statement that outlives it stays owned
    /// by the worker, so the next run waits for it within its startup budget, not for the run
    /// permit without a limit.
    fn drop(&mut self) {
        self.teardown(Some(Instant::now() + CLEANUP_WINDOW));
    }
}

/// A worker bound to one pool. Clones share the same handlers and runtime state.
#[derive(Clone)]
pub struct Worker(Arc<Inner>);

impl std::fmt::Debug for Worker {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Worker")
            .field("worker_id", &self.0.worker_id)
            .finish_non_exhaustive()
    }
}

impl Worker {
    /// Validates `options` against the pool; running the worker needs no other setup.
    ///
    /// Without a `tracing` subscriber, the worker writes its records to standard output as JSON
    /// lines. The worker reads `WORKHORSE_LOG_LEVEL` and `OTEL_SERVICE_NAME` here, and refuses an
    /// invalid `WORKHORSE_LOG_LEVEL`, also when a subscriber is installed.
    pub fn new(pool: deadpool_postgres::Pool, options: WorkerOptions) -> Result<Self, Error> {
        Self::with_log(pool, options, WorkerLog::from_environment())
    }

    /// [`Worker::new`] with the sink of the worker records, or the error of the environment that
    /// it came from.
    pub(crate) fn with_log(
        pool: deadpool_postgres::Pool,
        mut options: WorkerOptions,
        log: Result<WorkerLog, Error>,
    ) -> Result<Self, Error> {
        let log = log?;
        let heartbeat_interval = validate(&mut options, &pool)?;
        let hostname = hostname();
        let suffix = format!("-{}-{}", std::process::id(), worker_uuid(getrandom::fill)?);
        let mut worker_id: String = hostname
            .chars()
            .take(200 - suffix.len())
            .map(|character| {
                if character.is_ascii_alphanumeric() || "_.-".contains(character) {
                    character
                } else {
                    '-'
                }
            })
            .collect();
        worker_id.push_str(&suffix);
        let listener_expected = !options.polling_only && options.listen_config.is_some();
        let poll_interval = options.poll_interval.unwrap_or(if listener_expected {
            LISTENING_POLL
        } else {
            POLLING_POLL
        });
        // The heartbeat connection takes one connection of the pool.
        let spare_connections = pool.status().max_size - 1;
        let cohorts = options
            .cohorts
            .unwrap_or_else(|| default_cohorts(options.concurrency, spare_connections));
        Ok(Self(Arc::new(Inner {
            log,
            options,
            pool,
            worker_id,
            hostname,
            heartbeat_interval,
            poll_interval,
            listener_expected,
            cohorts,
            heartbeats: heartbeat::Heartbeats::default(),
            metrics: Metrics::new(),
            handlers: RwLock::default(),
            run_permit: Arc::new(Semaphore::new(1)),
            instance: Mutex::new(Uuid::nil()),
            registered: AtomicBool::new(false),
            paused: AtomicBool::new(false),
            draining: AtomicBool::new(false),
            active: AtomicUsize::new(0),
            last_routine: Mutex::new(None),
            last_tick: Mutex::new(None),
            next_queue: AtomicUsize::new(0),
            full_tier_until: Mutex::new(HashMap::new()),
            fast_tier_queues: Mutex::default(),
            #[cfg(test)]
            claim_statements: Mutex::default(),
            #[cfg(test)]
            tier_read_delay: Mutex::default(),
            completions: completion::Batcher::default(),
            contracts: Mutex::default(),
            subscription: Mutex::default(),
            run_gate: Mutex::default(),
            late: Mutex::default(),
            registration_reporter: Mutex::default(),
            logged_registration: Mutex::default(),
            empty_wait: Mutex::default(),
            claims_in_flight: Mutex::default(),
        })))
    }

    pub fn worker_id(&self) -> &str {
        &self.0.worker_id
    }

    /// The empty wait of the dispatch loop: its deadline, and whether a notification can end it.
    /// `None` without a wait. Only the tests of this crate read it (`tests/crate_private`).
    #[cfg(test)]
    pub(crate) fn empty_wait_for_test(&self) -> Option<(std::time::Instant, bool)> {
        lock(&self.0.empty_wait).map(|(deadline, wakeable)| (deadline.into_std(), wakeable))
    }

    /// The claims in flight of the dispatch loop: plain claims, and fused claims reserved and not
    /// yet handed to the loop. Zero without a run. Only the tests of this crate read it
    /// (`tests/crate_private`).
    #[cfg(test)]
    pub(crate) fn claims_in_flight_for_test(&self) -> usize {
        lock(&self.0.claims_in_flight).as_ref().map_or(0, |claims| claims())
    }

    /// Holds each heartbeat round at its start until the future that `gate` returns resolves. The
    /// round keeps the output of that future until the round ends. No timeout bounds the hold, so
    /// the round loop starts no other round meanwhile.
    ///
    /// Only the tests of this crate hold a round (`tests/crate_private`), because PostgreSQL ends a
    /// held statement by the deadline of its round.
    #[cfg(test)]
    pub(crate) fn hold_heartbeat_rounds_for_test<F, Fut>(&self, gate: F)
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: Future + Send + 'static,
        Fut::Output: Send + 'static,
    {
        self.0.heartbeats.set_round_gate(Arc::new(move || {
            let held = gate();
            async move { Box::new(held.await) as Box<dyn std::any::Any + Send> }.boxed()
        }));
    }

    /// Registers the handler for `task_type`, replacing any earlier one.
    ///
    /// Each claim of the worker names the task types of its handlers, so the worker claims a task of
    /// `task_type` only from the next claim after this call (SM-2085).
    ///
    /// A payload that does not decode fails the attempt through the task's retry policy.
    ///
    /// # Panics
    ///
    /// Panics when `task_type` is empty or already has a versioned handler.
    pub fn handle<P, R, F, Fut>(&self, task_type: &str, handler: F) -> &Self
    where
        P: serde::de::DeserializeOwned + Send + 'static,
        R: serde::Serialize + Send + 'static,
        F: Fn(P, HandlerContext) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<R, HandlerError>> + Send + 'static,
    {
        self.register_single(task_type, None, handler)
    }

    /// Accepts tasks without a version and tasks that require `version`.
    ///
    /// # Panics
    ///
    /// Panics if the task type is empty, the version is not 1 to 256 UTF-8 bytes without NUL,
    /// or a previous registration for this type has a different version or no version.
    /// Also panics if the worker would have more than 100 task types with a version.
    pub fn handle_versioned<P, R, F, Fut>(
        &self,
        task_type: &str,
        version: &str,
        handler: F,
    ) -> &Self
    where
        P: serde::de::DeserializeOwned + Send + 'static,
        R: serde::Serialize + Send + 'static,
        F: Fn(P, HandlerContext) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<R, HandlerError>> + Send + 'static,
    {
        self.register_single(task_type, Some(version), handler)
    }

    fn register_single<P, R, F, Fut>(
        &self,
        task_type: &str,
        version: Option<&str>,
        handler: F,
    ) -> &Self
    where
        P: serde::de::DeserializeOwned + Send + 'static,
        R: serde::Serialize + Send + 'static,
        F: Fn(P, HandlerContext) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<R, HandlerError>> + Send + 'static,
    {
        assert!(!task_type.is_empty(), "worker task type must not be empty");
        let handler = Arc::new(handler);
        let erased: ErasedHandler = Arc::new(move |payload: Value, context: HandlerContext| {
            let handler = Arc::clone(&handler);
            async move { handler(handler::decode(payload)?, context).await.and_then(handler::encode) }.boxed()
        });
        self.0.register_handler(task_type, version, erased);
        crate::stdout_log::worker_log!(
            self.0.log,
            debug,
            "workhorse.handler.registered",
            "Task handler registered",
            workhorse.task.type = task_type,
            workhorse.worker.id = %self.0.worker_id
        );
        self
    }

    /// Claims and executes until `shutdown` resolves, then drains within the grace period.
    ///
    /// Startup has a budget: the larger of the heartbeat interval and 5 s. Within it, the shared
    /// heartbeat connection of the pool must be present, and one more pooled connection must run
    /// the schema compatibility check. Otherwise `run` returns an error that names the pool and
    /// the budget. A `shutdown` that resolves during startup ends the run with `Ok`.
    ///
    /// The grace period starts when the worker observes `shutdown`. Claims in flight, the draining
    /// registration refresh, and running handlers all finish within it. Handlers still running
    /// when grace ends see [`crate::CancelReason::Shutdown`] and get a short unwind window. Any
    /// that outlive it are abandoned, their leases expire, and PostgreSQL recovers them; `run` then
    /// returns [`Error::ShutdownIncomplete`]. Stopping the background loops and deregistering wait
    /// at most a short cleanup window past the grace period.
    ///
    /// A failed maintenance pass, also the first pass at startup, ends the run (ADR 0078 rule 4).
    /// The worker stops its claims and drains as for a shutdown, and `run` then returns the error
    /// of the pass, unless it abandoned a task. A supervisor must start the worker again.
    ///
    /// A claim error and a failed settlement write also end the run, as in the other six SDKs. The
    /// worker starts no other claim, runs the tasks that its claims returned, and drains as for a
    /// shutdown. `run` then returns the first of these errors, unless it abandoned a task. When a
    /// run has more than one failure, the error that `run` returns is not part of the contract.
    ///
    /// Dropping the future instead abandons every task it owns at once: renewals stop and the
    /// leases expire. The worker deregisters after the run, and its next run waits for that within
    /// its startup budget. If a registry statement of the dropped run still runs at the end of that
    /// budget, the next run refuses to start.
    pub async fn run<F: Future<Output = ()> + Send>(&self, shutdown: F) -> Result<(), Error> {
        let inner = &self.0;
        tokio::pin!(shutdown);
        let permit = tokio::select! {
            permit = Arc::clone(&inner.run_permit).acquire_owned() => permit.map_err(|_| Error::invalid("worker is closed"))?,
            () = &mut shutdown => {
                inner.log_stop_requested();
                return Ok(());
            }
        };
        let mut scope = RunScope::new(inner, permit);
        crate::stdout_log::worker_log!(
            inner.log,
            info,
            "workhorse.worker.started",
            "Worker started",
            workhorse.worker.id = %inner.worker_id,
            workhorse.worker.queues = [queues] &inner.options.queues,
            workhorse.worker.concurrency = inner.options.concurrency
        );
        let wake = Arc::new(Notify::new());
        // Startup observes the shutdown signal: teardown stops its waits.
        let started = tokio::select! {
            started = scope.start(Some(Arc::clone(&wake))) => started,
            () = &mut shutdown => {
                inner.log_stop_requested();
                Ok(false)
            }
        };
        if !matches!(started, Ok(true)) {
            // One cleanup window covers the whole teardown, the release of the shared connections
            // included.
            scope.close(Some(Instant::now() + CLEANUP_WINDOW)).await;
            if started.is_ok() {
                inner.log_stopped();
            }
            return started.map(drop);
        }

        let registry_wake = Arc::new(Notify::new());
        let listening = inner.listening();
        let maintenance_stop = scope.background.child_token();
        scope.registry = Some(tokio::spawn(
            Arc::clone(inner).registry_loop(Arc::clone(&registry_wake), scope.background.clone()),
        ));
        // A failed maintenance pass ends the run (ADR 0078 rule 4). The loop keeps the error of the
        // pass and cancels `maintenance_failed`, and the run stops its dispatch as for a shutdown.
        let maintenance_failure = MaintenanceFailure::default();
        // Maintenance goes last, so the drain below can stop it before the other loops.
        scope.loops.push(tokio::spawn(
            Arc::clone(inner)
                .maintenance_loop(maintenance_stop.clone(), maintenance_failure.clone()),
        ));

        let shutdown_token = StopToken::new();
        let mut executions: JoinSet<Result<(), Error>> = JoinSet::new();
        let mut first_error = None;
        let dispatcher = Arc::new(WorkerDispatch {
            inner: Arc::clone(inner),
            shutdown: shutdown_token.clone(),
            listening,
            readiness: inner
                .heartbeat_connection()
                .expect("a started run holds the heartbeat connection")
                .readiness(),
        });
        let stop = async {
            tokio::select! {
                () = shutdown.as_mut() => inner.log_stop_requested(),
                () = maintenance_failure.failed.cancelled() => {}
            }
        };
        tokio::pin!(stop);
        let deadline = dispatch::dispatch(
            &dispatcher,
            &mut executions,
            stop.as_mut(),
            &wake,
            &registry_wake,
            &mut first_error,
            inner.options.shutdown_grace_period,
        )
        .await;

        scope.stop_polling_monitor();

        inner.draining.store(true, Ordering::SeqCst);
        // The scope holds the refresh before the run waits for it, so a dropped run cannot detach it.
        let refresh = scope.refresh.insert(tokio::spawn({
            let inner = Arc::clone(inner);
            async move { inner.refresh_registration().await }
        }));
        if timeout_at(deadline, refresh).await.is_ok() {
            scope.refresh = None;
        } else {
            crate::stdout_log::worker_log!(
                inner.log,
                warn,
                _,
                "draining registration refresh outlived the shutdown grace period",
                workhorse.worker.id = %inner.worker_id
            );
            if let Some(refresh) = scope.refresh.take() {
                inner.own_late(refresh);
            }
        }
        maintenance_stop.cancel();
        // The handle stays in the scope until it resolves, so a drop here still joins it.
        if let Some(maintenance) = scope.loops.last_mut() {
            let _ = maintenance.await;
            scope.loops.pop();
        }
        drain(&inner.log, &mut executions, deadline, &mut first_error).await;
        if !executions.is_empty() {
            shutdown_token.cancel();
            drain(&inner.log, &mut executions, Instant::now() + UNWIND_WINDOW, &mut first_error)
                .await;
        }
        let abandoned = executions.len();
        if abandoned > 0 {
            inner.abandon_heartbeats();
            executions.abort_all();
            while executions.join_next().await.is_some() {}
        }
        scope.close(Some(deadline.max(Instant::now()) + CLEANUP_WINDOW)).await;
        let maintenance_error = lock(&maintenance_failure.error).take();
        if abandoned > 0 {
            if let Some(error) = maintenance_error {
                crate::stdout_log::worker_log!(
                    inner.log,
                    error,
                    _,
                    "maintenance failed",
                    error.type = %error.type_name(),
                    workhorse.worker.id = %inner.worker_id
                );
            }
            // The first error of the dispatch loop is a claim error or a failed execution, and
            // `run` does not return it here, so the record names neither source.
            if let Some(error) = first_error {
                crate::stdout_log::worker_log!(
                    inner.log,
                    error,
                    _,
                    "worker run failed",
                    error.type = %error.type_name(),
                    workhorse.worker.id = %inner.worker_id
                );
            }
            crate::stdout_log::worker_log!(
                inner.log,
                warn,
                _,
                "Shutdown grace elapsed; abandoned tasks will be recovered after their leases expire",
                workhorse.worker.id = %inner.worker_id,
                workhorse.worker.abandoned = abandoned
            );
            return Err(Error::ShutdownIncomplete { abandoned });
        }
        // The error of a failed maintenance pass ended the run, so it comes before the first error
        // of the dispatch loop. The order of the errors is not part of the contract.
        if let Some(error) = maintenance_error {
            if let Some(dispatch_error) = first_error {
                crate::stdout_log::worker_log!(
                    inner.log,
                    error,
                    _,
                    "worker run failed",
                    error.type = %dispatch_error.type_name(),
                    workhorse.worker.id = %inner.worker_id
                );
            }
            return Err(error);
        }
        if let Some(error) = first_error {
            return Err(error);
        }
        inner.log_stopped();
        Ok(())
    }

    /// Runs one maintenance pass and at most one task, returning whether a handler ran.
    ///
    /// The claim takes only the task types of the registered handlers, so a pass that finds no
    /// such task reports `false`. A claimed task without a registered handler, which only a claim
    /// without that list returns, is released and reports `false`. Dropping the future abandons its
    /// task as dropping [`Worker::run`] does.
    pub async fn run_once(&self) -> Result<bool, Error> {
        let inner = &self.0;
        let permit = Arc::clone(&inner.run_permit)
            .acquire_owned()
            .await
            .map_err(|_| Error::invalid("worker is closed"))?;
        let mut scope = RunScope::new(inner, permit);
        let started = scope.start(None).await;
        if !matches!(started, Ok(true)) {
            scope.close(None).await;
            return started;
        }
        let result = async {
            if inner.paused.load(Ordering::SeqCst) {
                return Ok(false);
            }
            inner.run_maintenance().await?;
            let (mut tasks, error) = inner.claim(1, 1).await;
            let Some(task) = tasks.pop() else { return error.map_or(Ok(false), Err) };
            match inner.handler(&task.task_type) {
                Some(handler) => {
                    inner.execute(task, handler, StopToken::new(), None).await.map(|()| true)
                }
                None => inner.release_missing(&task).await.map(|()| false),
            }
        }
        .await;
        scope.close(None).await;
        result
    }
}

struct PollingMonitorState {
    active: bool,
    listening: bool,
    ever_listened: bool,
    warned: bool,
    last_seq: u64,
    grace_deadline: Instant,
}

/// Tracks a notification subscription for a continuous run and emits `workhorse.worker.polling_only`
/// if the listener does not connect within the startup grace period or drops after connecting.
struct PollingOnlyMonitor {
    state: Mutex<PollingMonitorState>,
    on_warn: Box<dyn Fn() + Send + Sync>,
}

impl PollingOnlyMonitor {
    fn start(grace: Duration, on_warn: Box<dyn Fn() + Send + Sync>) -> Self {
        Self {
            state: Mutex::new(PollingMonitorState {
                active: true,
                listening: false,
                ever_listened: false,
                warned: false,
                last_seq: 0,
                grace_deadline: Instant::now() + grace,
            }),
            on_warn,
        }
    }

    fn on_listening(&self, listening: bool, seq: u64) {
        let mut should_warn = false;
        {
            let mut state = lock(&self.state);
            if state.active && seq > state.last_seq {
                state.last_seq = seq;
                state.listening = listening;
                if listening {
                    state.ever_listened = true;
                    state.warned = false;
                } else {
                    // A disconnect event with seq > 1 came from a live listener that dropped, even
                    // if its initial connected notification arrived late and was discarded.
                    if seq > 1 {
                        state.ever_listened = true;
                    }
                    if !state.warned
                        && (state.ever_listened || Instant::now() >= state.grace_deadline)
                    {
                        state.warned = true;
                        should_warn = true;
                    }
                }
            }
        }
        if should_warn {
            (self.on_warn)();
        }
    }

    fn on_grace_elapsed(&self) {
        let mut should_warn = false;
        {
            let mut state = lock(&self.state);
            if state.active && !state.listening && !state.ever_listened && !state.warned {
                state.warned = true;
                should_warn = true;
            }
        }
        if should_warn {
            (self.on_warn)();
        }
    }

    fn stop(&self) {
        lock(&self.state).active = false;
    }
}

/// The worker side of the dispatch loop.
struct WorkerDispatch {
    inner: Arc<Inner>,
    shutdown: StopToken,
    listening: Arc<AtomicBool>,
    /// Changes when the shared heartbeat connection comes or goes.
    readiness: watch::Receiver<bool>,
}

impl dispatch::Dispatch for WorkerDispatch {
    type Task = ClaimedTask;

    fn concurrency(&self) -> usize {
        self.inner.options.concurrency
    }

    fn cohorts(&self) -> usize {
        self.inner.cohorts
    }

    fn queue_count(&self) -> usize {
        self.inner.options.queues.len()
    }

    fn queue_index(&self, task: &ClaimedTask) -> usize {
        self.inner.options.queues.iter().position(|queue| *queue == task.queue).unwrap_or(0)
    }

    fn fairness_interval(&self) -> Duration {
        // A short poll would make the plain claims of rule 17 as frequent as the round trips.
        self.inner.options.poll_interval.map_or(POLLING_POLL, |poll| poll.max(POLLING_POLL))
    }

    fn paused(&self) -> bool {
        self.inner.paused.load(Ordering::SeqCst)
    }

    fn fast_tier_only(&self) -> bool {
        lock(&self.inner.full_tier_until).is_empty()
    }

    fn tiers_known(&self) -> bool {
        self.inner.tiers_known()
    }

    fn listening(&self) -> bool {
        self.listening.load(Ordering::SeqCst)
    }

    fn poll_delay(&self, consecutive_empty: u32, listening: bool) -> Duration {
        self.inner.poll_delay(consecutive_empty, listening)
    }

    fn log(&self) -> &WorkerLog {
        &self.inner.log
    }

    fn observe_empty_wait(&self, wait: Option<(Instant, bool)>) {
        *lock(&self.inner.empty_wait) = wait;
    }

    fn observe_claims(&self, claims: dispatch::ClaimsInFlight) {
        *lock(&self.inner.claims_in_flight) = Some(claims);
    }

    fn claims_allowed(&self) -> bool {
        self.inner.claims_allowed()
    }

    fn readiness(&self) -> Option<watch::Receiver<bool>> {
        Some(self.readiness.clone())
    }

    fn claim(
        &self,
        limit: usize,
        fast_limit: usize,
        asked: dispatch::AskedQueues<ClaimedTask>,
    ) -> impl Future<Output = (Vec<ClaimedTask>, Option<Error>)> + Send + 'static {
        let inner = Arc::clone(&self.inner);
        async move {
            let asked = |queue| asked.record(queue);
            let (tasks, error) = inner.claim_asking(limit, fast_limit, &asked).await;
            if let Some(error) = &error {
                crate::stdout_log::worker_log!(
                    inner.log,
                    warn,
                    _,
                    "task claim failed",
                    error.type = %error.type_name(),
                    workhorse.worker.id = %inner.worker_id
                );
            }
            (tasks, error)
        }
    }

    fn launch(
        &self,
        executions: &mut JoinSet<Result<(), Error>>,
        task: ClaimedTask,
        ticket: dispatch::Ticket<ClaimedTask>,
    ) -> bool {
        let handler = self.inner.handler(&task.task_type);
        let handled = handler.is_some();
        self.inner.spawn_execution(executions, task, handler, ticket, self.shutdown.clone());
        handled
    }

    fn task_id(task: &ClaimedTask) -> u128 {
        task.id.as_u128()
    }
}

fn record(
    log: &WorkerLog,
    result: Result<Result<(), Error>, tokio::task::JoinError>,
    first_error: &mut Option<Error>,
) {
    let error = match result {
        Ok(Ok(())) => return,
        Ok(Err(error)) => error,
        Err(error) if error.is_panic() => {
            Error::invalid(format!("task execution panicked: {error}"))
        }
        Err(_) => return,
    };
    crate::stdout_log::worker_log!(
        log,
        warn,
        _,
        "task execution failed",
        error.type = %error.type_name()
    );
    first_error.get_or_insert(error);
}

async fn drain(
    log: &WorkerLog,
    executions: &mut JoinSet<Result<(), Error>>,
    deadline: Instant,
    first_error: &mut Option<Error>,
) {
    while let Ok(Some(result)) = timeout_at(deadline, executions.join_next()).await {
        record(log, result, first_error);
    }
}

/// Waits for `future` until `deadline`, and returns whether it ended in time. Without a deadline,
/// it waits for the end.
pub(super) async fn until<F: Future>(deadline: Option<Instant>, future: F) -> bool {
    match deadline {
        Some(deadline) => timeout_at(deadline, future).await.is_ok(),
        None => {
            future.await;
            true
        }
    }
}

/// Waits for a background loop to stop until `deadline`, then aborts it.
async fn join_until(mut task: tokio::task::JoinHandle<()>, deadline: Option<Instant>) {
    let Some(deadline) = deadline else {
        let _ = task.await;
        return;
    };
    if timeout_at(deadline, &mut task).await.is_err() {
        task.abort();
        let _ = task.await;
    }
}

impl Inner {
    fn register_handler(&self, task_type: &str, version: Option<&str>, handler: ErasedHandler) {
        if let Some(version) = version {
            crate::names::check_handler_version(version)
                .unwrap_or_else(|message| panic!("{message}"));
        }
        let mut handlers = self.handlers.write().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(previous) = handlers.get(task_type) {
            if previous.version.as_deref() != version {
                drop(handlers);
                panic!("cannot change the handler version of a registered task type");
            }
        } else if version.is_some()
            && handlers.len() >= MAX_VERSIONED_TASK_TYPES
            && handlers.values().filter(|entry| entry.version.is_some()).count()
                >= MAX_VERSIONED_TASK_TYPES
        {
            drop(handlers);
            panic!("a worker can register at most 100 task types with a handler version");
        }
        handlers.insert(
            task_type.into(),
            RegisteredHandler { handler, version: version.map(str::to_owned) },
        );
    }

    fn handler(&self, task_type: &str) -> Option<ErasedHandler> {
        self.handlers
            .read()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(task_type)
            .map(|registration| Arc::clone(&registration.handler))
    }

    /// The task types that each claim of this worker names: the types of its single and batch
    /// handlers, in sorted order (SM-2085). A claim thus does not take a task of another type, so
    /// a higher-priority task without a handler does not hide the tasks that this worker can run.
    /// The worker reads the list at each claim, so a handler that it registers later takes part in
    /// the next claim. The release of ADR 0126 stays for a task that a claim without a list
    /// returned.
    fn claim_filter(&self) -> ClaimFilter {
        let handlers = self.handlers.read().unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut task_types = Vec::with_capacity(handlers.len());
        let mut versions = serde_json::Map::new();
        for (task_type, registration) in handlers.iter() {
            task_types.push(task_type.clone());
            if let Some(version) = &registration.version {
                versions.insert(task_type.clone(), Value::String(version.clone()));
            }
        }
        drop(handlers);
        task_types.sort_unstable();
        ClaimFilter {
            task_types,
            versions: (!versions.is_empty()).then_some(Value::Object(versions)),
        }
    }

    fn spawn_execution(
        self: &Arc<Self>,
        executions: &mut JoinSet<Result<(), Error>>,
        task: ClaimedTask,
        handler: Option<ErasedHandler>,
        ticket: dispatch::Ticket<ClaimedTask>,
        shutdown: StopToken,
    ) {
        self.active.fetch_add(1, Ordering::SeqCst);
        let slot = ActiveSlot { inner: Arc::clone(self), ticket, counted: AtomicBool::new(true) };
        executions.spawn(async move {
            let inner = Arc::clone(&slot.inner);
            let result = match handler {
                Some(handler) => inner.execute(task, handler, shutdown, Some(&slot)).await,
                None => inner.release_missing(&task).await,
            };
            if result.is_err() {
                // The error ends the run (SM-1830). Claims close before the slot is free, so the
                // dispatch loop does not claim for this slot before it reads the error.
                slot.ticket.close_claims();
            }
            drop(slot);
            result
        });
    }

    /// Starts one run, and returns `Ok(false)` when `stop` fires first.
    ///
    /// The run joins the shared connections of its pool identity. Then, within the startup budget
    /// and in this order, the shared heartbeat connection must be present, and one ordinary pooled
    /// connection must run the compatibility check (ADR 0071, rule 3). If either step fails, the
    /// worker refuses to start. Last, the run registers a fresh instance.
    async fn start(
        &self,
        stop: StopToken,
        wake: Option<Arc<Notify>>,
        on_listening: Option<shared::ListeningCallback>,
    ) -> Result<bool, Error> {
        let budget = self.startup_budget();
        let deadline = Instant::now() + budget;
        let listen = wake.filter(|_| self.listener_expected).and_then(|wake| {
            Some(shared::Listen {
                config: self.options.listen_config.clone()?,
                tls: self.options.listen_tls.clone(),
                queues: self.options.queues.clone(),
                wake,
                on_listening,
            })
        });
        let request = self.request(deadline, listen);
        let Some(subscription) = shared::subscribe(&self.pool, request, deadline, &stop).await?
        else {
            return Ok(false);
        };
        let heartbeat = Arc::clone(subscription.heartbeat());
        // Teardown releases the subscription, with the stop deadline of the run, also when a later
        // step of startup fails.
        *lock(&self.subscription) = Some(subscription);
        *lock(&self.run_gate) =
            Some(Arc::new(RunGate { open: AtomicBool::new(true), heartbeat: heartbeat.clone() }));
        if !self.ready_within(&heartbeat, deadline, budget, &stop).await? {
            return Ok(false);
        }
        if !self.late_settled(deadline, budget, &stop).await? {
            return Ok(false);
        }
        *lock(&self.instance) = Uuid::new_v4();
        self.registered.store(false, Ordering::SeqCst);
        *lock(&self.logged_registration) = None;
        self.draining.store(false, Ordering::SeqCst);
        self.paused.store(false, Ordering::SeqCst);
        self.refresh_registration().await;
        Ok(true)
    }

    fn request(
        &self,
        startup_deadline: Instant,
        listen: Option<shared::Listen>,
    ) -> shared::Request {
        shared::Request {
            interval: self.heartbeat_interval,
            startup_deadline,
            listen,
            log: self.log.clone(),
        }
    }

    /// The startup budget: the larger of the heartbeat interval and 5 s.
    fn startup_budget(&self) -> Duration {
        self.heartbeat_interval.max(STARTUP_FLOOR)
    }

    /// Waits until `deadline` for the shared heartbeat connection, then runs the compatibility
    /// check on one ordinary connection, which goes back to the pool at once.
    async fn ready_within(
        &self,
        heartbeat: &shared::HeartbeatConnection,
        deadline: Instant,
        budget: Duration,
        stop: &StopToken,
    ) -> Result<bool, Error> {
        tokio::select! {
            () = stop.cancelled() => return Ok(false),
            ready = timeout_at(deadline, heartbeat.wait_ready()) => if ready.is_err() {
                return Err(self.startup_error("could not reserve its heartbeat connection", budget));
            },
        }
        let checkout = BoundedPool::new(&self.pool, budget);
        let check = crate::compatibility::assert_schema_compatible(&checkout);
        tokio::select! {
            () = stop.cancelled() => Ok(false),
            checked = timeout_at(deadline, check) => match checked {
                Ok(checked) => checked.map(|()| true),
                Err(_) => Err(self.startup_error(
                    "could not run the compatibility check on a pooled connection",
                    budget,
                )),
            },
        }
    }

    /// The refusal of a startup step that did not finish within the startup budget. It names the
    /// pool and the budget.
    fn startup_error(&self, step: &str, budget: Duration) -> Error {
        let status = self.pool.status();
        Error::invalid(format!(
            "worker {step} within the startup budget of {budget:?}: the pool has max size {}, {} connections, {} available, and {} waiting; the workers on one pool need one heartbeat connection and at least one more connection",
            status.max_size, status.size, status.available, status.waiting
        ))
    }

    /// Waits until `deadline` for the late statements of the previous run. Returns `Ok(false)`
    /// when `stop` fires first, and refuses to start if a statement is still running at the end.
    async fn late_settled(
        &self,
        deadline: Instant,
        budget: Duration,
        stop: &StopToken,
    ) -> Result<bool, Error> {
        loop {
            let Some(mut late) = lock(&self.late).pop() else { return Ok(true) };
            let ended = tokio::select! {
                () = stop.cancelled() => None,
                ended = timeout_at(deadline, &mut late) => Some(ended.is_ok()),
            };
            match ended {
                Some(true) => {}
                Some(false) => {
                    lock(&self.late).push(late);
                    return Err(Error::invalid(format!(
                        "worker could not start within the startup budget of {budget:?}: a registry statement of its previous run has not ended"
                    )));
                }
                None => {
                    lock(&self.late).push(late);
                    return Ok(false);
                }
            }
        }
    }

    /// Keeps a registry statement of an ended run, so the next run waits for it.
    fn own_late(&self, statement: JoinHandle<()>) {
        lock(&self.late).push(statement);
    }

    /// Closes the claim gate of the current run for good.
    fn end_run(&self) {
        if let Some(gate) = lock(&self.run_gate).take() {
            gate.close();
        }
    }

    /// The claim gate of the current run, if one runs.
    fn run_gate(&self) -> Option<Arc<RunGate>> {
        lock(&self.run_gate).clone()
    }

    /// Deregisters the worker after the late statements of this run, and leaves the shared
    /// connections. Each wait ends by `deadline`. A deregistration that outlives it keeps running
    /// as a late statement.
    async fn stop(self: &Arc<Self>, deadline: Option<Instant>) {
        let earlier = std::mem::take(&mut *lock(&self.late));
        // The instance of the run that stops. deregister_worker_v2 deletes the row only while it
        // names this instance, so a late deregistration cannot delete the row of a later run.
        let instance = *lock(&self.instance);
        let mut deregister = tokio::spawn({
            let inner = Arc::clone(self);
            async move {
                // A late registration of this run ends first, so the deregistration comes last.
                for statement in earlier {
                    let _ = statement.await;
                }
                if !inner.registered.swap(false, Ordering::SeqCst) {
                    return;
                }
                let statements = inner.statements();
                match statements
                    .rows(sql::DEREGISTER_WORKER_V2, &[&inner.worker_id, &instance])
                    .await
                {
                    Ok(rows) => {
                        let deregistered = rows
                            .first()
                            .and_then(|row| row.try_get::<_, Option<bool>>("deregistered").ok())
                            .flatten()
                            .unwrap_or(false);
                        crate::stdout_log::worker_log!(
                            inner.log,
                            debug,
                            "workhorse.worker.deregistered",
                            "Worker deregistered",
                            workhorse.worker.id = %inner.worker_id,
                            workhorse.worker.deregistered = deregistered
                        );
                    }
                    Err(error) => {
                        crate::stdout_log::worker_log!(
                            inner.log,
                            warn,
                            _,
                            "worker deregistration failed",
                            error.type = %error.type_name(),
                            workhorse.worker.id = %inner.worker_id
                        );
                    }
                }
            }
        });
        if !until(deadline, &mut deregister).await {
            crate::stdout_log::worker_log!(
                self.log,
                warn,
                _,
                "worker deregistration outlived the shutdown cleanup window",
                workhorse.worker.id = %self.worker_id
            );
            self.own_late(deregister);
        }
        self.release_subscription(deadline).await;
    }

    /// Leaves the shared connections. The last user closes each one, waiting until `deadline`.
    async fn release_subscription(&self, deadline: Option<Instant>) {
        let subscription = lock(&self.subscription).take();
        if let Some(subscription) = subscription {
            subscription.release(deadline).await;
        }
    }

    /// The shared heartbeat connection of this run. `None` between runs.
    fn heartbeat_connection(&self) -> Option<Arc<shared::HeartbeatConnection>> {
        lock(&self.subscription).as_ref().map(|subscription| Arc::clone(subscription.heartbeat()))
    }

    /// Whether the worker may claim a task now. A worker claims nothing, ordinary or fused, while
    /// its pool identity holds no heartbeat connection (ADR 0071, rule 6). No run claims after it
    /// ends.
    fn claims_allowed(&self) -> bool {
        self.run_gate().is_some_and(|gate| gate.is_open())
    }

    fn log_polling_only(&self) {
        crate::stdout_log::worker_log!(
            self.log,
            warn,
            "workhorse.worker.polling_only",
            "Worker has no notification listener and dispatches by polling",
            workhorse.worker.id = %self.worker_id,
            workhorse.worker.queues = [queues] &self.options.queues,
            workhorse.worker.pool_max_size = self.pool.status().max_size
        );
    }

    /// Whether the shared listener of the pool identity is connected.
    fn listening(&self) -> Arc<AtomicBool> {
        let listening = lock(&self.subscription).as_ref().and_then(shared::Subscription::listening);
        // TypeScript warns each time a run starts without a subscription, also when the options
        // ask for polling or the listener gave no subscription.
        if listening.is_none() {
            self.log_polling_only();
        }
        listening.unwrap_or_default()
    }

    /// The pool, with a checkout that waits at most for the larger of the lease and 5 s.
    fn statements(&self) -> BoundedPool<'_> {
        BoundedPool::new(&self.pool, self.statement_checkout())
    }

    /// The longest wait of a checkout for a worker or context statement.
    fn statement_checkout(&self) -> Duration {
        self.options.lease_duration.max(CHECKOUT_FLOOR)
    }

    /// Joins the shared connections and waits for the heartbeat connection, as a run does.
    #[cfg(test)]
    pub(super) async fn reserve_for_test(&self) {
        let deadline = Instant::now() + self.startup_budget();
        let request = self.request(deadline, None);
        let subscription = shared::subscribe(&self.pool, request, deadline, &StopToken::new())
            .await
            .unwrap()
            .unwrap();
        let heartbeat = Arc::clone(subscription.heartbeat());
        *lock(&self.subscription) = Some(subscription);
        *lock(&self.run_gate) =
            Some(Arc::new(RunGate { open: AtomicBool::new(true), heartbeat: heartbeat.clone() }));
        heartbeat.wait_ready().await;
    }

    /// The wait after an empty claim. Without a caller interval, the base follows the listener: a
    /// configured listener that is not connected yet, or that reconnects, wakes nobody. So the
    /// worker polls at the polling-only base until a `LISTEN` succeeds.
    fn poll_delay(&self, consecutive_empty: u32, listening: bool) -> Duration {
        let mut delay = self.options.poll_interval.unwrap_or(if listening {
            LISTENING_POLL
        } else {
            POLLING_POLL
        });
        if !listening {
            delay = delay.min(MAX_EMPTY_POLL);
            for _ in 0..consecutive_empty.saturating_sub(1).min(30) {
                if delay >= MAX_EMPTY_POLL / 2 {
                    delay = MAX_EMPTY_POLL;
                    break;
                }
                delay *= 2;
            }
        }
        jitter(delay)
    }

    async fn registry_loop(self: Arc<Self>, wake: Arc<Notify>, stop: StopToken) {
        if self.options.disable_registry {
            return;
        }
        let mut interval = tokio::time::interval(self.options.registry_interval);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        interval.tick().await;
        loop {
            tokio::select! {
                () = stop.cancelled() => return,
                _ = interval.tick() => {}
            }
            let paused = self.paused.load(Ordering::SeqCst);
            self.refresh_registration().await;
            if paused != self.paused.load(Ordering::SeqCst) {
                wake.notify_one();
            }
        }
    }

    /// Writes this instance's registry row and reads back whether an operator paused it.
    async fn refresh_registration(&self) {
        if self.options.disable_registry {
            return;
        }
        match self.register().await {
            Ok(paused) => {
                self.log_registration(paused);
                self.registered.store(true, Ordering::SeqCst);
                let was_paused = self.paused.swap(paused, Ordering::SeqCst);
                if was_paused != paused {
                    if paused {
                        crate::stdout_log::worker_log!(
                            self.log,
                            info,
                            "workhorse.worker.paused",
                            "Worker paused remotely",
                            workhorse.worker.id = %self.worker_id,
                            workhorse.worker.queues = [queues] &self.options.queues
                        );
                    } else {
                        crate::stdout_log::worker_log!(
                            self.log,
                            info,
                            "workhorse.worker.resumed",
                            "Worker resumed remotely",
                            workhorse.worker.id = %self.worker_id,
                            workhorse.worker.queues = [queues] &self.options.queues
                        );
                    }
                }
            }
            Err(error) => {
                // The worker keeps its last pause state, and the event never carries the error.
                // A subscriber that panics must not reach the worker on this path (SM-1696).
                crate::stdout_log::worker_log!(
                    self.log,
                    info,
                    "workhorse.worker.registration_failed",
                    "Worker registration failed",
                    workhorse.worker.id = %self.worker_id,
                    workhorse.worker.queues = [queues] &self.options.queues,
                    error.type = %error.type_name()
                );
                self.report_registration_error(&error);
            }
        }
    }

    /// Writes `workhorse.worker.registered` after the first registration of the run, and when the
    /// active slots, the draining state, or the pause state changed since the last event. An
    /// unchanged refresh writes nothing (`Worker.refreshRegistration` in TypeScript).
    fn log_registration(&self, paused: bool) {
        let state =
            (self.active.load(Ordering::SeqCst), self.draining.load(Ordering::SeqCst), paused);
        if lock(&self.logged_registration).replace(state) == Some(state) {
            return;
        }
        let (active, draining, paused) = state;
        crate::stdout_log::worker_log!(
            self.log,
            debug,
            "workhorse.worker.registered",
            "Worker registration changed",
            workhorse.worker.id = %self.worker_id,
            workhorse.worker.queues = [queues] &self.options.queues,
            workhorse.worker.concurrency = self.options.concurrency,
            workhorse.worker.active_slots = active,
            workhorse.worker.draining = draining,
            workhorse.worker.paused = paused
        );
    }

    /// The configured queues as the text of a JSON array. A `tracing` field holds no list value, so
    /// this text is the stable form of the TypeScript `workhorse.worker.queues` array.
    fn log_stop_requested(&self) {
        crate::stdout_log::worker_log!(
            self.log,
            info,
            "workhorse.worker.stop_requested",
            "Worker stop requested",
            workhorse.worker.id = %self.worker_id,
            workhorse.worker.queues = [queues] &self.options.queues,
            workhorse.worker.active_slots = self.active.load(Ordering::SeqCst)
        );
    }

    fn log_stopped(&self) {
        crate::stdout_log::worker_log!(
            self.log,
            info,
            "workhorse.worker.stopped",
            "Worker stopped",
            workhorse.worker.id = %self.worker_id,
            workhorse.worker.queues = [queues] &self.options.queues,
            workhorse.worker.active_slots = self.active.load(Ordering::SeqCst)
        );
    }

    fn report_registration_error(&self, error: &Error) {
        match &self.options.on_registration_error {
            Some(hook) => {
                call_reporter(
                    &self.log,
                    "registration_error",
                    &self.worker_id,
                    &self.registration_reporter,
                    || hook(error),
                );
            }
            None => {
                crate::stdout_log::worker_log!(
                    self.log,
                    warn,
                    _,
                    "worker registration failed",
                    error.type = %error.type_name(),
                    workhorse.worker.id = %self.worker_id
                )
            }
        }
    }

    async fn register(&self) -> Result<bool, Error> {
        let options = &self.options;
        let instance = *lock(&self.instance);
        let pid = i32::try_from(std::process::id()).unwrap_or(i32::MAX);
        let concurrency = options.concurrency as i32;
        let lease = millis_i32(options.lease_duration);
        let heartbeat = millis_i32(self.heartbeat_interval);
        let poll = millis_i32(self.poll_interval);
        let maintenance = millis_i32(options.maintenance_interval);
        let routine = millis_i32(options.maintenance_routine_interval);
        let registry = millis_i32(options.registry_interval);
        let active = i32::try_from(self.active.load(Ordering::SeqCst)).unwrap_or(i32::MAX);
        let draining = self.draining.load(Ordering::SeqCst);
        let rows = self
            .statements()
            .rows(
                sql::REGISTER_WORKER_V2,
                &[
                    &self.worker_id,
                    &instance,
                    &self.hostname,
                    &pid,
                    &options.queues,
                    &options.schedule_namespaces,
                    &concurrency,
                    &lease,
                    &heartbeat,
                    &poll,
                    &maintenance,
                    &routine,
                    &registry,
                    &active,
                    &draining,
                    &sql::CLIENT_PROTOCOL_VERSION,
                    &"rust",
                    &env!("CARGO_PKG_VERSION"),
                    &options.worker_name,
                ],
            )
            .await?;
        let invalid =
            || Error::invalid("PostgreSQL returned an invalid worker registration result");
        let [row] = rows.as_slice() else { return Err(invalid()) };
        row.try_get::<_, Option<bool>>("paused").ok().flatten().ok_or_else(invalid)
    }

    /// Offers maintenance on the cadence until `stop`. The first tick is at once, so the first pass
    /// is the startup pass. A failed pass ends the loop and records its error in `failure`, so the
    /// run ends (ADR 0078 rule 4). A phase error that `tick_v1` reports in a row does not fail the pass.
    async fn maintenance_loop(self: Arc<Self>, stop: StopToken, failure: MaintenanceFailure) {
        let mut interval = tokio::time::interval(self.options.maintenance_interval);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                () = stop.cancelled() => return,
                _ = interval.tick() => {}
            }
            tokio::select! {
                () = stop.cancelled() => return,
                result = self.run_maintenance() => if let Err(error) = result {
                    crate::stdout_log::worker_log!(
                        self.log,
                        error,
                        _,
                        "maintenance failed; the worker stops",
                        error.type = %error.type_name(),
                        workhorse.worker.id = %self.worker_id
                    );
                    *lock(&failure.error) = Some(error);
                    failure.failed.cancel();
                    return;
                },
            }
        }
    }

    /// Awaits `statement`, one maintenance pass or one claim statement. If it still runs after
    /// `shutdown_grace_period`, this logs `workhorse.worker.statement_slow` once with the measured
    /// wait and keeps waiting. The warning does not change the statement, a drop of the future
    /// drops the timer, and a zero grace starts no timer.
    async fn warn_when_slow<T>(&self, kind: &'static str, statement: impl Future<Output = T>) -> T {
        let budget = self.options.shutdown_grace_period;
        if budget.is_zero() {
            return statement.await;
        }
        let mut statement = std::pin::pin!(statement);
        let started = Instant::now();
        tokio::select! {
            biased;
            output = &mut statement => return output,
            () = tokio::time::sleep(budget) => {}
        }
        let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        // A subscriber that panics must not fail the statement.
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            crate::stdout_log::worker_log!(
                self.log,
                warn,
                "workhorse.worker.statement_slow",
                "Worker statement is still waiting after the stop budget",
                workhorse.worker.id = %self.worker_id,
                workhorse.worker.statement = kind,
                workhorse.worker.elapsed_ms = elapsed
            );
        }));
        statement.await
    }

    /// Runs one maintenance pass, and warns once if it outlives the stop budget.
    async fn run_maintenance(&self) -> Result<(), Error> {
        self.warn_when_slow("maintenance", self.maintenance_pass()).await
    }

    /// Promotes and recovers tasks, runs due routines, and fires due schedules.
    async fn maintenance_pass(&self) -> Result<(), Error> {
        let pass_start = Instant::now();
        let last_tick = *lock(&self.last_tick);
        let last_routine = *lock(&self.last_routine);
        let routines_due = last_routine
            .is_none_or(|last| pass_start >= last + self.options.maintenance_routine_interval);
        self.record_drift("tick", pass_start, last_tick, self.options.maintenance_interval);
        if routines_due {
            self.record_drift(
                "background_routines",
                pass_start,
                last_routine,
                self.options.maintenance_routine_interval,
            );
        }
        let rows = self.statements().rows(sql::TICK_V1, &[&PROMOTE_LIMIT, &RECOVER_LIMIT]).await?;
        if rows.is_empty() {
            return Err(Error::invalid("PostgreSQL returned an invalid maintenance result"));
        }
        for row in &rows {
            self.record_maintenance("tick", row)?;
            self.log_maintenance("tick", row)?;
            if row.try_get::<_, Option<bool>>("skipped_lock")?.unwrap_or(false) {
                continue;
            }
            // `log_maintenance` records a failed phase as `workhorse.maintenance.completed`, without
            // the error text, which a log record must never carry.
            let phase: String = row.try_get::<_, Option<String>>("phase")?.unwrap_or_default();
            if phase != "recover" {
                continue;
            }
            let expired = row.try_get::<_, Option<i32>>("expired_leases")?.unwrap_or(0);
            if expired > 0 {
                self.metrics.add(Counter::LeasesExpired, f64::from(expired), &[]);
            }
            let retried = row.try_get::<_, Option<i32>>("retried")?.unwrap_or(0);
            let dimensions =
                row.try_get::<_, Option<Value>>("retry_dimensions")?.unwrap_or(Value::Null);
            for (queue, task_type, count) in recovery_retries(retried, &dimensions) {
                self.metrics.add(
                    Counter::Retried,
                    count as f64,
                    &[
                        ("workhorse.queue.name", Attribute::Text(&queue)),
                        ("workhorse.task.type", Attribute::Text(&task_type)),
                    ],
                );
            }
            let recovered = row.try_get::<_, Option<i32>>("rows_affected")?.unwrap_or(0);
            if recovered > 0 {
                crate::stdout_log::worker_log!(
                    self.log,
                    info,
                    "workhorse.leases.recovered",
                    "Expired leases recovered",
                    workhorse.recovery.rows_affected = recovered,
                    workhorse.recovery.expired_leases = expired,
                    workhorse.recovery.retried = retried
                );
            }
        }
        if routines_due {
            *lock(&self.last_routine) = Some(pass_start);
            let rows = self.statements().rows(sql::RUN_MAINTENANCE_V1, &[&DatabaseNow]).await?;
            for row in &rows {
                self.record_maintenance("background_routines", row)?;
                self.log_maintenance("background_routines", row)?;
            }
        }
        *lock(&self.last_tick) = Some(pass_start);
        if !self.options.schedule_namespaces.is_empty() {
            let catchup = self.options.schedule_catchup_limit;
            let interval =
                i64::try_from(self.options.maintenance_interval.as_millis()).unwrap_or(i64::MAX);
            let fired = self
                .statements()
                .rows(
                    sql::FIRE_DUE_SCHEDULES_V2,
                    &[
                        &self.options.schedule_namespaces,
                        &None::<DateTime<Utc>>,
                        &catchup,
                        &interval,
                    ],
                )
                .await?;
            // The lag reads the clock once, after the statement returns, as in Python, Ruby, and
            // .NET.
            let now = Utc::now();
            for row in &fired {
                let namespace: Option<String> = row.try_get("namespace")?;
                let name: Option<String> = row.try_get("schedule_name")?;
                let (namespace, name) = (namespace.unwrap_or_default(), name.unwrap_or_default());
                match row.try_get::<_, Option<Uuid>>("task_id")? {
                    Some(task_id) => {
                        let occurrence: Option<DateTime<Utc>> = row.try_get("occurrence_at")?;
                        if let Some(occurrence) = occurrence {
                            self.record_schedule_fired(&namespace, &name, occurrence, now);
                        }
                        crate::stdout_log::worker_log!(
                            self.log,
                            info,
                            "workhorse.schedule.fired",
                            "Recurring schedule fired",
                            workhorse.schedule.namespace = %namespace,
                            workhorse.schedule.name = %name,
                            workhorse.task.id = %task_id
                        );
                    }
                    None => crate::stdout_log::worker_log!(
                        self.log,
                        debug,
                        "workhorse.schedule.fire_replayed",
                        "Recurring schedule occurrence replayed",
                        workhorse.schedule.namespace = %namespace,
                        workhorse.schedule.name = %name
                    ),
                }
            }
        }
        Ok(())
    }

    /// Records one phase result of `tick_v1` or `run_maintenance_v1` in the maintenance metrics:
    /// one run, its rows, its SQL-reported duration, and one error if the phase returned one. A
    /// tick phase has the loop `tick`. A routine phase has `background_routines`, or
    /// `statistics_rollup` for a `stat_` phase, as `recordMaintenance` in
    /// `typescript/core/src/worker.ts` labels it.
    fn record_maintenance(
        &self,
        operation: &'static str,
        row: &tokio_postgres::Row,
    ) -> Result<(), Error> {
        let phase = row.try_get::<_, Option<String>>("phase")?.unwrap_or_default();
        let rows_affected = row.try_get::<_, Option<i32>>("rows_affected")?.unwrap_or(0);
        let duration = row.try_get::<_, Option<i32>>("duration_ms")?.unwrap_or(0);
        let skipped_lock = row.try_get::<_, Option<bool>>("skipped_lock")?.unwrap_or(false);
        let failed = row.try_get::<_, Option<Value>>("error")?.is_some();
        let maintenance_loop = match operation {
            "tick" => "tick",
            _ if phase.starts_with("stat_") => "statistics_rollup",
            _ => "background_routines",
        };
        let attributes = [
            ("workhorse.maintenance.loop", Attribute::Text(maintenance_loop)),
            ("workhorse.maintenance.phase", Attribute::Text(&phase)),
            ("workhorse.maintenance.skipped_lock", Attribute::Bool(skipped_lock)),
        ];
        self.metrics.add(Counter::MaintenanceRuns, 1.0, &attributes);
        self.metrics.add(Counter::MaintenanceRows, f64::from(rows_affected.max(0)), &attributes);
        self.metrics.record(Histogram::MaintenanceDuration, f64::from(duration), &attributes);
        if failed {
            self.metrics.add(Counter::MaintenanceErrors, 1.0, &attributes);
        }
        Ok(())
    }

    /// Records the delay of `maintenance_loop` beyond its cadence: the time since the start of its
    /// last pass, minus the cadence. A loop without an earlier pass records nothing. The worker runs
    /// the tick on each pass, also on each `run_once` call. The other SDKs run a loop only when it
    /// is due, so a pass before the cadence records nothing here either.
    fn record_drift(
        &self,
        maintenance_loop: &'static str,
        pass_start: Instant,
        last: Option<Instant>,
        cadence: Duration,
    ) {
        let Some(last) = last else { return };
        let elapsed = pass_start.saturating_duration_since(last);
        if elapsed < cadence {
            return;
        }
        let drift = elapsed - cadence;
        self.metrics.record(
            Histogram::MaintenanceDrift,
            drift.as_secs_f64() * 1_000.0,
            &[("workhorse.maintenance.loop", Attribute::Text(maintenance_loop))],
        );
    }

    /// Counts one occurrence that fired with a new task ID, and records its lag: the time from the
    /// planned occurrence to `now`, never below zero, in seconds.
    fn record_schedule_fired(
        &self,
        namespace: &str,
        name: &str,
        occurrence: DateTime<Utc>,
        now: DateTime<Utc>,
    ) {
        let attributes = [
            ("workhorse.schedule.namespace", Attribute::Text(namespace)),
            ("workhorse.schedule.name", Attribute::Text(name)),
        ];
        self.metrics.add(Counter::SchedulesFired, 1.0, &attributes);
        let lag = (now - occurrence).to_std().unwrap_or_default();
        self.metrics.record(Histogram::ScheduleLag, lag.as_secs_f64(), &attributes);
    }

    /// Writes `workhorse.maintenance.completed` for a maintenance phase that changed rows or
    /// returned an error. A no-op and a skipped lock without an error write nothing.
    fn log_maintenance(
        &self,
        operation: &'static str,
        row: &tokio_postgres::Row,
    ) -> Result<(), Error> {
        let rows_affected = row.try_get::<_, Option<i32>>("rows_affected")?.unwrap_or(0);
        let failed = row.try_get::<_, Option<Value>>("error")?.is_some();
        if rows_affected == 0 && !failed {
            return Ok(());
        }
        let phase = row.try_get::<_, Option<String>>("phase")?.unwrap_or_default();
        let skipped_lock = row.try_get::<_, Option<bool>>("skipped_lock")?.unwrap_or(false);
        crate::stdout_log::worker_log!(
            self.log,
            info,
            "workhorse.maintenance.completed",
            "Maintenance phase completed",
            workhorse.maintenance.operation = operation,
            workhorse.maintenance.phase = %phase,
            workhorse.maintenance.rows_affected = rows_affected,
            workhorse.maintenance.skipped_lock = skipped_lock
        );
        Ok(())
    }

    /// Claims up to `limit` tasks round-robin across the queues, and at most `fast_limit` of them
    /// from fast-tier queues (ADR 0076, rule 13).
    ///
    /// Tasks claimed before an error are returned with it, so the caller still owns them.
    async fn claim(&self, limit: usize, fast_limit: usize) -> (Vec<ClaimedTask>, Option<Error>) {
        self.claim_asking(limit, fast_limit, &|_| {}).await
    }

    /// Claims as [`Inner::claim`] does, and calls `asked` with the index of each queue it asks
    /// when it sends that queue's claim (ADR 0076, rule 17).
    async fn claim_asking(
        &self,
        limit: usize,
        fast_limit: usize,
        asked: &(dyn Fn(usize) + Sync),
    ) -> (Vec<ClaimedTask>, Option<Error>) {
        // The claim keeps the gate of the run that started it.
        let Some(gate) = self.run_gate() else { return (Vec::new(), None) };
        let queues = &self.options.queues;
        let mut tasks = Vec::new();
        let lease = millis_i32(self.options.lease_duration);
        for _ in 0..queues.len() {
            let remaining = limit - tasks.len();
            // A claim that the gate closed during returns what it already leased. Each statement
            // also reads the gate again after its checkout.
            if remaining == 0 || !gate.is_open() {
                break;
            }
            let index = self.next_queue.fetch_add(1, Ordering::SeqCst) % queues.len();
            let queue = &queues[index];
            let probed_at = Instant::now();
            asked(index);
            let fast_remaining = fast_limit.saturating_sub(tasks.len());
            let claimed =
                self.claim_queue(&gate, queue, remaining, fast_remaining, lease, probed_at).await;
            let (rows, fast_tier, sent_at) = match claimed {
                Ok(Some(claimed)) => claimed,
                // The gate closed while the claim waited for its connection. That is no failure.
                Ok(None) => break,
                Err(error) => return (tasks, Some(error)),
            };
            let claimed =
                self.claimed_tasks(&rows, queue, probed_at, sent_at, fast_tier, &mut tasks);
            if let Err(error) = claimed {
                return (tasks, Some(error));
            }
        }
        (tasks, None)
    }

    /// Converts the claimed rows of one claim statement, and records the claim's metrics. The
    /// claim duration starts at `probed_at`, and the lease of each task starts at `sent_at`.
    fn claimed_tasks(
        &self,
        rows: &[tokio_postgres::Row],
        queue: &str,
        probed_at: Instant,
        sent_at: Instant,
        fast_tier: bool,
        tasks: &mut Vec<ClaimedTask>,
    ) -> Result<(), Error> {
        let result = if rows.is_empty() { "empty" } else { "claimed" };
        self.metrics.record(
            Histogram::ClaimDuration,
            probed_at.elapsed().as_secs_f64() * 1000.0,
            &[
                ("workhorse.queue.name", Attribute::Text(queue)),
                ("workhorse.claim.result", Attribute::Text(result)),
            ],
        );
        for row in rows {
            let mut task = claimed_task(row, queue, sent_at)?;
            task.fast_tier = fast_tier;
            crate::stdout_log::worker_log!(
                self.log,
                debug,
                "workhorse.task.claimed",
                "Task claimed",
                workhorse.task.id = %task.id,
                workhorse.task.type = %task.task_type,
                workhorse.task.attempt = task.attempt,
                workhorse.queue.name = %queue,
                workhorse.worker.id = %self.worker_id
            );
            self.metrics.add(
                Counter::Claimed,
                1.0,
                &[
                    ("workhorse.queue.name", Attribute::Text(queue)),
                    ("workhorse.task.type", Attribute::Text(&task.task_type)),
                ],
            );
            tasks.push(task);
        }
        Ok(())
    }

    /// Records which tier answered a claim of `queue` probed at `probed_at`.
    fn record_tier(&self, queue: &str, fast_tier: bool, probed_at: Instant) {
        if fast_tier {
            lock(&self.full_tier_until).remove(queue);
            lock(&self.fast_tier_queues).insert(queue.into());
        } else {
            lock(&self.full_tier_until).insert(queue.into(), probed_at + TIER_PROBE_INTERVAL);
            lock(&self.fast_tier_queues).remove(queue);
        }
    }

    /// Returns `statement`, and records it for the tests.
    fn claim_statement(&self, statement: &'static str) -> &'static str {
        #[cfg(test)]
        lock(&self.claim_statements).push(statement);
        statement
    }

    /// Whether every queue answered its last claim on the fast tier.
    fn tiers_known(&self) -> bool {
        let fast = lock(&self.fast_tier_queues);
        self.options.queues.iter().all(|queue| fast.contains(queue))
    }

    /// Claims one queue through the fast-tier path, or through `claim_many` when the queue is
    /// full-tier, and reports which path answered and when the claim statement went out. Returns
    /// `None` when the claim gate closed before a claim statement went out. `probed_at` is the
    /// instant that the 30 s probe interval of the queue counts from.
    ///
    /// The fast claim is `complete_many_and_claim` with no completions, and claims at most
    /// `fast_limit`. Before it sends a fast claim to a queue of unknown tier, the worker reads the
    /// tier. A full-tier answer makes the worker claim that queue through `claim_many` until the
    /// next probe. Thus a full-tier queue never receives the fast claim, which PostgreSQL rejects
    /// with an error that it writes to its log. A queue that moved to the full tier after the read
    /// still rejects the fast claim, and the worker then marks it full-tier.
    ///
    /// Both claims use the task types and versions of [`Inner::claim_filter`], so they take no
    /// task that this worker has no handler for.
    async fn claim_queue(
        &self,
        gate: &RunGate,
        queue: &str,
        limit: usize,
        fast_limit: usize,
        lease: i32,
        probed_at: Instant,
    ) -> Result<Option<(Vec<tokio_postgres::Row>, bool, Instant)>, Error> {
        let allowed = || gate.permit();
        let mut probe_due =
            lock(&self.full_tier_until).get(queue).is_none_or(|until| probed_at >= *until);
        if probe_due && !lock(&self.fast_tier_queues).contains(queue) {
            let gated = self.statements().gated(&allowed);
            let read = self
                .warn_when_slow(
                    "claim",
                    gated.rows(self.claim_statement(sql::QUEUE_TIER), &[&queue]),
                )
                .await;
            #[cfg(test)]
            {
                let delay = *lock(&self.tier_read_delay);
                if let Some(delay) = delay {
                    tokio::time::sleep(delay).await;
                }
            }
            if gated.refused() {
                return Ok(None);
            }
            // A queue without a `queue_control` row is full-tier.
            let fast_tier = match read?.first() {
                Some(row) => row.try_get::<_, &str>("tier")? == "fast",
                None => false,
            };
            if !fast_tier {
                self.record_tier(queue, false, probed_at);
                probe_due = false;
            } else if fast_limit == 0 {
                self.record_tier(queue, true, probed_at);
                return Ok(Some((Vec::new(), true, probed_at)));
            }
        }
        if probe_due && fast_limit == 0 {
            return Ok(Some((Vec::new(), true, probed_at)));
        }
        // The lease of a claimed task starts at its claim, not at the tier read. Thus a slow read
        // cannot make a task that the claim just leased look expired.
        let filter = self.claim_filter();
        let mut sent_at = Instant::now();
        if probe_due {
            let gated = self.statements().gated(&allowed);
            let claimed = self
                .warn_when_slow(
                    "claim",
                    self.send_completions(
                        &gated,
                        (queue, &[], &[], &[], &filter),
                        limit.min(fast_limit),
                    ),
                )
                .await
                .map_err(Error::translate_fast_tier);
            if gated.refused() {
                return Ok(None);
            }
            match claimed {
                Ok(rows) => {
                    self.record_tier(queue, true, probed_at);
                    // A claim that finds nothing still returns one row, with every claim column
                    // null.
                    let mut claimed = Vec::with_capacity(rows.len());
                    for row in rows {
                        if row.try_get::<_, Option<Uuid>>("task_id")?.is_some() {
                            claimed.push(row);
                        }
                    }
                    return Ok(Some((claimed, true, sent_at)));
                }
                Err(Error::FastTierUnsupported { .. }) => {
                    self.record_tier(queue, false, probed_at);
                    sent_at = Instant::now();
                }
                Err(error) => return Err(error),
            }
        }
        let limit = limit as i32;
        let gated = self.statements().gated(&allowed);
        let rows = self
            .warn_when_slow(
                "claim",
                gated.rows(
                    self.claim_statement(filter.statement(sql::CLAIM_MANY_V2, sql::CLAIM_MANY_V3)),
                    &filter.parameters(&[&queue, &self.worker_id, &limit, &lease]),
                ),
            )
            .await;
        if gated.refused() {
            return Ok(None);
        }
        Ok(Some((rows?, false, sent_at)))
    }
}

fn claimed_task(
    row: &tokio_postgres::Row,
    queue: &str,
    claim_sent_at: Instant,
) -> Result<ClaimedTask, Error> {
    let execution_timeout: Option<i64> = row.try_get("execution_timeout_ms")?;
    Ok(ClaimedTask {
        id: row.try_get("task_id")?,
        task_type: row.try_get("task_type")?,
        queue: queue.into(),
        priority: row.try_get("priority")?,
        payload: row.try_get("payload")?,
        contract_version: row.try_get("contract_version")?,
        result_max_bytes: row.try_get("result_max_bytes")?,
        redact_error_details: row
            .try_get::<_, Option<bool>>("redact_error_details")?
            .unwrap_or(false),
        trace_context: row.try_get("trace_context")?,
        attempt: row.try_get("attempt")?,
        max_attempts: row.try_get("max_attempts")?,
        retry_policy: row.try_get::<_, Option<Value>>("retry_policy")?.unwrap_or(Value::Null),
        deadline_at: row.try_get("deadline_at")?,
        execution_timeout: execution_timeout.map(|ms| Duration::from_millis(ms.max(0) as u64)),
        attempt_timeout_at: row.try_get("attempt_timeout_at")?,
        fence_token: row.try_get("fence_token")?,
        lease_expires_at: row.try_get("lease_expires_at")?,
        claim_sent_at,
        fast_tier: false,
    })
}

/// The `workhorse.tasks.retried` additions for one recovery result: one for each entry of
/// `retry_dimensions`, by queue and task type, and `unknown` for both when `retried` is larger than
/// the list. A missing queue or task type is `unknown`. Every SDK counts recovery retries this way.
fn recovery_retries(retried: i32, dimensions: &Value) -> Vec<(String, String, u64)> {
    let listed = dimensions.as_array().map_or(&[][..], Vec::as_slice);
    let text = |dimension: &Value, key: &str| {
        dimension.get(key).and_then(Value::as_str).unwrap_or("unknown").to_owned()
    };
    let mut retries: Vec<_> = listed
        .iter()
        .map(|dimension| (text(dimension, "queue"), text(dimension, "type"), 1))
        .collect();
    let unlisted = u64::try_from(retried).unwrap_or(0).saturating_sub(listed.len() as u64);
    if unlisted > 0 {
        retries.push(("unknown".to_owned(), "unknown".to_owned(), unlisted));
    }
    retries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unavailable_random_source_refuses_the_worker_id() {
        let error = worker_uuid(|_| Err(getrandom::Error::UNSUPPORTED)).unwrap_err();
        assert!(
            matches!(error, Error::InvalidArgument(message) if message == "worker ID could not be generated")
        );
    }

    /// `docs/architecture/schema-and-protocol.md` and `tests/worker_postgres.rs` state these two
    /// values. A change to a window must change them in the same commit.
    #[test]
    fn the_shutdown_windows_keep_their_documented_lengths() {
        assert_eq!(UNWIND_WINDOW, Duration::from_millis(250));
        assert_eq!(CLEANUP_WINDOW, Duration::from_secs(1));
    }

    fn pool(max_size: usize) -> deadpool_postgres::Pool {
        let mut config = deadpool_postgres::Config::new();
        config.dbname = Some("unused".into());
        config.pool = Some(deadpool_postgres::PoolConfig::new(max_size));
        config.create_pool(Some(deadpool_postgres::Runtime::Tokio1), tokio_postgres::NoTls).unwrap()
    }

    /// A server that accepts connections and never answers. It reports each connection it accepts.
    pub(in crate::worker) fn silent_server() -> (u16, tokio::sync::mpsc::UnboundedReceiver<()>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (accepted, receiver) = tokio::sync::mpsc::unbounded_channel();
        std::thread::spawn(move || {
            let mut held = Vec::new();
            for stream in listener.incoming() {
                held.push(stream);
                let _ = accepted.send(());
            }
        });
        (port, receiver)
    }

    /// A pool whose server accepts connections and never answers, so every borrow waits.
    pub(in crate::worker) fn silent_pool_on(port: u16) -> deadpool_postgres::Pool {
        let mut config = deadpool_postgres::Config::new();
        config.host = Some("127.0.0.1".into());
        config.port = Some(port);
        config.user = Some("unused".into());
        config.dbname = Some("unused".into());
        config.pool = Some(deadpool_postgres::PoolConfig::new(4));
        config.create_pool(Some(deadpool_postgres::Runtime::Tokio1), tokio_postgres::NoTls).unwrap()
    }

    /// Opens a scope for a registered worker, whose teardown then waits to deregister.
    async fn registered_scope(worker: &Worker) -> RunScope {
        let permit = Arc::clone(&worker.0.run_permit).acquire_owned().await.unwrap();
        worker.0.registered.store(true, Ordering::SeqCst);
        RunScope::new(&worker.0, permit)
    }

    /// A tracing writer that keeps every line in memory.
    #[derive(Clone, Default)]
    pub(in crate::worker) struct CapturedLog(Arc<Mutex<Vec<u8>>>);

    impl std::io::Write for CapturedLog {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            lock(&self.0).extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl CapturedLog {
        pub(in crate::worker) fn text(&self) -> String {
            String::from_utf8_lossy(&lock(&self.0)).into_owned()
        }

        /// Writes every record of this thread, at each level, into this buffer while the guard
        /// lives.
        pub(in crate::worker) fn install(&self) -> tracing::subscriber::DefaultGuard {
            let log = self.clone();
            let subscriber = tracing_subscriber::fmt()
                .with_max_level(tracing::Level::TRACE)
                .with_ansi(false)
                .with_writer(move || log.clone())
                .finish();
            tracing::subscriber::set_default(subscriber)
        }
    }

    /// SM-1696: a panic of `on_registration_error` never reaches the worker, and the worker logs
    /// it at most once in each interval.
    #[tokio::test]
    async fn a_panicking_registration_reporter_is_isolated_and_bounded() {
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        let calls = Arc::new(AtomicUsize::new(0));
        let options = WorkerOptions {
            on_registration_error: Some(Arc::new({
                let calls = Arc::clone(&calls);
                move |_: &Error| {
                    calls.fetch_add(1, Ordering::SeqCst);
                    panic!("alert client is offline");
                }
            })),
            ..WorkerOptions::default()
        };
        let worker = Worker::new(silent_pool_on(port), options).unwrap();
        let log = CapturedLog::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer({
                let log = log.clone();
                move || log.clone()
            })
            .finish();
        let _default = tracing::subscriber::set_default(subscriber);

        for _ in 0..3 {
            worker.0.refresh_registration().await;
        }

        assert_eq!(calls.load(Ordering::SeqCst), 3);
        assert!(!worker.0.registered.load(Ordering::SeqCst));
        let text = log.text();
        assert_eq!(
            text.matches("Workhorse worker registration_error reporter failed").count(),
            1,
            "{text}"
        );
        // SM-1726: the report is the catalogued event with the callback and the error type. It
        // never carries the panic payload, because that payload can hold an error message.
        for field in [
            "ERROR",
            "event.name=\"workhorse.worker.reporter_failed\"",
            "workhorse.worker.reporter=\"registration_error\"",
            "error.type=\"panic\"",
        ] {
            assert!(text.contains(field), "{field} in {text}");
        }
        assert!(text.contains(&format!("workhorse.worker.id={}", worker.0.worker_id)), "{text}");
        assert!(!text.contains("alert client is offline"), "{text}");

        // After the interval, the next report states the failures that the worker did not log.
        lock(&worker.0.registration_reporter).reported_at =
            Instant::now().checked_sub(REPORTER_FAILURE_REPORT_INTERVAL);
        worker.0.refresh_registration().await;
        let text = log.text();
        assert!(text.contains("reporter failed after 2 unreported failures"), "{text}");
    }

    /// [reporter severity] ADR 0131 section 4.3: with `WORKHORSE_LOG_LEVEL=warn` and no subscriber,
    /// `workhorse.worker.reporter_failed` goes to standard output at WARN 13. Its body names the
    /// callback with the shared `workhorse.worker.reporter` value (section 6, item 5).
    #[tokio::test]
    async fn a_failed_reporter_writes_a_warn_record_without_a_subscriber() {
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        let options = WorkerOptions {
            on_registration_error: Some(Arc::new(|_: &Error| panic!("alert client is offline"))),
            ..WorkerOptions::default()
        };
        let (log, captured) = crate::stdout_log::testing::capture(Some(13));
        let worker = Worker::with_log(silent_pool_on(port), options, Ok(log)).unwrap();

        worker.0.refresh_registration().await;

        // `workhorse.worker.registration_failed` is an info record, below the threshold.
        let records = captured.records();
        assert_eq!(records.len(), 1, "{records:?}");
        let record = &records[0];
        assert_eq!(record["eventName"], "workhorse.worker.reporter_failed");
        assert_eq!(record["severityText"], "WARN");
        assert_eq!(record["severityNumber"], 13);
        assert_eq!(record["body"], "Workhorse worker registration_error reporter failed");
        assert_eq!(
            record["attributes"],
            serde_json::json!({
                "error.type": "panic",
                "workhorse.worker.id": worker.0.worker_id,
                "workhorse.worker.reporter": "registration_error",
            })
        );
    }

    /// [invalid level] Each invalid value of `protocol/log-format/environment.json` stops the
    /// constructor with `Error::InvalidArgument` and the shared message, also while a `tracing`
    /// subscriber is current. `Worker::new` gives `with_log` the sink of the process environment.
    #[test]
    fn an_invalid_log_level_stops_the_constructor() {
        let path =
            format!("{}/../protocol/log-format/environment.json", env!("CARGO_MANIFEST_DIR"));
        let environment: Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let mut checked = 0;
        for case in environment["levels"].as_array().unwrap() {
            let Some(message) = case["error"].as_str() else { continue };
            let value = std::ffi::OsStr::new(case["value"].as_str().unwrap());
            for subscriber in [false, true] {
                let _guard = subscriber
                    .then(|| tracing::subscriber::set_default(tracing_subscriber::fmt().finish()));
                let error = Worker::with_log(
                    pool(4),
                    WorkerOptions::default(),
                    WorkerLog::from_values(Some(value), None),
                )
                .unwrap_err();
                assert!(
                    matches!(&error, Error::InvalidArgument(text) if text == message),
                    "{}: {error:?}",
                    case["id"]
                );
            }
            checked += 1;
        }
        assert!(checked >= 8, "only {checked} invalid levels ran");
        let valid = Worker::with_log(
            pool(4),
            WorkerOptions::default(),
            WorkerLog::from_values(Some(std::ffi::OsStr::new("OFF")), None),
        );
        assert!(valid.is_ok());
    }

    /// A tracing writer that panics on each write.
    struct PanickingWriter;

    impl std::io::Write for PanickingWriter {
        fn write(&mut self, _bytes: &[u8]) -> std::io::Result<usize> {
            panic!("log writer failed");
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// SM-1696: a tracing subscriber that panics while the worker reports a reporter panic does
    /// not reach the worker either.
    #[tokio::test]
    async fn a_panicking_subscriber_does_not_reach_the_worker() {
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        let options = WorkerOptions {
            on_registration_error: Some(Arc::new(|_: &Error| panic!("alert client is offline"))),
            ..WorkerOptions::default()
        };
        let worker = Worker::new(silent_pool_on(port), options).unwrap();
        let subscriber = tracing_subscriber::fmt().with_writer(|| PanickingWriter).finish();
        let _default = tracing::subscriber::set_default(subscriber);

        worker.0.refresh_registration().await;

        assert!(lock(&worker.0.registration_reporter).reported_at.is_some());
    }

    /// A panic payload that panics again when it drops.
    struct PanickingPayload;

    impl Drop for PanickingPayload {
        fn drop(&mut self) {
            panic!("payload drop failed");
        }
    }

    /// SM-1696: a reporter panic whose payload panics when it drops does not reach the worker,
    /// also when the worker does not log the failure.
    #[tokio::test]
    async fn a_panic_payload_that_panics_on_drop_does_not_reach_the_worker() {
        let closed = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = closed.local_addr().unwrap().port();
        drop(closed);
        let options = WorkerOptions {
            on_registration_error: Some(Arc::new(|_: &Error| {
                std::panic::panic_any(PanickingPayload);
            })),
            ..WorkerOptions::default()
        };
        let worker = Worker::new(silent_pool_on(port), options).unwrap();
        let log = CapturedLog::default();
        let subscriber = tracing_subscriber::fmt()
            .with_writer({
                let log = log.clone();
                move || log.clone()
            })
            .finish();
        let _default = tracing::subscriber::set_default(subscriber);

        // The first failure is logged, and the second is not.
        worker.0.refresh_registration().await;
        worker.0.refresh_registration().await;

        let text = log.text();
        assert_eq!(text.matches("reporter failed").count(), 1, "{text}");
        assert!(text.contains("error.type=\"panic\""), "{text}");
        assert_eq!(lock(&worker.0.registration_reporter).suppressed, 1);
    }

    const ACCEPTED: Duration = Duration::from_secs(5);

    /// Whether the next run of `worker` could take the run permit within a short wait.
    async fn next_run_starts(worker: &Worker) -> bool {
        let acquire = worker.0.run_permit.acquire();
        tokio::time::timeout(Duration::from_millis(100), acquire).await.is_ok()
    }

    /// SM-1028: a run dropped while it deregisters keeps that obligation and the run permit.
    #[tokio::test]
    async fn a_cancelled_close_finishes_its_teardown_before_the_next_run() {
        let (port, mut accepted) = silent_server();
        let worker = Worker::new(silent_pool_on(port), WorkerOptions::default()).unwrap();
        let closing = tokio::spawn(registered_scope(&worker).await.close(None));
        // Deregistration is the only step here that connects, so `close` is inside it.
        let deregistering = tokio::time::timeout(ACCEPTED, accepted.recv()).await;
        assert!(deregistering.unwrap().is_some(), "close never began to deregister");
        closing.abort();
        assert!(closing.await.unwrap_err().is_cancelled());
        assert!(
            !next_run_starts(&worker).await,
            "the next run could start before the dropped run deregistered"
        );
    }

    /// SM-1028: a scope dropped where no runtime is current tears down on the one it opened on.
    #[test]
    fn a_scope_dropped_outside_its_runtime_still_tears_down() {
        let runtime = tokio::runtime::Runtime::new().unwrap();
        let (port, mut accepted) = silent_server();
        let (worker, scope) = runtime.block_on(async {
            let worker = Worker::new(silent_pool_on(port), WorkerOptions::default()).unwrap();
            let scope = registered_scope(&worker).await;
            (worker, scope)
        });
        drop(scope);
        runtime.block_on(async {
            let deregistering = tokio::time::timeout(ACCEPTED, accepted.recv()).await;
            assert!(deregistering.unwrap().is_some(), "the dropped scope never deregistered");
            assert!(
                !next_run_starts(&worker).await,
                "the dropped scope released its permit before it deregistered"
            );
        });
    }

    /// SM-1028: the connection a heartbeat round is waiting on returns to the pool before the run
    /// ends. The round waits for the heartbeat connection, which the pool never gives.
    #[tokio::test]
    async fn teardown_waits_for_the_heartbeat_round_in_flight() {
        let options = WorkerOptions {
            heartbeat_interval: Some(Duration::from_millis(10)),
            ..Default::default()
        };
        let (port, mut accepted) = silent_server();
        let pool = silent_pool_on(port);
        let worker = Worker::new(pool.clone(), options).unwrap();
        let permit = Arc::clone(&worker.0.run_permit).acquire_owned().await.unwrap();
        let scope = RunScope::new(&worker.0, permit);
        // The run joins the shared connections. The heartbeat connection never becomes present.
        let reserving = tokio::spawn({
            let worker = worker.clone();
            async move { worker.0.reserve_for_test().await }
        });
        let membership = worker.0.register_heartbeat(
            Uuid::new_v4(),
            1,
            tokio::time::Instant::now() + Duration::from_secs(30),
        );
        // The round is in flight once the server holds the connection it waits for.
        tokio::time::timeout(Duration::from_secs(5), accepted.recv())
            .await
            .expect("the heartbeat connection never connected")
            .expect("the heartbeat connection connected");
        // deadpool counts a connection that it still opens as a waiting user.
        let in_use = || {
            let status = pool.status();
            status.size - status.available + status.waiting
        };
        assert_eq!(in_use(), 1, "the pool did not count the connection the round waits for");
        drop(membership);
        drop(scope);
        tokio::time::timeout(Duration::from_secs(5), async {
            while worker.0.run_permit.available_permits() == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the run never ended");
        assert_eq!(
            in_use(),
            0,
            "the run ended while the pool still lent the connection its heartbeat round waited for"
        );
        reserving.abort();
    }

    fn rejects(options: WorkerOptions, message: &str) {
        let error = Worker::new(pool(4), options).unwrap_err();
        assert_eq!(error.to_string(), message);
    }

    #[tokio::test]
    async fn defaults_follow_adr_0072() {
        let worker = Worker::new(pool(4), WorkerOptions::default()).unwrap();
        assert_eq!(worker.0.heartbeat_interval, Duration::from_secs(10));
        assert_eq!(worker.0.poll_interval, POLLING_POLL);
        assert!(worker.worker_id().contains(&format!("-{}-", std::process::id())));
    }

    #[tokio::test]
    async fn the_default_heartbeat_is_at_least_the_smallest_supported_interval() {
        // A third of a 150 ms lease is 50 ms, below the 100 ms that every SDK supports.
        let lease = |millis| WorkerOptions {
            lease_duration: Duration::from_millis(millis),
            ..Default::default()
        };
        let worker = Worker::new(pool(4), lease(150)).unwrap();
        assert_eq!(worker.0.heartbeat_interval, Duration::from_millis(100));
        let worker = Worker::new(pool(4), lease(900)).unwrap();
        assert_eq!(worker.0.heartbeat_interval, Duration::from_millis(300));
        // The floor is not less than the smallest lease, so the default must still be shorter.
        rejects(
            lease(100),
            "worker heartbeat interval must be a whole number of milliseconds greater than zero and shorter than the lease duration",
        );
    }

    #[test]
    fn recovery_counts_the_retries_that_its_dimensions_do_not_list() {
        let dimensions = serde_json::json!([
            { "queue": "emails", "type": "send" },
            { "queue": "emails", "type": "send" },
            { "queue": "reports" }
        ]);
        let entry =
            |queue: &str, task_type: &str, count| (queue.to_owned(), task_type.to_owned(), count);
        assert_eq!(
            recovery_retries(5, &dimensions),
            vec![
                entry("emails", "send", 1),
                entry("emails", "send", 1),
                entry("reports", "unknown", 1),
                entry("unknown", "unknown", 2),
            ],
        );
        // A list that holds every retry, or more, adds no unknown retries.
        assert_eq!(recovery_retries(3, &dimensions).len(), 3);
        assert_eq!(recovery_retries(1, &dimensions).len(), 3);
        assert_eq!(recovery_retries(2, &Value::Null), vec![entry("unknown", "unknown", 2)]);
        assert!(recovery_retries(0, &Value::Null).is_empty());
    }

    // SM-1668 PAR-09 (ADR 0112): register_worker_v2 takes each interval as a PostgreSQL integer,
    // and its check refuses a value below 100 ms. Every SDK accepts 100 through 2147483647 ms.
    #[tokio::test]
    async fn intervals_accept_100_ms_through_the_sql_integer_limit() {
        let limit = Duration::from_millis(i32::MAX as u64);
        for interval in [Duration::from_millis(100), limit] {
            let options = WorkerOptions {
                maintenance_interval: interval,
                maintenance_routine_interval: interval,
                registry_interval: interval,
                ..Default::default()
            };
            assert!(Worker::new(pool(4), options).is_ok(), "{interval:?}");
        }
        type Set = fn(&mut WorkerOptions, Duration);
        let options: [(Set, &str); 3] = [
            (|options, value| options.maintenance_interval = value, "maintenance"),
            (|options, value| options.maintenance_routine_interval = value, "maintenance routine"),
            (|options, value| options.registry_interval = value, "registry"),
        ];
        for (set, name) in options {
            for value in [
                Duration::ZERO,
                Duration::from_millis(1),
                Duration::from_millis(99),
                limit + Duration::from_millis(1),
                Duration::from_micros(100_500),
            ] {
                let mut refused = WorkerOptions::default();
                set(&mut refused, value);
                rejects(
                    refused,
                    &format!(
                        "worker {name} interval must be between 100 and 2147483647 whole milliseconds"
                    ),
                );
            }
        }
    }

    // SM-1778 (ADR 0112): an explicit poll interval takes 1 through 2147483647 whole ms in every
    // SDK. Before, Rust did not check it, so a value near `Duration::MAX` overflowed in the wait.
    #[tokio::test]
    async fn an_explicit_poll_interval_accepts_1_ms_through_the_sql_integer_limit() {
        for poll in [Duration::from_millis(1), MAX_INTERVAL] {
            let options = WorkerOptions { poll_interval: Some(poll), ..Default::default() };
            assert_eq!(Worker::new(pool(4), options).unwrap().0.poll_interval, poll);
        }
        for poll in [
            Duration::ZERO,
            Duration::from_micros(500),
            Duration::from_micros(1_500),
            MAX_INTERVAL + Duration::from_millis(1),
            Duration::MAX,
        ] {
            rejects(WorkerOptions { poll_interval: Some(poll), ..Default::default() }, POLL_RANGE);
        }
    }

    #[tokio::test]
    async fn validation_matches_go() {
        rejects(
            WorkerOptions { queues: vec![String::new()], ..Default::default() },
            "worker queues must contain at least one non-empty queue name",
        );
        rejects(
            WorkerOptions { concurrency: 101, ..Default::default() },
            "worker concurrency must be between 1 and 100",
        );
        rejects(
            WorkerOptions { lease_duration: Duration::from_micros(100_500), ..Default::default() },
            "worker lease duration must be a whole number of milliseconds between 100ms and 24h0m0s",
        );
        rejects(
            WorkerOptions { heartbeat_interval: Some(DEFAULT_LEASE), ..Default::default() },
            "worker heartbeat interval must be a whole number of milliseconds greater than zero and shorter than the lease duration",
        );
        rejects(
            WorkerOptions { registry_interval: Duration::from_millis(99), ..Default::default() },
            "worker registry interval must be between 100 and 2147483647 whole milliseconds",
        );
        rejects(
            WorkerOptions { schedule_catchup_limit: 0, ..Default::default() },
            "worker schedule catch-up limit must be between 1 and 10000",
        );
        // SM-1668 PAR-09: Rust refuses a zero grace. It does not read zero as the default.
        rejects(
            WorkerOptions { shutdown_grace_period: Duration::ZERO, ..Default::default() },
            GRACE_RANGE,
        );
        rejects(
            WorkerOptions {
                shutdown_grace_period: Duration::from_micros(1_500),
                ..Default::default()
            },
            GRACE_RANGE,
        );
        // SM-1778: `Worker::new` refuses a grace above one day, as Ruby, the JVM, and .NET do.
        // Before, a grace near `Duration::MAX` passed and the run panicked on `Instant::now() +
        // grace`.
        for grace in [MAX_SHUTDOWN_GRACE + Duration::from_millis(1), Duration::from_secs(u64::MAX)]
        {
            rejects(
                WorkerOptions { shutdown_grace_period: grace, ..Default::default() },
                GRACE_RANGE,
            );
        }
        let limit =
            WorkerOptions { shutdown_grace_period: MAX_SHUTDOWN_GRACE, ..Default::default() };
        assert!(Worker::new(pool(4), limit).is_ok());
    }

    // SM-1901: every worker reserves a heartbeat connection, so a pool below three connections
    // fails with a message that names only the pool size.
    #[tokio::test]
    async fn a_pool_below_three_connections_is_refused() {
        for max_size in [1, 2] {
            let error = Worker::new(pool(max_size), WorkerOptions::default()).unwrap_err();
            assert!(matches!(error, Error::InvalidArgument(_)), "{error:?}");
            assert_eq!(
                error.to_string(),
                format!(
                    "worker needs a pool with a known maximum size of at least 3 connections (found {max_size}); give the worker a pool with a maximum size of at least 3"
                )
            );
        }
        assert!(Worker::new(pool(3), WorkerOptions::default()).is_ok());
    }

    #[tokio::test]
    async fn cohorts_default_to_an_eighth_of_the_concurrency_within_the_spare_connections() {
        let cohorts = |max_size: usize, options: WorkerOptions| {
            Worker::new(pool(max_size), options).unwrap().0.cohorts
        };
        let concurrency = |concurrency: usize| WorkerOptions { concurrency, ..Default::default() };
        assert_eq!(cohorts(20, concurrency(1)), 1);
        assert_eq!(cohorts(20, concurrency(7)), 1);
        assert_eq!(cohorts(20, concurrency(8)), 2, "at least two cohorts from concurrency 8");
        assert_eq!(cohorts(20, concurrency(16)), 2);
        assert_eq!(cohorts(20, concurrency(40)), 5);
        assert_eq!(cohorts(20, concurrency(100)), 8, "at most eight cohorts");
        assert_eq!(cohorts(4, concurrency(100)), 3, "one pool connection is the heartbeat's");
        assert_eq!(
            cohorts(3, concurrency(100)),
            2,
            "the smallest pool keeps two spare connections"
        );
        assert_eq!(
            cohorts(4, WorkerOptions { cohorts: Some(8), ..concurrency(100) }),
            8,
            "an explicit count is never capped"
        );
    }

    #[tokio::test]
    async fn cohorts_must_be_between_one_and_the_concurrency() {
        for invalid in [0, 17] {
            rejects(
                WorkerOptions { concurrency: 16, cohorts: Some(invalid), ..Default::default() },
                "worker cohorts must be between 1 and concurrency",
            );
        }
        for valid in [1, 16] {
            let options =
                WorkerOptions { concurrency: 16, cohorts: Some(valid), ..Default::default() };
            assert_eq!(Worker::new(pool(4), options).unwrap().0.cohorts, valid);
        }
    }

    #[tokio::test]
    async fn empty_polls_back_off_to_the_ceiling() {
        let worker = Worker::new(pool(4), WorkerOptions::default()).unwrap();
        let first = worker.0.poll_delay(1, false);
        assert!(first >= Duration::from_millis(225) && first <= Duration::from_millis(275));
        let ceiling = worker.0.poll_delay(40, false);
        assert!(ceiling >= Duration::from_millis(4500) && ceiling <= Duration::from_millis(5500));
    }

    #[tokio::test]
    async fn a_listener_that_is_not_connected_polls_at_the_polling_only_base() {
        let config: tokio_postgres::Config =
            "host=127.0.0.1 port=1 user=workhorse".parse().unwrap();
        let options = WorkerOptions { listen_config: Some(config), ..Default::default() };
        let worker = Worker::new(pool(4), options.clone()).unwrap();
        let polling = worker.0.poll_delay(1, false);
        assert!(polling >= Duration::from_millis(225) && polling <= Duration::from_millis(275));
        let listening = worker.0.poll_delay(1, true);
        assert!(
            listening >= Duration::from_millis(4500) && listening <= Duration::from_millis(5500)
        );
        // An explicit interval keeps its value in both states.
        let explicit = WorkerOptions { poll_interval: Some(Duration::from_secs(1)), ..options };
        let worker = Worker::new(pool(4), explicit).unwrap();
        for listening in [false, true] {
            let delay = worker.0.poll_delay(1, listening);
            assert!(delay >= Duration::from_millis(900) && delay <= Duration::from_millis(1100));
        }
    }

    // SM-1668 PAR-09 (ADR 0112): with a live subscription, an explicit poll interval is the
    // fallback interval, so the 5 s cap does not apply. Without one, the cap applies before the
    // jitter.
    #[tokio::test]
    async fn an_explicit_poll_interval_is_capped_only_while_the_worker_polls() {
        let options =
            WorkerOptions { poll_interval: Some(Duration::from_secs(30)), ..Default::default() };
        let worker = Worker::new(pool(4), options).unwrap();
        for _ in 0..50 {
            let listening = worker.0.poll_delay(4, true);
            assert!(listening >= Duration::from_secs(27) && listening <= Duration::from_secs(33));
            let polling = worker.0.poll_delay(4, false);
            assert!(
                polling >= Duration::from_millis(4500) && polling <= Duration::from_millis(5500)
            );
        }
    }

    // SM-1920: a full-tier queue never receives the fast claim, so PostgreSQL logs no error. The
    // worker reads the tier at each probe, and a queue that moves to the fast tier gets the fast
    // claim at the next probe.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_probe_reads_the_tier_and_sends_no_fast_claim_to_a_full_tier_queue() {
        let Some(database) = scratch::scratch_database("tier_read").await else { return };
        let queue = crate::Queue::connect(database.url(), "full-queue").await.unwrap();
        let admin = crate::Admin::connect(database.url()).await.unwrap();
        let manager =
            deadpool_postgres::Manager::new(database.url().parse().unwrap(), tokio_postgres::NoTls);
        let pool = deadpool_postgres::Pool::builder(manager).max_size(6).build().unwrap();
        let options = WorkerOptions {
            queues: vec!["full-queue".into()],
            polling_only: true,
            poll_interval: Some(Duration::from_millis(20)),
            ..WorkerOptions::default()
        };
        let worker = Worker::new(pool, options).unwrap();
        worker.handle("full-work", |_: Value, _| async { Ok(serde_json::json!({"ok": true})) });
        let enqueue = || async {
            let options = crate::EnqueueOptions::default();
            queue.enqueue("full-work", &serde_json::json!({}), options).await.unwrap().task_id
        };
        let sent = |statement: &str| {
            lock(&worker.0.claim_statements).iter().filter(|sent| **sent == statement).count()
        };

        for _ in 0..2 {
            let task = enqueue().await;
            assert!(worker.run_once().await.unwrap());
            let snapshot = admin.get_task(task).await.unwrap().unwrap();
            assert_eq!(snapshot.state, crate::TaskState::Succeeded);
            // The tier read holds the queue on claim_many_v2 until the next probe.
            assert!(lock(&worker.0.full_tier_until).contains_key("full-queue"));
            // End the interval, so the next claim probes the tier again.
            lock(&worker.0.full_tier_until).insert("full-queue".into(), Instant::now());
        }
        // Each probe read the tier, and no probe sent a fast claim that PostgreSQL rejects.
        assert_eq!(sent(sql::COMPLETE_MANY_AND_CLAIM_V2), 0);
        assert_eq!(sent(sql::QUEUE_TIER), 2);
        assert_eq!(sent(sql::CLAIM_MANY_V2), 2);

        // A queue that moves to the fast tier reaches the worker at its next probe.
        let audit = crate::AdminAudit {
            actor: "ops".into(),
            reason: "test".into(),
            request_id: "req-1".into(),
        };
        let tier = admin.set_queue_tier("full-queue", crate::QueueTier::Fast, &audit).await;
        assert_eq!(tier.unwrap(), crate::QueueTier::Fast);
        let task = enqueue().await;
        assert!(worker.run_once().await.unwrap());
        let outcomes: i64 = database
            .connect()
            .await
            .query_one(
                "SELECT count(*) FROM workhorse.fast_task_outcome
                  WHERE task_id = $1 AND state = 'succeeded'",
                &[&task],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(outcomes, 1);
        assert!(lock(&worker.0.fast_tier_queues).contains("full-queue"));
        assert_eq!(sent(sql::QUEUE_TIER), 3);
        assert_eq!(sent(sql::COMPLETE_MANY_AND_CLAIM_V2), 1);
    }

    // The lease of a claimed task starts at its claim. A tier read slower than the whole lease
    // must not make the task that the next claim leases look expired.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn starts_the_lease_of_a_claimed_task_at_its_claim_not_at_a_slow_tier_read() {
        let Some(database) = scratch::scratch_database("slow_tier_read").await else { return };
        let queue = crate::Queue::connect(database.url(), "full-queue").await.unwrap();
        let admin = crate::Admin::connect(database.url()).await.unwrap();
        let manager =
            deadpool_postgres::Manager::new(database.url().parse().unwrap(), tokio_postgres::NoTls);
        let pool = deadpool_postgres::Pool::builder(manager).max_size(6).build().unwrap();
        let lease = Duration::from_millis(500);
        let options = WorkerOptions {
            queues: vec!["full-queue".into()],
            polling_only: true,
            poll_interval: Some(Duration::from_millis(20)),
            lease_duration: lease,
            ..WorkerOptions::default()
        };
        let worker = Worker::new(pool, options).unwrap();
        // The tier read takes longer than the whole lease.
        *lock(&worker.0.tier_read_delay) = Some(lease + Duration::from_millis(300));
        let ran = Arc::new(AtomicUsize::new(0));
        let runs = Arc::clone(&ran);
        worker.handle("full-work", move |_: Value, _| {
            runs.fetch_add(1, Ordering::SeqCst);
            async { Ok(serde_json::json!({"ok": true})) }
        });
        let options = crate::EnqueueOptions::default();
        let task = queue.enqueue("full-work", &serde_json::json!({}), options).await.unwrap();
        assert!(worker.run_once().await.unwrap());

        assert_eq!(ran.load(Ordering::SeqCst), 1);
        let snapshot = admin.get_task(task.task_id).await.unwrap().unwrap();
        assert_eq!(snapshot.state, crate::TaskState::Succeeded);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn claim_probes_queue_tier_before_returning_early_when_fast_limit_is_zero() {
        let Some(database) = scratch::scratch_database("tier_probe_fast_limit_zero").await else {
            return;
        };
        let queue = crate::Queue::connect(database.url(), "full-queue").await.unwrap();
        let manager =
            deadpool_postgres::Manager::new(database.url().parse().unwrap(), tokio_postgres::NoTls);
        let pool = deadpool_postgres::Pool::builder(manager).max_size(6).build().unwrap();
        let options = WorkerOptions {
            queues: vec!["full-queue".into()],
            polling_only: true,
            ..WorkerOptions::default()
        };
        let worker = Worker::new(pool, options).unwrap();
        // A claim names only the types of the handlers (SM-2085).
        worker.handle("work", |_: Value, _| async { Ok(Value::Null) });
        let options = crate::EnqueueOptions::default();
        let task = queue.enqueue("work", &serde_json::json!({}), options).await.unwrap();
        let stop = StopToken::new();
        assert!(worker.0.start(stop.clone(), None, None).await.unwrap());
        let (claimed, error) = worker.0.claim(1, 0).await;
        assert!(error.is_none(), "claim returned error: {error:?}");
        assert_eq!(claimed.len(), 1, "full-tier task must be claimed even when fast_limit is 0");
        assert_eq!(claimed[0].id, task.task_id);
        assert!(lock(&worker.0.full_tier_until).contains_key("full-queue"));
        assert!(lock(&worker.0.claim_statements).contains(&sql::QUEUE_TIER));
        assert!(lock(&worker.0.claim_statements).contains(&sql::CLAIM_MANY_V2));
        assert!(!lock(&worker.0.claim_statements).contains(&sql::COMPLETE_MANY_AND_CLAIM_V2));
        worker.0.release_subscription(None).await;
    }

    // SM-2085: each claim names the types of the single and batch handlers, in one order, and
    // reads them at each claim.
    #[tokio::test]
    async fn type_filter_names_every_single_and_batch_handler_type() {
        let options = WorkerOptions { concurrency: 2, ..WorkerOptions::default() };
        let worker = Worker::new(pool(4), options).unwrap();
        assert!(worker.0.claim_filter().task_types.is_empty());
        worker.handle("order.ship", |_: Value, _| async { Ok(Value::Null) });
        worker.handle_batch(
            "invoice.send",
            BatchOptions { max_size: 1, linger: Duration::ZERO },
            |items: Vec<BatchItem<Value>>| async move {
                items.into_iter().map(|_| BatchResult::Succeeded(Value::Null)).collect()
            },
        );
        assert_eq!(worker.0.claim_filter().task_types, ["invoice.send", "order.ship"]);
    }

    #[tokio::test]
    async fn handler_version_limit_counts_distinct_types_across_single_and_batch_handlers() {
        let worker = Worker::new(pool(4), WorkerOptions::default()).unwrap();
        let single = |_: Value, _| async { Ok(Value::Null) };
        let batch = |_: Vec<BatchItem<Value>>| async { Vec::<BatchResult<Value>>::new() };
        let options = BatchOptions::new(1, Duration::ZERO);
        worker.handle("legacy", single);
        for index in 0..99 {
            worker.handle_versioned(&format!("task-{index}"), "v1", single);
        }
        worker.handle_batch_versioned("batch", "v1", options, batch);
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            worker.handle_versioned("extra", "v1", single);
        }))
        .is_err());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            worker.handle_batch_versioned("extra", "v1", options, batch);
        }))
        .is_err());
        worker.handle_batch_versioned("task-0", "v1", options, batch);
        worker.handle_versioned("batch", "v1", single).handle("other", single);
        let filter = worker.0.claim_filter();
        assert_eq!(filter.versions.unwrap().as_object().unwrap().len(), 100);
        assert_eq!(filter.task_types.len(), 102);
        assert!(worker.0.handler("extra").is_none());
    }

    #[tokio::test]
    async fn handler_versions_are_fixed_across_single_and_batch_registrations() {
        let worker = Worker::new(pool(4), WorkerOptions::default()).unwrap();
        let single = |_: Value, _| async { Ok(Value::Null) };
        let batch = |_: Vec<BatchItem<Value>>| async { Vec::<BatchResult<Value>>::new() };
        let options = BatchOptions::new(1, Duration::ZERO);
        worker.handle("legacy", single).handle_versioned("ship", "v1", single);
        worker.handle_batch_versioned("ship", "v1", options, batch);
        for (task_type, version) in [
            ("new", ""),
            ("new", "v\0"),
            ("new", &"é".repeat(129)),
            ("ship", "v2"),
            ("legacy", "v1"),
        ] {
            assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                worker.handle_versioned(task_type, version, single);
            }))
            .is_err());
        }
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            worker.handle_batch("ship", options, batch);
        }))
        .is_err());
        let filter = worker.0.claim_filter();
        assert_eq!(filter.task_types, ["legacy", "ship"]);
        assert_eq!(filter.versions, Some(serde_json::json!({"ship": "v1"})));
    }

    // SM-2085: a higher-priority task without a handler does not hide the lower-priority tasks
    // that the worker can run. The claim does not take it, so the worker does not release it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn type_filter_reaches_a_handled_task_behind_a_higher_priority_unhandled_task() {
        let Some(database) = scratch::scratch_database("type_filter_priority").await else {
            return;
        };
        let admin = crate::Admin::connect(database.url()).await.unwrap();
        let client = database.connect().await;
        for (queue_name, tier) in
            [("full-queue", None), ("fast-queue", Some(crate::QueueTier::Fast))]
        {
            if let Some(tier) = tier {
                let audit = crate::AdminAudit {
                    actor: "ops".into(),
                    reason: "test".into(),
                    request_id: format!("tier-{queue_name}"),
                };
                admin.set_queue_tier(queue_name, tier, &audit).await.unwrap();
            }
            let queue = crate::Queue::connect(database.url(), queue_name).await.unwrap();
            let enqueue = |task_type: &'static str, priority: i32| {
                let queue = &queue;
                async move {
                    let options = crate::EnqueueOptions { priority, ..Default::default() };
                    queue.enqueue(task_type, &serde_json::json!({}), options).await.unwrap().task_id
                }
            };
            let unhandled = enqueue("order.ship-v2", 5).await;
            let handled = enqueue("order.ship", 0).await;
            let manager = deadpool_postgres::Manager::new(
                database.url().parse().unwrap(),
                tokio_postgres::NoTls,
            );
            let pool = deadpool_postgres::Pool::builder(manager).max_size(6).build().unwrap();
            let options = WorkerOptions {
                queues: vec![queue_name.into()],
                polling_only: true,
                poll_interval: Some(Duration::from_millis(20)),
                ..WorkerOptions::default()
            };
            let worker = Worker::new(pool, options).unwrap();
            worker.handle("order.ship", |_: Value, _| async { Ok(Value::Null) });

            assert!(worker.run_once().await.unwrap(), "{queue_name}: the handled task did not run");
            let succeeded: i64 = client
                .query_one(
                    "SELECT (SELECT count(*) FROM workhorse.task_outcome
                              WHERE task_id = $1 AND state = 'succeeded')
                          + (SELECT count(*) FROM workhorse.fast_task_outcome
                              WHERE task_id = $1 AND state = 'succeeded')",
                    &[&handled],
                )
                .await
                .unwrap()
                .get(0);
            assert_eq!(succeeded, 1, "{queue_name}: the handled task did not succeed");
            // No claim took the unhandled task: it has no claim or release event and no fence.
            let claims: i64 = client
                .query_one(
                    "SELECT (SELECT count(*) FROM workhorse.task_event
                              WHERE task_id = $1 AND event_type IN ('claimed', 'released'))
                          + (SELECT count(*) FROM workhorse.fast_task_runtime
                              WHERE task_id = $1 AND fence_token <> 0)",
                    &[&unhandled],
                )
                .await
                .unwrap()
                .get(0);
            assert_eq!(claims, 0, "{queue_name}: a claim took the unhandled task");
            // With no task left of a handled type, the next pass claims nothing.
            assert!(!worker.run_once().await.unwrap());
        }
    }

    // SM-2085: the worker reads its handler types at each claim, so a handler registered after a
    // claim takes part in the next claim.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn type_filter_takes_a_handler_registered_after_a_claim() {
        let Some(database) = scratch::scratch_database("type_filter_late_handler").await else {
            return;
        };
        let queue = crate::Queue::connect(database.url(), "late-queue").await.unwrap();
        let options = crate::EnqueueOptions::default();
        let task = queue.enqueue("late.type", &serde_json::json!({}), options).await.unwrap();
        let manager =
            deadpool_postgres::Manager::new(database.url().parse().unwrap(), tokio_postgres::NoTls);
        let pool = deadpool_postgres::Pool::builder(manager).max_size(6).build().unwrap();
        let options = WorkerOptions {
            queues: vec!["late-queue".into()],
            polling_only: true,
            poll_interval: Some(Duration::from_millis(20)),
            ..WorkerOptions::default()
        };
        let worker = Worker::new(pool, options).unwrap();
        worker.handle("early.type", |_: Value, _| async { Ok(Value::Null) });
        assert!(!worker.run_once().await.unwrap());
        let client = database.connect().await;
        let events: i64 = client
            .query_one(
                "SELECT count(*) FROM workhorse.task_event
                  WHERE task_id = $1 AND event_type IN ('claimed', 'released')",
                &[&task.task_id],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(events, 0, "a claim took a task of a type without a handler");
        worker.handle("late.type", |_: Value, _| async { Ok(Value::Null) });
        assert!(worker.run_once().await.unwrap());
        let snapshot = crate::Admin::connect(database.url())
            .await
            .unwrap()
            .get_task(task.task_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(snapshot.state, crate::TaskState::Succeeded);
    }

    #[tokio::test]
    async fn polling_only_monitor_does_not_warn_when_listener_connects_within_grace() {
        let warnings = Arc::new(AtomicUsize::new(0));
        let warnings_clone = Arc::clone(&warnings);
        let monitor = PollingOnlyMonitor::start(
            Duration::from_millis(150),
            Box::new(move || {
                warnings_clone.fetch_add(1, Ordering::SeqCst);
            }),
        );

        tokio::time::sleep(Duration::from_millis(30)).await;
        assert_eq!(warnings.load(Ordering::SeqCst), 0);

        monitor.on_listening(true, 1);
        tokio::time::sleep(Duration::from_millis(160)).await;
        monitor.on_grace_elapsed();
        assert_eq!(warnings.load(Ordering::SeqCst), 0);

        monitor.stop();
        monitor.on_listening(false, 2);
        assert_eq!(warnings.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn polling_only_monitor_warns_once_when_listener_misses_grace() {
        let warnings = Arc::new(AtomicUsize::new(0));
        let warnings_clone = Arc::clone(&warnings);
        let monitor = PollingOnlyMonitor::start(
            Duration::from_millis(60),
            Box::new(move || {
                warnings_clone.fetch_add(1, Ordering::SeqCst);
            }),
        );

        tokio::time::sleep(Duration::from_millis(80)).await;
        monitor.on_grace_elapsed();
        assert_eq!(warnings.load(Ordering::SeqCst), 1);

        monitor.on_listening(false, 1);
        assert_eq!(warnings.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn polling_only_monitor_warns_immediately_on_drop_and_reconnect_transitions() {
        let warnings = Arc::new(AtomicUsize::new(0));
        let warnings_clone = Arc::clone(&warnings);
        let monitor = PollingOnlyMonitor::start(
            Duration::from_secs(5),
            Box::new(move || {
                warnings_clone.fetch_add(1, Ordering::SeqCst);
            }),
        );

        monitor.on_listening(true, 1);
        monitor.on_listening(false, 2);
        assert_eq!(warnings.load(Ordering::SeqCst), 1);

        monitor.on_listening(false, 3);
        assert_eq!(warnings.load(Ordering::SeqCst), 1);

        monitor.on_listening(true, 4);
        monitor.on_listening(false, 5);
        monitor.on_listening(true, 6);
        assert_eq!(warnings.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn polling_only_monitor_ignores_stale_initial_connected_after_drop() {
        let warnings = Arc::new(AtomicUsize::new(0));
        let warnings_clone = Arc::clone(&warnings);
        let monitor = PollingOnlyMonitor::start(
            Duration::from_secs(5),
            Box::new(move || {
                warnings_clone.fetch_add(1, Ordering::SeqCst);
            }),
        );

        // Simulate joining an already-listening SharedListener (seq=1) that drops (seq=2) before
        // the initial connected callback runs.
        monitor.on_listening(false, 2);
        assert_eq!(warnings.load(Ordering::SeqCst), 1);

        // The delayed initial true (seq=1) is stale and must not clear the outage or suppress
        // future drop tracking.
        monitor.on_listening(true, 1);
        assert_eq!(warnings.load(Ordering::SeqCst), 1);

        // A real reconnect (seq=3) and subsequent drop (seq=4) warn once more.
        monitor.on_listening(true, 3);
        monitor.on_listening(false, 4);
        assert_eq!(warnings.load(Ordering::SeqCst), 2);
    }
}
