import type { RetryPolicy } from "@stablemates/workhorse";

/**
 * Shared demo constants.
 *
 * The dedicated worker process and the web tier are separate programs that must agree on queue
 * names, task types, schedule names, and worker identities, so those values live here rather than
 * inside either one.
 */

export const ORDER_TASK_TYPE = "order.process";
export const RETRY_TASK_TYPE = "demo.retry";
export const RETRY_CHECKPOINT_NAME = "reserve-capacity";
export const FAILURE_TASK_TYPE = "demo.failure";
export const LONG_RUNNING_TASK_TYPE = "demo.long-running";
export const TIMING_TASK_TYPE = "demo.timing-policy";
export const DURABLE_TIMER_TASK_TYPE = "demo.durable-timer";
export const DURABLE_TIMER_PREPARE_CHECKPOINT = "prepare-publication";
export const DURABLE_TIMER_WAIT_NAME = "publication-delay";
export const DURABLE_TIMER_PUBLISH_CHECKPOINT = "publish-after-wait";
export const RECURRING_TASK_TYPE = "demo.recurring";
export const LANGUAGE_WORKER_TASK_TYPE = "demo.language-worker";
export const SHARED_WORKER_TASK_TYPE = "demo.shared-worker";
export const REPORT_TASK_TYPE = "demo.report";
export const CHILD_STEP_TASK_TYPE = "demo.child-step";
export const SIGNAL_SENDER_TASK_TYPE = "demo.signal-sender";
export const TRAFFIC_BURST_TASK_TYPE = "demo.traffic-burst";
/** One shared boundary name keeps the signal showcase greppable across sender and waiter. */
export const DEMO_SIGNAL_NAME = "partner-callback";
export const DEMO_HUMAN_WAIT_NAME = "operator-decision";
/** The automated signal sender runs shortly after its waiter suspends. */
export const DEMO_SIGNAL_SENDER_DELAY_MS = 3_000;
/**
 * Recurring signal and human-decision occurrences expire on their own so unanswered boundaries
 * never accumulate; only the seeded operator scenarios wait a full day for a person.
 */
export const DEMO_RECURRING_WAIT_TIMEOUT_MS = 10 * 60_000;
/**
 * The declared batch ceiling for `demo.batch-digest`. Each demo worker clamps it to its
 * declared task concurrency and groups up to three compatible members per invocation.
 */
export const DEMO_BATCH_MAX_SIZE = 3;
export const DEMO_BATCH_LINGER_MS = 2_000;
export const DEMO_QUEUE = "demo";
export const DEMO_PYTHON_QUEUE = "demo-python";
export const DEMO_GO_QUEUE = "demo-go";
export const DEMO_RUST_QUEUE = "demo-rust";
export const DEMO_RUBY_QUEUE = "demo-ruby";
export const DEMO_JVM_QUEUE = "demo-jvm";
export const DEMO_DOTNET_QUEUE = "demo-dotnet";
export const DEMO_SHARED_QUEUE = "demo-shared";
export const DEMO_FAST_QUEUE = "demo-fast";
export const DEMO_PYTHON_FAST_QUEUE = "demo-python-fast";
export const DEMO_GO_FAST_QUEUE = "demo-go-fast";
export const DEMO_RUST_FAST_QUEUE = "demo-rust-fast";
export const DEMO_RUBY_FAST_QUEUE = "demo-ruby-fast";
export const DEMO_JVM_FAST_QUEUE = "demo-jvm-fast";
export const DEMO_DOTNET_FAST_QUEUE = "demo-dotnet-fast";
export const FAST_TIER_SEED_NAME = "fast-tier-dashboard-v1";
/**
 * The fast-tier schedules live outside `DEMO_SCHEDULE_NAMESPACE` because web startup replaces that
 * namespace before it seeds. A schedule there could fire into a fast queue before the seed moves
 * the queue to the fast tier, and the live task would make the tier change fail.
 */
export const DEMO_FAST_TIER_SCHEDULE_NAMESPACE = "workhorse-demo-fast-tier";
/**
 * One fast-tier queue per demo language. Each one records a different history, so the Queues page
 * shows every history label the fast tier can carry.
 */
