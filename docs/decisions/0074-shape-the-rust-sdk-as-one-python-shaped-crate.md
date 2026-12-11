# ADR 0074: Shape the Rust SDK as one Python-shaped crate

- **Status:** Accepted
- **Date:** 2026-09-22
- **Related:** [ADR 0018](0018-framework-neutral-dashboard-host.md),
  [ADR 0021](0021-no-framework-integration-packages.md),
  [ADR 0023](0023-language-sdks-and-http-boundaries.md),
  [ADR 0028](0028-flat-per-language-repository-layout.md),
  [ADR 0029](0029-embeddable-dashboard-backends.md),
  [ADR 0030](0030-distinguish-suspensions-gates-and-child-joins.md),
  [ADR 0071](0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md),
  [ADR 0072](0072-converge-the-worker-runtime-defaults.md)
- **Amended:** 2026-09-30 (SM-1059): Each Rust worker takes its own heartbeat connection and opens
  its listener connection outside the pool. The connection model section records the change.
- **Amended:** 2026-10-06 (SM-1152): `DashboardOptions` no longer has `audit_actor`. The dashboard
  section records the change.
- **Amended:** 2026-10-21 (SM-1565): Every Rust worker on one pool identity shares one heartbeat
  connection from the pool and one listener connection outside the pool. This supersedes the
  2026-09-30 amendment. The connection model section records the change.
- **Amended:** 2026-11-12 (SM-2038): Each public record with public fields and each public enum is
  `#[non_exhaustive]`, apart from eight that stay closed. A caller builds a record from `Default` or
  its `new`, and then sets fields. The worker and dashboard sections record the change.
- **Amended:** 2026-12-10 (SM-2093): The Rust worker emits only the `workhorse.handler` and
  `workhorse.retry` spans, and the queue emits no span. The amendment at the end records the
  change.

## Context

ADR 0023 makes the SQL protocol the authority and every language SDK an orchestration layer. ADR
0028 gave Rust the `rust/` directory. The Rust code that grew there never received a design.

The workspace holds two crates that disagree with each other.

- `rust/` publishes `workhorse-client`. Its `Queue` passes `enqueue_v1` arguments in the wrong
  positions, serializes batches in snake case, and issues bare `BEGIN` and `COMMIT` on a borrowed
  client.
- `rust/workhorse-worker/` defines its own `Client` trait and a separate worker loop. It has no
  license or description, so the release lane cannot package it.
- `rust/src/durable_context/` models checkpoints, waits, and children in memory behind a
  `SettlementSink`. `rust/src/durable_postgres.rs` calls the real protocol functions beside it.
  Two durable models exist, and neither one is wired to a worker.
- `rust/README.md` describes a `rust/workhorse/` crate that does not exist.

The parent issue, SM-16, asks for a Rust SDK of four to six thousand lines with a Python-shaped
API. Python and Go already carry the whole product surface. Python's `src/workhorse` is 8,242
lines without the dashboard module. Go is 7,919 lines without its generated catalogue, and about
7,100 without its admin surface. Python also carries a synchronous twin of every client that Rust
does not need. The operator surface is still owed, because `docs/parity.md` promises an `Admin`
client in every language. The budget is reachable if Rust copies their behavior instead of
inventing its own.

This record fixes the crate layout, the public API, and the division of the implementation issues
SM-877 through SM-885. It does not implement the SDK.

## Decision

### One published crate

The workspace publishes one crate, rooted at `rust/`. Its library name is `workhorse`, so callers
write `use workhorse::…`. The worker lives in `rust/src/worker/`. SM-878 deletes
`rust/workhorse-worker/` and removes it from the workspace members.

The crate has no `worker` feature. Python ships one `workhorse` package and Go ships one module,
and each feature combination would need its own test lane. The crate has two optional features.
`opentelemetry` is described under Telemetry. `dashboard` adds the embedded dashboard backend,
described below. It carries an HTTP stack and the browser bundle, which a worker-only build does
not need.

The release lane packages exactly that one crate. SM-880 points `scripts/check-rust-release.ts` at
it and keeps the path-dependency consumer that asserts `CLIENT_PROTOCOL_VERSION`.

The crates.io package name is `workhorse`, a maintainer decision recorded on SM-882. The name was
unclaimed on 2026-09-22. If another party claims it before SM-882 reserves it, the fallback is
`stablemates-workhorse`, which matches the PyPI distribution. Either way, `[lib] name =
"workhorse"` keeps the import path stable. Crate ownership, token storage, and the publishing
procedure remain maintainer decisions on SM-882.

### SQL comes from the generated catalogue

`scripts/generate-sql-catalogues.ts` already emits the TypeScript, Python, and Go catalogues from
`protocol/v1/manifest.json`. SM-877 adds `rust/src/sql_catalogue_generated.rs` to that generator
and to `pnpm sql-catalogues:check`. No Rust module writes protocol SQL by hand. This removes the
argument-position defect class that the current `Queue` shows.