export const DEMO_FAST_TIER_QUEUES = [
  {
    queue: DEMO_FAST_QUEUE,
    language: "typescript",
    history: { recordAttempts: true, recordClaims: true },
    scheduleName: "fast-tier.typescript",
    schedule: "*/5 * * * *",
  },
  {
    queue: DEMO_PYTHON_FAST_QUEUE,
    language: "python",
    history: { recordAttempts: false, recordClaims: true },
    scheduleName: "fast-tier.python",
    schedule: "1-59/5 * * * *",
  },
  {
    queue: DEMO_GO_FAST_QUEUE,
    language: "go",
    history: { recordAttempts: false, recordClaims: false },
    scheduleName: "fast-tier.go",
    schedule: "2-59/5 * * * *",
  },
] as const;
/**
 * The Rust worker joined the demo after `FAST_TIER_SEED_NAME` had run, so its fast-tier queue has
 * its own seed marker. Its history records attempts without claims, the one combination the other
 * fast-tier queues leave out.
 */
export const RUST_SEED_NAME = "fast-tier-rust-dashboard-v1";
export const DEMO_RUST_FAST_TIER_QUEUE = {
  queue: DEMO_RUST_FAST_QUEUE,
  language: "rust",
  history: { recordAttempts: true, recordClaims: false },
  scheduleName: "fast-tier.rust",
  schedule: "3-59/5 * * * *",
} as const;
/**
 * The Ruby worker joined after the Rust step had run, so it has its own marker too. Its history
 * records both attempts and claims, like the TypeScript fast-tier queue.
 */
export const RUBY_SEED_NAME = "fast-tier-ruby-dashboard-v1";
export const DEMO_RUBY_FAST_TIER_QUEUE = {
  queue: DEMO_RUBY_FAST_QUEUE,
  language: "ruby",
  history: { recordAttempts: true, recordClaims: true },
  scheduleName: "fast-tier.ruby",
  schedule: "4-59/5 * * * *",
} as const;
/**
 * The JVM and .NET workers joined together, after a deployed demo had run the task group step, so
 * one marker covers both. On a new database the step runs before the task group step. The JVM
 * fast-tier queue records claims without attempts, like the Python one, and the .NET queue records
 * neither, like the Go one.
 */
export const JVM_DOTNET_SEED_NAME = "fast-tier-jvm-dotnet-dashboard-v1";
export const DEMO_JVM_FAST_TIER_QUEUE = {
  queue: DEMO_JVM_FAST_QUEUE,
  language: "jvm",
  history: { recordAttempts: false, recordClaims: true },
  scheduleName: "fast-tier.jvm",
  schedule: "*/10 * * * *",
} as const;
export const DEMO_DOTNET_FAST_TIER_QUEUE = {
  queue: DEMO_DOTNET_FAST_QUEUE,
  language: "dotnet",
  history: { recordAttempts: false, recordClaims: false },
  scheduleName: "fast-tier.dotnet",
  schedule: "5-59/10 * * * *",
} as const;
export const REPRESENTATIVE_SEED_NAME = "default-dashboard-v8";
export const LONG_RUNNING_SEED_NAME = "long-running-dashboard-v3";
export const HISTORICAL_SEED_NAME = "historical-dashboard-v1";
export const HISTORICAL_TASK_COUNT = 362;
export const DEMO_WORKER_POLL_MS = 15_000;
/**
 * The demo container has one CPU and starts new workers while the previous one drains, so a
 * heartbeat can miss rounds. Eight regular rounds fall before a 90 s lease ends. See DEPLOYMENT.md.
 */
export const DEMO_WORKER_LEASE_MS = 90_000;
export const DEMO_WORKER_HEARTBEAT_MS = 10_000;
/**
 * Declared execution slots for the demo workers.
 *
 * The worker overlaps handlers so the dashboard shows active slot use. Concurrency is
 * configuration, not a runtime control, so nothing mutates it.
 *
 * Each language gets the same capacity so the Workers page compares lifecycle state rather than
 * presenting an accidental throughput benchmark. The production launchers name their workers by
 * runtime so the polyglot topology is visible; the integration harness still exercises generated
 * identities independently.
 *
 * Six slots come from the load calculation in SM-1818. The TypeScript worker alone serves `demo`
 * and `report-exports`. With `report-exports` at its cap, it keeps three slots for `demo`, and the
 * steady `demo` load uses less than one. Each worker's pool holds its slots plus a few connections.
 */