### Connection model

The worker takes a `deadpool_postgres::Pool`, and the crate re-exports `deadpool_postgres`. The
pool follows ADR 0071.

- Every worker on one pool shares one dedicated heartbeat connection. deadpool exposes no pool
  identity, so SM-878 chooses the sharing key.
- The listener holds one pooled connection. Each statement borrows a pooled connection for its own
  duration.
- A pool smaller than three connections is refused at construction. The error names the size
  found, the size needed, and `shared_heartbeats`, which is the opt-out.

The 2026-09-30 amendment supersedes the shared heartbeat bullet and the pooled listener sentence,
because neither describes the crate that shipped. Statements still borrow pooled connections. Each
Rust worker takes its own heartbeat connection from the pool, so workers on one pool do not share
it. Each worker opens its listener connection outside the pool, from `WorkerOptions::listen_config`.
ADR 0071's amendment records the same exception.

The 2026-10-21 amendment (SM-1565) supersedes the 2026-09-30 paragraph above. ADR 0071's
2026-10-21 amendment states the full rule set. For Rust, it decides these points:

- The pool identity is the address of the reference that `Pool::manager()` returns. Clones of one
  pool share, and two pools that a caller builds separately do not share. `Worker::new(pool,
  options)` does not change.
- The key depends on deadpool 0.13: it stores `PoolInner` in an `Arc`, clones share that
  allocation, and `manager()` returns a reference into it. A code comment records this dependency.
  A unit test asserts that two clones give one address and two separate pools give two addresses.
- The registry value holds a weak pool reference. Cleanup removes the entry before the last
  retained clone drops, and a generation tag stops an old cleanup from deleting a new entry.
  Lifetime tests cover failed startup, cancellation, a dropped run, the last subscription release,
  rapid pool recreation at one address, and repeated run and stop cycles.
- Every worker on one pool identity shares one heartbeat connection from the pool.
- Those workers share one listener connection, which stays outside the pool. If two workers on one
  pool identity give different `listen_config` values, the second worker refuses to start.
- The static floor of three connections stays for each pool identity, although the listener
  connection is outside the pool.
- The startup budget is max(I, 5 s), where I is the heartbeat interval. Within it, the worker
  reserves the heartbeat connection and then runs the compatibility query on one ordinary
  connection. If either step fails, the worker refuses to start, and the run ends.
- A runtime acquisition of a reserved connection completes inside the round bound. While the pool
  identity holds no usable heartbeat reservation, the worker claims no task.
- The startup compatibility wait observes the shutdown signal and a timeout. The total stop time is
  the shutdown grace plus the documented unwind window.

The startup reservation, the readiness check, and the claim gate apply to a worker that uses the
dedicated heartbeat connection. A worker with `shared_heartbeats` has no reserved heartbeat
connection, and these rules do not apply to it. Its heartbeat rounds borrow a pooled connection for
each statement.

An explicit shared handle was rejected. ADR 0071's amendment states the reasons. SM-1572 implements
these points. Until it ships, the crate keeps the budget of the 2026-09-30 amendment.

`Queue` takes an executor, as Go's `NewQueue` does. The crate defines a sealed `Executor` trait
with explicit implementations for `tokio_postgres::Client`, `tokio_postgres::Transaction<'_>`,
`deadpool_postgres::Pool`, `deadpool_postgres::Object`, and references to each. A blanket
implementation over `GenericClient` is rejected because coherence would then forbid the `Pool`
implementation.

The caller owns the transaction. Transactional enqueue passes the open transaction as the
executor, and the queue never begins, commits, or rolls back. Python and Go document the same seam
in `docs/guides/200-transactional-enqueue.md`, and it matches the caller-owned shape of SM-874.
Each `Queue` caches its compatibility check, as Python's `AsyncQueue` does.

### One structured error type

The crate exposes one `#[non_exhaustive] pub enum Error`, derived with `thiserror`. Variants name a
category and carry an `Operation` field, instead of one type per primitive. Go wraps every
per-primitive lease error so that it unwraps to `ErrLeaseLost`, which shows that callers branch on
the category.

| Protocol outcome                    | Variant                                                                    |
| ----------------------------------- | -------------------------------------------------------------------------- |
| compatibility refusal               | `Compatibility { code: CompatibilityCode }`                                |
| `stale` on any durable call         | `LeaseLost { task_id, operation }`                                         |
| `conflict`                          | `Conflict { operation, name }`                                             |
| `limit_exceeded`                    | `LimitExceeded { operation, name }`                                        |
| `already_waiting`                   | `AlreadyWaiting { operation, name }`                                       |
| `result_too_large`                  | `ChildResultLimitExceeded { result_bytes, limit_bytes }`                   |
| `rate_limited` on progress          | `ProgressRateLimited { retry_after }`                                      |
| SQLSTATE `P1001`, `P1003`, `P1005`  | `EnqueueIdempotencyConflict`, `DependencyCycle`, `DependencyLimitExceeded` |
| contract refusals                   | `ContractValidation`, `ContractUnavailable`, `ContractPolicyChanged`       |
| external wait idempotency conflicts | `SignalIdempotencyConflict`, `HumanWaitIdempotencyConflict`                |
| status the SDK does not know        | `UnexpectedStatus { operation, status }`                                   |
| cancellation observed by `check()`  | `Cancelled(CancelReason)`                                                  |
| shutdown grace elapsed              | `ShutdownIncomplete { abandoned }`                                         |

`CompatibilityCode` has one variant per code: `SchemaNotInstalled`, `SchemaTooOld`,
`SchemaTooNew`, `ClientProtocolTooOld`, and `ClientProtocolTooNew`. `Postgres`, `Pool`, `Json`,
and `InvalidArgument` wrap their sources. `Error::Suspended` is hidden from documentation and is
described under suspension.

Every status that Python and Go turn into an error becomes a variant here. The variant follows the
protocol status, not the per-primitive class name. For example, Go names `already_waiting` from
`wait_for_signal` a `SignalWaitConflict`, and Rust returns `AlreadyWaiting`. An unknown status is
always an error, never a silent success.

Handlers return `Result<R, HandlerError>`. `HandlerError` converts from any `std::error::Error`,
the way `anyhow::Error` does, and does not itself implement `std::error::Error`. The worker maps it
to the failure envelope in `protocol/v1/failures.json`.

- The name comes from `HandlerError::named(name, err)`. Without a declared name the worker uses the
  generic name `Error`. SM-877 adds that `rust` entry to `genericName`.
- The worker never derives a name from `std::any::type_name`. Its output contains `:` and `<`, and
  the envelope forbids `<`.
- The stack is the source chain, followed by a `std::backtrace::Backtrace` when one was captured.
- A panic fails the attempt with the name `Panic`.
- Redaction follows the claimed task's `redact_error_details`, as in the other SDKs.

### Worker surface

```rust
pub struct Worker { /* private */ }

impl Worker {
    pub fn new(pool: deadpool_postgres::Pool, options: WorkerOptions) -> Result<Self, Error>;

    pub fn handle<P, R, F, Fut>(self, task_type: &str, handler: F) -> Self
    where
        P: serde::de::DeserializeOwned + Send + 'static,
        R: serde::Serialize + Send + 'static,
        F: Fn(P, HandlerContext) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<R, HandlerError>> + Send + 'static;

    pub fn handle_batch<P, R, F, Fut>(self, task_type: &str, options: BatchOptions, handler: F) -> Self
    where
        P: serde::de::DeserializeOwned + Send + 'static,
        R: serde::Serialize + Send + 'static,
        F: Fn(Vec<BatchItem<P>>, BatchHandlerContext) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Vec<BatchResult<R>>, HandlerError>> + Send + 'static;

    pub async fn run(&self) -> Result<(), Error>;
    pub async fn run_once(&self) -> Result<bool, Error>;
    pub fn stop(&self);
    pub fn pause(&self);
    pub fn resume(&self);
    pub fn is_paused(&self) -> bool;
    pub fn worker_id(&self) -> &str;
    pub fn queues(&self) -> &[String];
}

pub async fn run_worker_process(worker: Worker) -> Result<(), Error>;

pub struct BatchOptions { pub max_size: usize, pub linger: Duration }
```

Registration is by task type, and each call consumes and returns the worker. Python chains `handle`
the same way. Registering a task type again replaces its handler, as in Python. A task type with no
handler is released so that another worker can claim it. `handle_batch` validates its options as
Python does: `max_size` lies between 1 and 100 and does not exceed `concurrency`.

The payload decodes with `serde_json` into the handler's type. A decode failure fails the attempt
with the name `PayloadDecodeError`, under the task's normal retry policy. The handler's result
serializes to JSON and goes to `complete_v1`, which enforces `result_max_bytes`.

`run` claims until `stop` is called and returns after draining. Dropping the `run` future abandons
the owned tasks, and their leases expire. `run_once` claims one round and reports whether it ran a
task. `run_worker_process` wires `SIGTERM` and `SIGINT` to `stop`. A second signal exits the
process, as with Python's helper.

Concurrency is a Tokio semaphore between 1 and 100. Each round claims with `claim_many`, fair
across the configured queues, as Go's worker does. LISTEN/NOTIFY wakes the loop, and polling is the
fallback. A missing listener logs one warning, per ADR 0071.

Heartbeat rounds renew every owned task on the shared heartbeat connection. The worker acts on
each `heartbeat_v1` status.

| Status              | Worker action                                                                            |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `accepted`          | Records the new lease expiry.                                                            |
| `cancel_requested`  | Cancels the handler token with `CancelReason::Requested`.                                |
| `deadline_exceeded` | Cancels the handler token with `CancelReason::DeadlineExceeded`.                         |
| `timeout_exceeded`  | Cancels the handler token with `CancelReason::ExecutionTimeout`.                         |
| `stale`             | Cancels with `CancelReason::LeaseLost`, aborts the handler task, and records lease loss. |