export const DEMO_WORKER_CONCURRENCY = [6, 6, 6, 6, 6, 6, 6] as const;
/**
 * Worker identities attached to the seeded historical attempts.
 *
 * Seeded history describes runs that already finished, so it references workers that no longer
 * exist — exactly what real retained history looks like after a few deployments. These are shaped
 * like generated identities and never match a live worker.
 */
export const HISTORICAL_WORKER_IDS = [
  "demo-host-a-4821-9f3c1a02",
  "demo-host-b-5177-2be40d17",
] as const;
export const DEMO_MAINTENANCE_INTERVAL_MS = 1_000;
/**
 * How often a demo worker refreshes its durable registration.
 *
 * Reported slot use and operator pause both travel through this cadence, so the demo keeps it
 * short enough that the workers view tracks overlapping handlers as they happen. Production
 * defaults are deliberately slower.
 */
export const DEMO_REGISTRY_INTERVAL_MS = 250;
export const DEMO_MAINTENANCE_ROUTINE_POLL_MS = 60_000;
export const DEMO_LONG_RUNNING_MS = 20_000;
export const DEMO_LONG_RUNNING_SEED_DELAY_MS = 10_000;
export const DEMO_TIMING_TIMEOUT_MS = 1_000;
export const DEMO_TIMING_HANDLER_MS = 5_000;
export const DEMO_TIMING_POLICY_TIMEOUT_MS = 90_000;
export const DEMO_CONCURRENCY_POLICY_NAMESPACE = "workhorse-demo";
/**
 * The concurrency policy showcase: a report export queue that one noisy tenant tries to fill.
 *
 * The policy limits only this queue, so the `demo` queue is limited by worker slots alone. Each
 * customer is a concurrency key. Three customers export every two minutes. Twice an hour, on an odd
 * minute, a driver on `demo` enqueues a burst of exports for the noisy tenant. Its key is full, so
 * the other exports of the burst stay ready while the other customers' exports still run. At the
 * even minutes during the burst, the queue cap holds one steady export too.
 */
export const DEMO_REPORT_EXPORT_QUEUE = "report-exports";
export const DEMO_CONCURRENCY_MAX_ACTIVE = 3;
export const DEMO_CONCURRENCY_MAX_ACTIVE_PER_KEY = 1;
export const REPORT_EXPORT_TASK_TYPE = "demo.report-export";
export const REPORT_EXPORT_BURST_TASK_TYPE = "demo.report-export-burst";
export const DEMO_REPORT_EXPORT_MS = 10_000;
export const DEMO_REPORT_EXPORT_CUSTOMERS = [
  { customer: "customer-acme", scheduleName: "report-export.acme" },
  { customer: "customer-globex", scheduleName: "report-export.globex" },
  { customer: "customer-initech", scheduleName: "report-export.initech" },
] as const;
export const DEMO_REPORT_EXPORT_SCHEDULE = "*/2 * * * *";
export const DEMO_REPORT_EXPORT_NOISY_CUSTOMER = "customer-northwind";
export const DEMO_REPORT_EXPORT_BURST_SCHEDULE_NAME = "report-export.noisy-tenant";
export const DEMO_REPORT_EXPORT_BURST_SCHEDULE = "13,43 * * * *";
export const DEMO_REPORT_EXPORT_BURST_SIZE = 20;
export const DEMO_RATE_LIMIT_QUEUE = "partner-api";
export const DEMO_RATE_LIMIT_POLICY_NAMESPACE = "workhorse-demo-rate-limits";
export const DEMO_RATE_LIMIT_SEED_NAME = "rate-limit-dashboard-v1";
export const DEMO_RATE_LIMIT = { limit: 2, intervalMs: 60 * 60_000, burst: 2 } as const;
export const DEMO_RATE_LIMIT_PER_KEY = { limit: 1, intervalMs: 60 * 60_000, burst: 1 } as const;
/**
 * One named budget spans the report export queue and the partner API queue.
 *
 * The seeded long-running tasks and the partner catalog pages all name it, so the dashboard shows
 * a cap that neither queue's own policy could express and a health reason when it saturates.
 */