A local execution-timeout timer cancels the token too. If no renewal succeeds for one lease period,
the watchdog treats the lease as lost, as ADR 0071 describes. The fence token rides on every
mutation, so a write from an aborted handler is refused by PostgreSQL rather than applied.

`WorkerOptions` implements `Default` with the ADR 0072 values as `Duration`s.

```rust
#[non_exhaustive]
pub struct WorkerOptions {
    pub queues: Vec<String>,                   // ["default"]
    pub worker_id: Option<String>,             // generated
    pub concurrency: usize,                    // 1
    pub lease: Duration,                       // 30 s
    pub heartbeat: Option<Duration>,           // lease / 3
    pub poll_interval: Option<Duration>,       // 5 s with a listener, 250 ms backing off to 5 s without
    pub polling_only: bool,                    // false
    pub maintenance_interval: Duration,        // 1 s
    pub maintenance_routine_interval: Duration,// 60 s
    pub registry_interval: Duration,           // 5 s
    pub disable_registry: bool,                // false
    pub schedule_namespaces: Vec<String>,      // empty
    pub schedule_catchup_limit: u32,           // 100
    pub shutdown_grace: Duration,              // 25 s
    pub shared_heartbeats: bool,               // false
    pub retry_delay: Option<Arc<dyn Fn(u32, &ClaimedTask) -> Option<Duration> + Send + Sync>>,
    pub on_registration_error: Option<Arc<dyn Fn(&Error) + Send + Sync>>,
}
```

The 2026-11-12 amendment adds the `#[non_exhaustive]` of this sketch to the source. The field names
of the source differ from the sketch, and `api/rust.txt` lists them. Each other public record with public fields and each public enum: the options and query
records, the records that a caller builds with `new`, the records that the crate returns, and the
enums whose values the protocol can extend. Outside the crate, a caller builds a record with
`Default::default()` or its `new` and then sets each field. The crate adds no builder type. A later
release can then add a field or a variant without a break under ADR 0079.

Eight types stay closed: `AdminAudit`, `BatchResult`, `DebounceSchedule`,
`DependencyTerminalPolicy`, `ScheduleCatchupPolicy`, `policies::RateLimit`,
`dashboard::Authorization`, and `dashboard::Principal`. They stay closed because a caller builds
each one as a complete value that the crate only reads, so a literal or a constructor call by the
caller must keep compiling. `scripts/rust-public-surface.test.ts` holds this list.

Shutdown follows the Go library model from ADR 0072, because a Rust `Worker` also runs inside the
caller's process. `stop` ends claiming, and in-flight handlers may finish within `shutdown_grace`.
At that deadline the worker cancels the remaining tokens with `CancelReason::Shutdown` and gives
those handlers one bounded window to unwind. It then stops renewing their leases, and `run` returns
`Err(Error::ShutdownIncomplete { abandoned })`. The caller decides whether to exit.
`run_worker_process` owns the process, so it exits after that return, as Python's helper does.

```rust
#[derive(Clone)]
pub struct CancellationToken { /* tokio_util::sync::CancellationToken plus a cause */ }

impl CancellationToken {
    pub fn is_cancelled(&self) -> bool;
    pub async fn cancelled(&self);
    pub fn reason(&self) -> Option<CancelReason>;
    pub fn check(&self) -> Result<(), Error>; // Err(Error::Cancelled(reason)) once cancelled
}

#[non_exhaustive]
pub enum CancelReason { Requested, DeadlineExceeded, ExecutionTimeout, LeaseLost, Suspended, Shutdown }
```

### Queue surface

```rust
pub struct Queue<E: Executor> { /* private */ }

impl<E: Executor> Queue<E> {
    pub fn new(executor: E, default_queue: &str) -> Self;

    pub async fn enqueue<P: Serialize>(&self, task_type: &str, payload: &P, options: EnqueueOptions)
        -> Result<EnqueueResult, Error>;
    pub async fn enqueue_many(&self, requests: Vec<EnqueueRequest>) -> Result<Vec<EnqueueResult>, Error>;
    pub async fn cancel(&self, task_id: Uuid, requested_by: &str, reason: Option<&str>)
        -> Result<CancelResult, Error>;
    pub async fn send_signal<P: Serialize>(&self, task_id: Uuid, name: &str, payload: &P,
        options: SignalOptions) -> Result<SignalResult, Error>;
    pub async fn complete_human_wait<P: Serialize>(&self, task_id: Uuid, name: &str, decision: &P,
        options: HumanDecisionOptions) -> Result<HumanWaitResult, Error>;
    pub async fn health(&self) -> Result<Health, Error>;

    pub async fn sync_schedules(&self, namespace: &str, schedules: Vec<ScheduleDefinition>, prune: bool)
        -> Result<SyncReport, Error>;
    pub async fn sync_concurrency_policies(&self, policies: Vec<ConcurrencyPolicy>) -> Result<SyncReport, Error>;
    pub async fn sync_rate_limit_policies(&self, policies: Vec<RateLimitPolicy>) -> Result<SyncReport, Error>;
    pub async fn sync_budgets(&self, budgets: Vec<Budget>) -> Result<SyncReport, Error>;
    pub async fn sync_contracts(&self, contracts: Vec<TaskContract>) -> Result<SyncReport, Error>;

    pub async fn list_concurrency_policies(&self, queues: &[&str]) -> Result<Vec<ConcurrencyPolicy>, Error>;
    pub async fn list_rate_limit_policies(&self, queues: &[&str]) -> Result<Vec<RateLimitPolicy>, Error>;
    pub async fn list_budgets(&self, names: &[&str]) -> Result<Vec<Budget>, Error>;
}
```

`EnqueueOptions` implements `Default` and mirrors Python's field set: `queue`, `priority`,
`concurrency_key`, `budget`, `run_at`, `deadline`, `execution_timeout`, `max_attempts`,
`retry_policy`, `tags`, `idempotency`, `debounce`, `throttle`, and `dependencies`.
`EnqueueResult.outcome` is an enum of `Accepted`, `Replayed`, `Replaced`, `NonReplaceable`, and
`Coalesced`. Rust's `enqueue` and `enqueue_many` return `EnqueueResult`, which carries the task ID
and the outcome. Python's separate `*_with_result` methods therefore have no Rust counterpart. Task
inspection belongs to `Admin`, not to `Queue`.

### Admin surface

Operators and operator tools need to read and repair tasks without the dashboard. `Admin` gives
Rust the same operator capability as Python's and Go's `Admin` clients. It takes the same sealed
`Executor` as `Queue`, so a control can join a caller-owned transaction.

```rust
pub struct Admin<E: Executor> { /* private */ }

pub struct AdminAudit {
    pub actor: String,
    pub reason: String,
    pub request_id: String,
}

impl<E: Executor> Admin<E> {
    pub fn new(executor: E) -> Self;

    pub async fn list_tasks(&self, query: TaskListQuery) -> Result<TaskListPage, Error>;
    pub async fn get_task(&self, task_id: Uuid) -> Result<Option<TaskSnapshot>, Error>;
    pub async fn get_task_timeline(&self, task_id: Uuid, query: TaskTimelineQuery)
        -> Result<TaskTimelinePage, Error>;

    pub async fn list_dead_letters(&self, query: DeadLetterQuery) -> Result<DeadLetterPage, Error>;
    pub async fn redrive(&self, source_task_id: Uuid, audit: &AdminAudit) -> Result<RedriveResult, Error>;
    pub async fn redrive_many(&self, filter: DeadLetterFilter, audit: &AdminAudit,
        options: BulkRedriveOptions) -> Result<BulkRedrivePage, Error>;

    pub async fn get_checkpoint(&self, task_id: Uuid, name: &str) -> Result<Option<TaskCheckpoint>, Error>;
    pub async fn list_checkpoints(&self, task_id: Uuid) -> Result<Vec<TaskCheckpoint>, Error>;
    pub async fn get_progress(&self, task_id: Uuid) -> Result<Option<TaskProgress>, Error>;
    pub async fn get_wait(&self, task_id: Uuid, name: &str) -> Result<Option<TaskWait>, Error>;
    pub async fn list_waits(&self, task_id: Uuid) -> Result<Vec<TaskWait>, Error>;
    pub async fn list_signal_waits(&self, query: ExternalWaitQuery) -> Result<ExternalWaitPage, Error>;
    pub async fn list_human_waits(&self, query: ExternalWaitQuery) -> Result<HumanWaitPage, Error>;

    pub async fn list_workers(&self) -> Result<Vec<WorkerRegistryEntry>, Error>;
    pub async fn set_worker_paused(&self, worker_id: &str, paused: bool, audit: &AdminAudit)
        -> Result<Option<WorkerPauseResult>, Error>;
    pub async fn pause_queue(&self, queue: &str, audit: &AdminAudit) -> Result<(), Error>;
    pub async fn resume_queue(&self, queue: &str, audit: &AdminAudit) -> Result<(), Error>;
    pub async fn purge_queue(&self, queue: &str, audit: &AdminAudit) -> Result<u64, Error>;
}
```

Every control takes an `AdminAudit`. `Admin` rejects a blank audit field before it calls
PostgreSQL, as Python does. The query and page types mirror Python's field sets, and each page
carries the cursor for the next page. `Admin` has no `health` method, because `Queue::health`
already reads the same snapshot.

`Admin` does not serve HTTP. The embedded dashboard backend builds on it.

### Embedded dashboard backend

ADR 0029 requires every SDK to serve the dashboard from the host application's own HTTP server.
Rust ships that backend before 1.0.0, a maintainer decision recorded on SM-884. SM-885 builds it
after `Admin` lands.