export const DEMO_BUDGET_NAMESPACE = "workhorse-demo-budgets";
export const DEMO_BUDGET_NAME = "vendor-api";
export const DEMO_BUDGET_MAX_ACTIVE = 2;
export const DEMO_BUDGET_RATE = { limit: 4, intervalMs: 60 * 60_000, burst: 4 } as const;
export const DEMO_RATE_LIMIT_SEED_TASKS = [
  { label: "acme-catalog-page-1", concurrencyKey: "customer-acme" },
  { label: "acme-catalog-page-2", concurrencyKey: "customer-acme" },
  { label: "acme-catalog-page-3", concurrencyKey: "customer-acme" },
  { label: "globex-catalog-page-1", concurrencyKey: "customer-globex" },
  { label: "globex-catalog-page-2", concurrencyKey: "customer-globex" },
] as const;
/**
 * Three long-running tasks on `report-exports` make both policy levels visible.
 *
 * The first two share a customer key, so PostgreSQL admits them one at a time. The third uses a
 * different key and can overlap while every active export still consumes the shared queue cap.
 */
export const DEMO_LONG_RUNNING_SEED_TASKS = [
  { label: "archive-validation", concurrencyKey: "customer-acme" },
  { label: "partner-catalog-sync", concurrencyKey: "customer-acme" },
  { label: "quarterly-report-export", concurrencyKey: "customer-globex" },
] as const;
export const DEMO_DURABLE_STEP_MS = 2_000;
export const DEMO_DURABLE_TIMER_WAIT_MS = 10_000;
export const DEMO_PERSISTENT_RETRY_DELAYS_MS = [5 * 60_000, 7 * 60_000, 10 * 60_000] as const;
/**
 * One persisted policy per intentionally failing seed. Each policy is chosen so the first
 * scheduled retry lands in the same 5, 7, and 10 minute analytic window the demo has always
 * shown, while PostgreSQL, not the worker, now owns the delay.
 */
export const DEMO_PERSISTENT_RETRY_POLICIES: readonly RetryPolicy[] = [
  { type: "fixed", delayMs: DEMO_PERSISTENT_RETRY_DELAYS_MS[0] },
  {
    type: "exponential",
    initialDelayMs: DEMO_PERSISTENT_RETRY_DELAYS_MS[1],
    multiplier: 2,
    maxDelayMs: 30 * 60_000,
  },
  // The jitter cap deliberately equals its base so the published ten minute window stays exact and
  // deterministic for the demo and its assertions while still exercising the jitter code path.
  {
    type: "decorrelated-jitter",
    baseDelayMs: DEMO_PERSISTENT_RETRY_DELAYS_MS[2],
    maxDelayMs: DEMO_PERSISTENT_RETRY_DELAYS_MS[2],
  },
] as const;
/** The recoverable retry seed stays fixed and fast so it still recovers while the demo is watched. */
export const DEMO_RECOVERABLE_RETRY_POLICY: RetryPolicy = { type: "fixed", delayMs: 100 };
export const DEMO_SCHEDULE_NAMESPACE = "workhorse-demo";
export const HEARTBEAT_SCHEDULE_NAME = "heartbeat";
export const TYPESCRIPT_WORKER_SCHEDULE_NAME = "language-worker.typescript";
export const PYTHON_WORKER_SCHEDULE_NAME = "language-worker.python";
export const GO_WORKER_SCHEDULE_NAME = "language-worker.go";
export const RUST_WORKER_SCHEDULE_NAME = "language-worker.rust";
export const RUBY_WORKER_SCHEDULE_NAME = "language-worker.ruby";
export const JVM_WORKER_SCHEDULE_NAME = "language-worker.jvm";
export const DOTNET_WORKER_SCHEDULE_NAME = "language-worker.dotnet";
export const SHARED_WORKER_SCHEDULE_NAME = "shared-worker";
export const REPORT_SCHEDULE_NAME = "demo.report";
export const LONG_RUNNING_SCHEDULE_NAME = "demo.long-running";
/**
 * Traffic tiers that give the demo an uneven daily load.
 *
 * Each occurrence runs one `demo.traffic-burst` driver on the TypeScript worker. The driver fans
 * out a burst of shared-worker tasks onto `demo-shared`, so every language worker drains it. A
 * steady trickle runs every minute, spikes land three times an hour, and surges land six times a
 * day. The burst size varies per occurrence between `minSize` and `maxSize`. Together the tiers
 * add about 14,800 tasks a day to the roughly 9,800 the other schedules produce.
 */