```rust
#[cfg(feature = "dashboard")]
pub mod dashboard {
    pub struct DashboardOptions<E: Executor> {
        pub executor: E,
        pub authorize: Authorize,
        pub path: String,
        pub environment: String,
        pub read_only: bool,
        pub configured_workers: Vec<String>,
    }

    pub fn handler<E: Executor>(options: DashboardOptions<E>) -> Result<DashboardService<E>, Error>;

    // DashboardService<E> implements tower::Service<http::Request<B>>.
}
```

The 2026-10-06 amendment removes `audit_actor` from this sketch. It replaced a verified principal's
actor on every mutation, but the `dashboard/v1` protocol assigns attribution from the authenticated
principal. A Rust `authorize` callback must return a principal, so the option had no remaining case.

The 2026-11-12 amendment marks `DashboardOptions` `#[non_exhaustive]`. A caller builds it with
`DashboardOptions::new(executor, authorize)` and then sets each other field. ADR 0086 adds the
enqueue transport enums `EnqueueBind`, `EnqueueColumnType`, and `EnqueueValue`, and the record
`EnqueueColumn`. They are `#[non_exhaustive]` too, so a transport refuses a kind that it does not
know.

The backend is a `tower::Service`, as Go's `NewHandler` returns an `http.Handler`. axum mounts it
with `Router::nest_service`, and hyper and tonic accept it directly. So Rust needs no framework
integration crate, as ADR 0018 and ADR 0021 require. A request outside the mount path falls through
to the host's own routes.

The options mirror Go's `HandlerOptions`. Reads and controls go through `Admin` and `Queue`, so the
backend writes no dashboard SQL. The `dashboard/v1` procedure bindings are generated from
`dashboard/v1/procedures.json`, as `go/dashboard/v1_generated.go` is. The Rust cell becomes
Supported only when the backend passes every shared `dashboard/v1` HTTP fixture.

### Durable handler context

```rust
#[derive(Clone)]
pub struct HandlerContext { /* Arc over task, token, and durable state */ }

impl HandlerContext {
    pub fn task(&self) -> &ClaimedTask;
    pub fn cancellation(&self) -> &CancellationToken;

    pub async fn checkpoint<T, F, Fut>(&self, name: &str, op: F) -> Result<T, HandlerError>
    where
        T: Serialize + DeserializeOwned,
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, HandlerError>>;

    pub async fn sleep(&self, name: &str, duration: Duration) -> Result<(), Error>;
    pub async fn sleep_until(&self, name: &str, wake_at: DateTime<Utc>) -> Result<(), Error>;
    pub async fn wait_for_signal<T: DeserializeOwned>(&self, name: &str, timeout: Option<Duration>)
        -> Result<SignalOutcome<T>, Error>;
    pub async fn wait_for_human<C: Serialize, T: DeserializeOwned>(&self, name: &str, context: &C,
        timeout: Option<Duration>) -> Result<HumanOutcome<T>, Error>;

    pub async fn run_child<P: Serialize, R: DeserializeOwned>(&self, name: &str, task_type: &str,
        payload: &P, options: EnqueueOptions) -> Result<R, Error>;
    pub async fn run_children(&self, children: Vec<ChildTaskRequest>)
        -> Result<BTreeMap<String, ChildOutcome>, Error>;
    pub async fn run_children_all(&self, children: Vec<ChildTaskRequest>)
        -> Result<BTreeMap<String, serde_json::Value>, Error>;

    pub async fn get_progress<T: DeserializeOwned>(&self) -> Result<Option<T>, Error>;
    pub async fn set_progress<T: Serialize>(&self, progress: &T) -> Result<(), Error>;
}

#[non_exhaustive]
pub enum ChildOutcome {
    Succeeded(serde_json::Value),
    Failed(FailureEnvelope),
    Canceled,
}

pub struct BatchHandlerContext { /* task list, token, checkpoint, progress */ }
```

The context clones cheaply, so a handler can move it into spawned futures. Checkpoint replay runs
`op` only when no checkpoint of that name exists. `run_children` keys its outcomes by child name,
as Python does. Go returns a slice, but a map keeps lookups independent of request order.

Concurrent calls that share one name share one in-flight request, as in Python. A second call
awaits the first call's result instead of issuing its own statement.

`HandlerContext` has no `get_checkpoint` or `get_wait`. Go's context omits them, and no parity row
requires them. A caller who needs those reads uses `Admin`. `BatchHandlerContext` offers `task`, `cancellation`, `checkpoint`, `get_progress`,
and `set_progress` only, because ADR 0030 gives batch handlers no suspending or child primitives.

### Suspension

A durable wait that returns `scheduled`, or a child join that returns `created`, suspends the
handler. ADR 0030 defines suspension as releasing the lease and restarting the handler from entry on
resume.

The Rust worker copies Go's mechanism. The context records a suspension flag, cancels the token with
`CancelReason::Suspended`, and returns `Err(Error::Suspended)`. The handler's `?` unwinds the stack.
The worker checks the flag after the handler returns, as Go does in `go/worker.go:1157-1160` after
`go/durability.go:413-416` sets it. A handler that swallows the error still suspends, and the worker
ignores its result. The worker then submits `suspended_for_wait` or `suspended_for_child`.