export const DEMO_TRAFFIC_TIERS = [
  { name: "traffic.trickle", tier: "trickle", schedule: "* * * * *", minSize: 2, maxSize: 6 },
  { name: "traffic.spike", tier: "spike", schedule: "7,26,48 * * * *", minSize: 40, maxSize: 120 },
  { name: "traffic.surge", tier: "surge", schedule: "38 1-23/4 * * *", minSize: 200, maxSize: 400 },
] as const;
export type DemoTrafficTier = (typeof DEMO_TRAFFIC_TIERS)[number]["tier"];
/**
 * Task groups (ADR 0095) in the daily load.
 *
 * Each occurrence runs one `demo.task-group-driver` on the TypeScript worker. The driver creates
 * one sealed group with one member task on each full-tier queue of the Python, Go, Rust, and Ruby
 * workers. The group requests all three callbacks on `demo-shared`, and a finished group enqueues
 * two of them. One group in three has a misrouted member that fails, so the group finishes with the
 * result `failed`. Two occurrences an hour add about 340 tasks a day.
 */
export const TASK_GROUP_DRIVER_TASK_TYPE = "demo.task-group-driver";
export const TASK_GROUP_SCHEDULE_NAME = "task-group";
export const TASK_GROUP_SCHEDULE = "17,47 * * * *";
/**
 * The task groups seed marker. It creates one group in each state that the dashboard shows. Version
 * 2 gives the groups names, so a demo that ran version 1 gets a second set of groups with names.
 */
export const TASK_GROUP_SEED_NAME = "task-groups-dashboard-v2";
/** The names of the seeded task groups. The open group has no name. */
export const DEMO_TASK_GROUP_SEED_NAMES = {
  succeeded: "nightly customer import",
  failed: "nightly invoice import",
  pending:
    "Rebuild the search index for each workspace in the EU and US regions after the schema change, then send a summary to the owner of each workspace",
  canceled: "weekly report export",
} as const;
/** The full-tier language queues that hold the member tasks, in member order. */
export const DEMO_TASK_GROUP_LANGUAGES = [
  { language: "python", queue: DEMO_PYTHON_QUEUE },
  { language: "go", queue: DEMO_GO_QUEUE },
  { language: "rust", queue: DEMO_RUST_QUEUE },
  { language: "ruby", queue: DEMO_RUBY_QUEUE },
] as const;
export type DemoTaskGroupResult = "succeeded" | "failed";
/**
 * The demo always asks for the documented 24 hour retention window so a repeated submission is
 * still recognised across a demo session and an operator can see one stable retention claim.
 */
export const DEMO_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1_000;
/** Namespace used by the dashboard operator path, kept distinct from HTTP caller namespaces. */
export const DEMO_OPERATOR_IDEMPOTENCY_SCOPE = "workhorse-demo:operator";
/**
 * One fixed operator key. Repeating the menu action is meant to return the same task rather than
 * creating another one, which is the whole point of the demonstration.
 */
export const DEMO_OPERATOR_IDEMPOTENCY_KEY = "operator-idempotent-task";
/** Namespace and key for the single deterministic keyed seed shown on a fresh demo database. */
export const DEMO_SEED_IDEMPOTENCY_SCOPE = "workhorse-demo:seed";
export const DEMO_SEED_IDEMPOTENCY_KEY = "representative-keyed-task";