`Error::Suspended` is hidden from documentation. Handlers should propagate it and never construct
it.

### Fate of `rust/src/durable_context/`

The in-memory model and its `SettlementSink` are deleted. PostgreSQL already owns replay,
idempotency, and settlement through the protocol functions. A second model in memory can only
disagree with it. SM-879 deletes the module and `rust/tests/durable_context.rs`, and reshapes
`durable_postgres.rs` into `rust/src/context.rs`. This change deletes `rust/DURABLE_CONTEXT.md`,
because it documents the rejected design.

### Telemetry

`tracing` is always on. The worker and queue emit spans with the shared names: `workhorse.claim`,
`workhorse.handler`, `workhorse.heartbeat`, `workhorse.retry`, `workhorse.complete`,
`workhorse.recovery`, and `workhorse.maintenance`. Attributes and the outcome enum match
`python/src/workhorse/_telemetry.py` and `go/telemetry.go`. Log events go through `tracing` as
well, so callers choose the subscriber.

The `opentelemetry` feature adds three things.

- Metrics through the global meter `workhorse`, with the shared counter and histogram names.
- W3C trace context injected at enqueue and extracted at claim, bridged through
  `tracing-opentelemetry`.
- The exported limits `TRACE_ATTRIBUTE_COUNT_LIMIT` and `METRIC_ATTRIBUTE_CARDINALITY_LIMIT`, with
  the values Python exports.

Without the feature, the crate pulls no OpenTelemetry dependency.

### Scope and line budget

The SDK is asynchronous only, on Tokio. Rust's PostgreSQL ecosystem is asynchronous, and a
synchronous caller can use `block_on`.

When the implementation issues land, all eight operator rows in `docs/parity.md` become Supported
for Rust. `Queue::health` and `Queue::cancel` cover the health and cancellation rows, as they do in
Python and Go. `Admin` covers five more, and the `dashboard` module covers the embedded backend. Each row flips only with its PostgreSQL integration
test as evidence.

The budget is 5,000 to 7,000 lines in `rust/src/`, excluding the generated catalogue and tests.
`Admin` takes about 800 of them. The `dashboard` module adds about 1,200 hand-written lines
outside that budget, as the Python count above excludes its dashboard module. Python and Go both land near 8,000 lines. Python's synchronous
twin and Go's manual value converters account for most of the gap.

| Module                                                  | Owner  | Contents                                     |
| ------------------------------------------------------- | ------ | -------------------------------------------- |
| `lib.rs`, `types.rs`, `error.rs`, `compatibility.rs`    | SM-877 | re-exports, options, results, the error enum |
| `queue.rs`, `contracts.rs`, `policies.rs`               | SM-877 | `Executor`, `Queue`, and synchronization     |
| `sql_catalogue_generated.rs`                            | SM-877 | generated, outside the budget                |
| `worker/{mod,heartbeat,notifications,batch,process}.rs` | SM-878 | run loop, leases, listener, batches, signals |
| `context.rs`, `waits.rs`, `children.rs`                 | SM-879 | durable context and suspension               |
| `telemetry.rs`                                          | SM-878 | spans, metrics, and trace context            |
| `admin.rs`                                              | SM-883 | the operator client and its page types       |
| `dashboard/`                                            | SM-885 | the embedded backend, outside the budget     |

## Consequences

### Positive

- Callers learn one crate and one import path. The release lane packages one artifact.
- The Python and Go docs transfer to Rust with renamed identifiers, because the surfaces match.
- The generated catalogue removes hand-written protocol SQL and its argument-order defects.
- Transactional enqueue needs no new API, and SM-874's caller-owned shape fits unchanged.
- A swallowed suspension still suspends, so a handler author cannot corrupt a durable wait by
  catching errors.

### Negative

- Every caller compiles the worker even when they only enqueue. The worker adds little beyond Tokio
  and deadpool, which a Rust service already carries.
- Category variants lose the per-primitive type that Python exposes. The `operation` field restores
  that detail for callers who need it.
- deadpool becomes part of the public API through the worker constructor. A caller on another pool
  must adapt at the boundary.
- The `dashboard` feature adds a second build to the Rust CI lane, which must test the crate with
  and without it.
- The existing `workhorse-client` and `workhorse-worker` names never reach crates.io. Nothing
  depends on them yet, so no migration is owed.

## Rejected alternatives

- **Separate client and worker crates.** Two crates double the release lane and version skew for
  about a thousand lines of separation. Python and Go ship one unit.
- **A `worker` cargo feature.** It saves little compile time and adds a feature matrix to test.
- **A blanket `Executor` implementation over `GenericClient`.** Coherence would forbid the pool
  implementation, and pool-backed queues are the common case.
- **A transaction parameter on each queue method.** It duplicates the executor seam and differs
  from Python and Go.
- **A `Suspend` variant in the handler's return type.** Every durable call site would have to match
  on it, and a missed match would drop a suspension.
- **A durable call that never resolves on suspension.** The handler would never run cleanup, and
  the worker would depend on aborting the task.
- **One error type per primitive.** It triples the enum for no caller benefit, as Go's unwrap
  chain shows.
- **Keeping the in-memory durable model.** It duplicates what PostgreSQL decides and can drift from
  it.
- **A synchronous API.** It doubles the surface, which breaks the line budget.
- **Omitting `Admin`.** It saves about 800 lines, but it breaks the 1.0.0 promise that every
  language has an `Admin` client. Rust operators would then depend on another language's SDK.
- **Leaving the embedded dashboard until after 1.0.0.** Rust would be the only SDK that cannot
  host the operator console, which ADR 0029 promises in every language.
- **An `axum` router as the dashboard backend.** It ties the crate to one framework. A
  `tower::Service` serves axum unchanged and also serves every other tower host.
- **The dashboard in the default build.** Every worker would compile an HTTP stack and carry the
  browser bundle it never serves.

## Amendment: `Admin` meets the ADR 0059 parity bar, not the TypeScript method list (2026-10-22)

The Admin surface section says that `Admin` gives Rust the same operator capability as Python's and
Go's `Admin` clients. A reader can take that sentence as a promise of each operator method of every
other SDK. SM-1532 found that only the TypeScript SDK has public methods for some operator
operations, for example `runTaskNow`, the lineage reads, and the retention policy methods.

ADR 0059 sets the 1.0.0 parity bar. Each cell of the product table in `docs/parity.md` reads
Supported or records why it does not, and `pnpm parity:check` passes. That table has the PostgreSQL,
Dashboard, and CLI columns. Thus an operator gets each operator capability from the dashboard and
the CLI against any database, whatever language enqueued the work.

This amendment states that bar for Rust `Admin`:

1. Rust `Admin` covers each row of the public SDK operator table in `docs/parity.md`.
   `pnpm parity:check` holds each Supported cell in the Rust column to its test evidence.
2. Rust `Admin` does not have to have each operator method of the TypeScript SDK. `docs/parity.md`
   lists the operator methods that only TypeScript has.
3. A method from that list can come to Rust later, because a new method is additive. It then gets
   a row in `docs/parity.md` and an integration test.

The method block above does not change. The rejected alternative "Omitting `Admin`" still holds:
every language has an `Admin` client.

## Amendment: the Rust worker emits only the handler and retry spans (2026-12-10)

The Telemetry section says that the Rust worker and queue emit `workhorse.claim`,
`workhorse.handler`, `workhorse.heartbeat`, `workhorse.retry`, `workhorse.complete`,
`workhorse.recovery`, and `workhorse.maintenance`. The code does not emit that set. SM-2093 compared
the spans and the instruments of the seven SDKs and found these facts:

1. The Rust worker emits only the `workhorse.handler` consumer span and its child `workhorse.retry`
   span (`handler_span` and `retry_span` in `rust/src/telemetry.rs`). The queue emits no span. It
   stores the active OpenTelemetry context of the caller at enqueue.
2. No worker of any SDK emits `workhorse.heartbeat` for a heartbeat round. One round renews each
   lease of the worker in one request ([ADR
   0071](0071-give-every-worker-a-pool-and-a-dedicated-heartbeat-connection.md)). A TypeScript
   worker on a custom queue without `heartbeatMany` and without the shared heartbeat connection
   calls the `heartbeatStatus` of that queue. A span then comes only from the custom queue
   ([TypeScript spans](../architecture/telemetry.md#typescript-spans)).
3. The handler span gets only the error status. It gets no `exception` event. SM-2109 gave it the
   `workhorse.handler.outcome` attribute.
4. The worker records 14 instruments of the shared set, and the queue and `Admin` record the
   cancellation and redrive counters. The worker records no maintenance, schedule, or enqueue
   instrument. SM-2107 later added the seven maintenance and schedule instruments to the worker,
   and SM-2106 added the two enqueue counters to the queue.

The maintainer decided that the missing `workhorse.claim`, `workhorse.complete`,
`workhorse.recovery`, and `workhorse.maintenance` spans and the missing `exception` event stay. Two
of these decisions have a condition. The missing `workhorse.complete` span stays only if the handler
span carries the outcome attribute, which SM-2109 added. The missing recovery and maintenance spans stay only
if SM-2107 adds the maintenance metrics, which it did. The missing `workhorse.claim` span has no condition.

[Span and instrument differences](../parity.md#span-and-instrument-differences) states these
conditions and their scope once. It also records each other difference and its issue. For example,
SM-2113 added the error status and an `exception` event to a failed retry write in four SDKs. The
Rust `workhorse.retry` span keeps its error status and status description without an `exception`
event.
[Telemetry](../architecture/telemetry.md) states the current spans and instruments.
