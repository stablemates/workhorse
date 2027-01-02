package run.workhorse;

import java.io.PrintWriter;
import java.io.StringWriter;
import java.lang.reflect.Type;
import java.net.InetAddress;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicLongArray;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.Condition;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Supplier;
import java.util.function.UnaryOperator;
import java.util.regex.Pattern;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;
import run.workhorse.internal.ContractSchema;
import run.workhorse.internal.Heartbeat;
import run.workhorse.internal.Json;
import run.workhorse.internal.JsonbSize;
import run.workhorse.internal.Listener;
import run.workhorse.internal.PgjdbcVersion;
import run.workhorse.internal.Row;
import run.workhorse.internal.SdkVersion;
import run.workhorse.internal.Sql;
import run.workhorse.internal.SqlCatalogue;
import run.workhorse.internal.Suspension;
import run.workhorse.internal.Values;
import run.workhorse.internal.telemetry.Names;
import run.workhorse.internal.telemetry.Telemetry;
import run.workhorse.internal.telemetry.WorkerLogSink;
import run.workhorse.internal.telemetry.WorkerTelemetry;

/**
 * Claims tasks from PostgreSQL and runs their handlers under renewed leases. The counterpart of
 * Ruby's {@code Stablemates::Workhorse::Worker} (ADR 0103, "Worker surface").
 *
 * <p>Each handler runs on its own virtual thread, or on the caller's {@link ExecutorService}. The
 * slot accounting bounds the claimed tasks at {@link #concurrency}. Every write an attempt makes
 * carries its fence token, so an attempt that lost its lease cannot change the task.
 *
 * <p>On a fast-tier queue (ADR 0077), a completion also claims the next tasks in the same
 * statement, and the slots split into {@link #cohorts}. A batch handler from {@link
 * Builder#handleBatch} receives the tasks of one queue together, and each task settles on its own.
 *
 * <p>{@link #run} blocks until {@link #stop}. A stopping worker claims nothing new and waits up to
 * {@code shutdownGrace} for running handlers. It then cancels the rest with {@link
 * CancellationReason#SHUTDOWN}, interrupts their threads, and gives them one short unwind window.
 * If a handler still runs after that window, {@code run} throws {@link
 * ShutdownIncompleteException}. After that cancellation, a handler that throws, or returns a result
 * that the task cannot store, returns its task to the queue without charging the attempt. The
 * cancellation decides this, not the type of the exception. A handler that returns a value that the
 * task can store completes its task.
 *
 * <p>The worker installs no JVM shutdown hook and traps no signal. The process owner calls {@link
 * #stop} or {@link #close}, or calls {@link WorkerProcess#runWorkerProcess}.
 */
public final class Worker implements AutoCloseable {
  // The operations of a child limit error. Each one ends the task with no retry (SM-2025).
  private static final Set<String> CHILD_OPERATIONS = Set.of("runChild", "runChildren");
  private static final long MAX_EMPTY_POLL_MS = 5_000;
  private static final long NOTIFICATION_POLL_MS = 5_000;
  private static final long DEFAULT_POLL_MS = 250;
  private static final long NOTIFICATION_CLAIM_DELAY_MS = 50;

  private static final long UNWIND_WINDOW_NANOS = TimeUnit.MILLISECONDS.toNanos(250);
  private static final long IDLE_CHECK_NANOS = TimeUnit.MILLISECONDS.toNanos(50);
  private static final long EXPIRATION_RETRY_NANOS = TimeUnit.MILLISECONDS.toNanos(5);
  private static final long EXPIRATION_RETRY_MAX_NANOS = TimeUnit.SECONDS.toNanos(1);

  /**
   * The floor of the startup budget, in milliseconds. The budget is {@code max(heartbeat, 5 s)}:
   * startup owns no lease, and a pool that opens its connections on demand can need longer than a
   * short interval (ADR 0071). The floor is a design choice, not a measured value.
   */
  private static final long STARTUP_BUDGET_FLOOR_MS = 5_000;

  private static final long LISTENER_STARTUP_GRACE_NANOS = TimeUnit.SECONDS.toNanos(5);

  /**
   * The smallest declared pool size that a worker accepts: the listener, the heartbeat connection,
   * and one connection for statements (ADR 0071, rule 4).
   */
  private static final int MIN_POOL_MAX_SIZE = 3;

  /**
   * The wait for the listener thread to give its connection back, inside the total stop time. The
   * thread ends within one read timeout of 100 ms.
   */
  private static final long LISTENER_CLOSE_NANOS = TimeUnit.MILLISECONDS.toNanos(200);

  private static final long NEVER = Long.MIN_VALUE;
  private static final long TIER_PROBE_NANOS = TimeUnit.SECONDS.toNanos(30);
  // A reporter callback that always fails writes to the log at most once in this interval.
  static final long REPORTER_FAILURE_REPORT_NANOS = TimeUnit.SECONDS.toNanos(60);
  private static final int COMPLETION_BATCH_LIMIT = 100;
  private static final int MAX_RETRY_DELAY_MS = Integer.MAX_VALUE;
  private static final int CAUSE_DEPTH = 16;
  private static final String REDACTED_NAME = "RedactedTaskError";
  private static final String REDACTED_MESSAGE = "Task handler failed; details redacted";
  private static final String GENERIC_NAME = "Exception";
  private static final String LANGUAGE = "java";

  /**
   * The maintenance time. Maintenance writes shared due times and retention cutoffs, so the
   * database clock chooses its time: PostgreSQL resolves this {@code timestamptz} input at the
   * start of the autocommit statement.
   */
  static final String DATABASE_NOW = "now";

  private static final List<String> FORBIDDEN_NAME_CHARACTERS = List.of("*", ".", "<", " ");
  private static final Pattern EXPONENT_NUMBER = Pattern.compile("\\d[eE]");

  /** How the worker settled one attempt. The first submission wins. */
  enum Outcome {
    COMPLETED,
    FAILED,
    RETRY,
    LEASE_EXPIRED,
    RELEASED,
    DEADLINE_EXCEEDED,
    ATTEMPT_TIMEOUT,
    CANCELLED,
    SUSPENDED_FOR_WAIT,
    SUSPENDED_FOR_CHILD
  }

  private final DataSource dataSource;
  private final ConnectionSource connections;
  private final Queue queue;
  private final List<String> queueNames;
  private final String workerId;
  private final @Nullable String workerName;
  private final int concurrency;
  private final int refillBatch;
  private final int cohorts;
  private final @Nullable ExecutorService executor;
  private final long leaseMs;
  private final long heartbeatMs;
  private final long pollMs;
  private final long notificationPollMs;
  private final boolean pollingOnly;
  private final long maintenanceMs;
  private final long routineMs;
  private final long registryMs;
  private final List<String> scheduleNamespaces;
  private final int scheduleCatchupLimit;
  private final long shutdownGraceNanos;
  private final @Nullable RetryDelay retryDelay;
  private final @Nullable Consumer<Throwable> onRegistrationError;
  private final @Nullable Consumer<Throwable> onNotificationError;
  // For each reporter callback, when the worker last logged a failure of it.
  final Map<String, ReporterFailures> reporterFailures = new ConcurrentHashMap<>();
  private final WorkerLogSink logSink;
  private final WorkerTelemetry telemetry;
  private final JsonCodec codec;
  private final Map<String, Registration> handlers;

  /**
   * The task types that each claim of this worker names: the types that it has a handler or a batch
   * handler for (SM-2085). A claim thus does not take a task of another type, so a higher-priority
   * task without a handler does not hide the tasks that this worker can run. The handlers of a
   * worker do not change after {@link Builder#build}, so each claim reads this one list. The
   * release of ADR 0126 stays for a task that a claim without this list returned.
   */
  private final String[] claimTaskTypes;

  private final @Nullable String claimHandlerVersions;

  private final Map<String, BatchCoordinator> coordinators;
  private final Heartbeat heartbeat;

  /** The pool maximum size that the caller declared, or {@code null} when it is unknown. */
  private final @Nullable Integer poolMaxSize;

  /**
   * The heartbeat reservation of the latest run, or {@code null} before the first run. Only {@link
   * #heartbeatConnected} reads it, for tests. A claim reads the reservation of its own run.
   */
  private volatile Heartbeat.@Nullable Reservation heartbeatReservation;

  private final @Nullable String sdkVersion;
  private final String hostname;

  /**
   * Guards the slot accounting of each run, the queue tiers, and the claim order, which handler
   * threads share with the dispatch loop.
   */
  private final ReentrantLock stateLock = new ReentrantLock();

  /**
   * The queues whose tier read answered full, or that rejected a fast-tier statement, each until
   * its next probe.
   */
  private final Map<String, Long> fullTierUntil = new HashMap<>();

  /** The queues that answered a fast-tier statement. */
  private final Set<String> fastTierQueues = new HashSet<>();

  private final Slots slots;

  private long dispatchSequence;

  /** Guards {@link #pendingCompletions}. */
  private final ReentrantLock completionLock = new ReentrantLock();

  /** The completions that wait for the next statement of each key. */
  private final Map<CompletionKey, List<PendingCompletion>> pendingCompletions = new HashMap<>();

  private final Wake wake = new Wake();
  private final AtomicLong stopVersion = new AtomicLong();
  private final AtomicBoolean locallyPaused = new AtomicBoolean();
  private final AtomicBoolean remotelyPaused = new AtomicBoolean();
  private final AtomicBoolean notified = new AtomicBoolean();
  private final AtomicBoolean registered = new AtomicBoolean();
  // The active slots, draining, and pause state of the last `workhorse.worker.registered` log.
  // `registryLock` guards it.
  private @Nullable List<Object> loggedRegistration;
  private final AtomicLong nextQueueIndex = new AtomicLong();

  /**
   * The {@link System#nanoTime} when a claim last asked each queue of {@link #queueNames} for
   * tasks, plain or fused. A worker with more than one queue reads it, so a fused refill cannot
   * keep the other queues from a claim (ADR 0076, rule 17).
   */
  private final AtomicLongArray queueAskedAt;

  /** The claims started and not yet answered. Tests read it through {@link #claimsInFlight}. */
  private final AtomicInteger claimsInFlight = new AtomicInteger();

  /** The dispatch passes that saw a pause. Tests read it through {@link #pauseObservations}. */
  private final AtomicLong pauseObservations = new AtomicLong();

  /**
   * The timers of {@link #watchStatement}, shared by every worker of the process. Its one daemon
   * thread ends when no timer is due, so it never keeps the process alive. A canceled timer leaves
   * the queue at once.
   */
  private static final ScheduledThreadPoolExecutor STATEMENT_TIMERS = statementTimers();

  private static ScheduledThreadPoolExecutor statementTimers() {
    ScheduledThreadPoolExecutor timers =
        new ScheduledThreadPoolExecutor(
            1, Thread.ofPlatform().daemon().name("workhorse-statement-timer").factory());
    timers.setRemoveOnCancelPolicy(true);
    timers.setKeepAliveTime(1, TimeUnit.SECONDS);
    timers.allowCoreThreadTimeOut(true);
    return timers;
  }

  private final AtomicLong lastMaintenanceAt = new AtomicLong(NEVER);
  private final AtomicLong lastRoutineAt = new AtomicLong(NEVER);
  // Each attempt is its own element: a retry of the same task can run beside an attempt that
  // still unwinds, so a task ID does not identify one attempt.
  private final Set<Active> active = ConcurrentHashMap.newKeySet();
  private final Map<List<String>, ContractSchema> resultContracts = new ConcurrentHashMap<>();
  private final ReentrantLock runLock = new ReentrantLock();

  /**
   * The runs in progress. {@link #close} also takes {@link #runLock}, so the lock state cannot show
   * a run.
   */
  private final AtomicInteger runs = new AtomicInteger();

  private final AtomicReference<@Nullable Thread> started = new AtomicReference<>();
  private final AtomicReference<@Nullable Throwable> startedFailure = new AtomicReference<>();
  private volatile long lastRegistryAt = NEVER;

  /**
   * Counts the calls of {@link #stop}. It tells an explicit stop apart from a run that ended on its
   * own, for example after a failure.
   */
  private final AtomicLong stops = new AtomicLong();

  /** The end of the shutdown grace of the current stop, or {@link #NEVER} before a stop. */
  private final AtomicLong stopDeadline = new AtomicLong(NEVER);

  /** Counts runs, so a registry write of an earlier run never reaches a later one. */
  private final AtomicLong generation = new AtomicLong();

  /**
   * The latest registry write. Each write waits for the one before it, so they keep their order.
   */
  private final AtomicReference<@Nullable Thread> registryWrite = new AtomicReference<>();

  /**
   * Orders the registry writes, and guards the registry state of a run: {@link #generation}, {@link
   * #registered}, and {@link #remotelyPaused} change together under it.
   */
  private final ReentrantLock registryLock = new ReentrantLock();

  /**
   * A test hook that runs between the stop check and the deadline reset at the start of a run. A
   * test holds the run there and calls {@link #stop} to reach the race of that window. It is {@code
   * null} in production, and no public API sets it.
   */
  volatile @Nullable Runnable beforeDeadlineReset;

  /**
   * A test hook that runs once a run has its generation and its cleared registry state, before the
   * run reserves its heartbeat connection. A test uses it to release a registry response of an
   * earlier run only after the later run exists. It is {@code null} in production, and no public
   * API sets it.
   */
  volatile @Nullable Runnable afterRunStarted;

  /** The latest run, whose empty-claim wait {@link #installedEmptyWait} reads. */
  private volatile @Nullable RunState latestRun;

  /**
   * The empty-claim wait of a run: its deadline in {@link System#nanoTime} units, and whether a
   * wake can end it.
   */
  record EmptyWaitView(long deadline, boolean wakeable) {}

  /**
   * Reads the empty-claim wait of the latest run, or {@code null} without one. Only tests read it,
   * and no public API reaches it.
   */
  @Nullable EmptyWaitView installedEmptyWait() {
    RunState run = latestRun;
    if (run == null) {
      return null;
    }
    stateLock.lock();
    try {
      EmptyWait wait = run.emptyWait;
      return wait == null ? null : new EmptyWaitView(wait.deadline, wait.version != null);
    } finally {
      stateLock.unlock();
    }
  }

  /**
   * A test hook that runs when a run ends while a claim statement of the run still holds a permit,
   * so the run's reservation stays open until that statement settles. It is {@code null} in
   * production, and no public API sets it.
   */
  volatile @Nullable Runnable onReservationKeptForClaims;

  /**
   * A test hook that receives each {@code complete_many_and_claim_v2} statement that PostgreSQL
   * accepted. It is {@code null} in production, and no public API sets it.
   */
  volatile @Nullable Consumer<FusedStatement> fusedStatementHook;

  /**
   * A test hook that receives each queue that a plain claim asks, after the worker records the ask
   * and before the claim goes out. A test blocks in it to hold a plain claim in flight. It is
   * {@code null} in production, and no public API sets it.
   */
  volatile @Nullable Consumer<String> beforeQueueClaim;

  /** One fused statement: its completions, its claim limit, and the tasks it claimed. */
  record FusedStatement(int completions, int claimLimit, int claimed) {}

  private void reportFused(int completions, int claimLimit, int claimed) {
    Consumer<FusedStatement> hook = fusedStatementHook;
    if (hook != null) {
      hook.accept(new FusedStatement(completions, claimLimit, claimed));
    }
  }

  private volatile UUID instanceId = UUID.randomUUID();
  private volatile boolean draining;

  private Worker(Builder builder) {
    PgjdbcVersion.require();
    // An invalid WORKHORSE_LOG_LEVEL stops the constructor, also with a logger (ADR 0131, 2).
    this.logSink =
        WorkerLogSink.create(builder.logger, builder.telemetry.telemetry(), builder.environment);
    // A DataSource reports no pool size, so only a declared size can fail this check (ADR 0071,
    // rule 4). An unknown size leaves the check to the readiness check at startup.
    if (builder.poolMaxSize != null && builder.poolMaxSize < MIN_POOL_MAX_SIZE) {
      throw new IllegalArgumentException(
          "Worker needs a pool with a known maximum size of at least "
              + MIN_POOL_MAX_SIZE
              + " connections (found "
              + builder.poolMaxSize
              + "). Give the worker a pool with a maximum size of at least "
              + MIN_POOL_MAX_SIZE
              + ".");
    }
    this.poolMaxSize = builder.poolMaxSize;
    this.dataSource = builder.dataSource;
    this.connections = ConnectionSource.of(dataSource);
    this.queueNames = builder.queues;
    this.queueAskedAt = new AtomicLongArray(queueNames.size());
    this.hostname = localHostname();
    String host = hostname.replaceAll("[^A-Za-z0-9_.-]", "-");
    String suffix = "-" + ProcessHandle.current().pid() + "-" + UUID.randomUUID();
    this.workerId = host.substring(0, Math.min(host.length(), 200 - suffix.length())) + suffix;
    String name = builder.workerName;
    if (name != null
        && (name.isEmpty()
            || name.indexOf(0) >= 0
            || !StandardCharsets.UTF_8.newEncoder().canEncode(name))) {
      throw new IllegalArgumentException(
          "workerName must be non-empty Unicode text without U+0000");
    }
    this.workerName = NameSizeLimitException.check("worker name", name);
    this.concurrency = builder.concurrency;
    // A claim waits for a quarter of the slots, so at most four claims are in flight.
    this.refillBatch = (concurrency + 3) / 4;
    this.cohorts =
        builder.cohorts != null
            ? builder.cohorts
            : defaultCohorts(concurrency, spareConnections(builder));
    if (cohorts > concurrency) {
      throw new IllegalArgumentException("cohorts must be between 1 and concurrency");
    }
    this.slots = new Slots(concurrency, refillBatch, cohorts);
    this.executor = builder.executor;
    this.leaseMs = builder.leaseMs;
    this.heartbeatMs =
        builder.heartbeatMs != null ? builder.heartbeatMs : Math.max(100, leaseMs / 3);
    if (heartbeatMs >= leaseMs) {
      throw new IllegalArgumentException("heartbeat must be positive and less than lease");
    }
    this.pollMs = builder.pollMs != null ? builder.pollMs : DEFAULT_POLL_MS;
    this.notificationPollMs = builder.pollMs != null ? builder.pollMs : NOTIFICATION_POLL_MS;
    this.pollingOnly = builder.pollingOnly;
    this.maintenanceMs = builder.maintenanceMs;
    this.routineMs = builder.routineMs;
    this.registryMs = builder.disableRegistry ? 0 : builder.registryMs;
    this.scheduleNamespaces = builder.scheduleNamespaces;
    this.scheduleCatchupLimit = builder.scheduleCatchupLimit;
    this.shutdownGraceNanos = TimeUnit.MILLISECONDS.toNanos(builder.shutdownGraceMs);
    this.retryDelay = builder.retryDelay;
    this.onRegistrationError = builder.onRegistrationError;
    this.onNotificationError = builder.onNotificationError;
    this.telemetry = new WorkerTelemetry(builder.telemetry.telemetry());
    this.codec = builder.codec;
    // One ordered snapshot of the handlers. The registration records below run code of the
    // application, such as a Builder.logger that registers another handler. That change must not
    // reach this worker or stop the constructor.
    Map<String, Registration> registered = new LinkedHashMap<>(builder.handlers);
    this.handlers = Map.copyOf(registered);
    this.claimTaskTypes = new TreeMap<>(handlers).keySet().toArray(String[]::new);
    Map<String, String> versions = new TreeMap<>();
    Map<String, BatchCoordinator> batches = new HashMap<>();
    for (Map.Entry<String, Registration> entry : handlers.entrySet()) {
      Registration registration = entry.getValue();
      if (registration.version != null) {
        versions.put(entry.getKey(), registration.version);
      }
      BatchOptions options = registration.batchOptions;
      BatchHandler<?> batchHandler = registration.batchHandler;
      if (options != null && batchHandler != null) {
        if (options.maxSize() > concurrency) {
          throw new IllegalArgumentException("maxSize must not exceed worker concurrency");
        }
        batches.put(
            entry.getKey(), new BatchCoordinator(this, entry.getKey(), options, batchHandler));
      }
    }
    this.claimHandlerVersions = versions.isEmpty() ? null : Json.write(versions);
    this.coordinators = Map.copyOf(batches);
    // In the order of registration, as the TypeScript worker writes each record when the
    // application registers the handler. The log format gate compares this order.
    for (Map.Entry<String, Registration> entry : registered.entrySet()) {
      logRegistered(entry.getKey(), entry.getValue().batchOptions);
    }
    // The internal queue writes its records, such as the enqueue records of a task group add of a
    // handler context, to the log sink of this worker.
    this.queue =
        new Queue(
            connections,
            QueueOptions.builder()
                .defaultQueue(queueNames.get(0))
                .codec(codec)
                .telemetry(builder.telemetry)
                .build(),
            logSink);
    this.heartbeat = Heartbeat.dedicated(dataSource);
    this.sdkVersion = SdkVersion.current();
  }

  /**
   * A builder for a worker that claims through {@code dataSource}.
   *
   * <p>Each claim and each other statement borrows a connection for its own duration. Every worker
   * on one {@code DataSource} object shares one dedicated heartbeat connection and one listener
   * connection while it runs. The object itself is the key, by reference identity, so a wrapper of
   * a pool has its own two connections. The pool needs those two held connections plus one for each
   * statement in flight, so at least 3. A starting worker reserves the heartbeat connection, starts
   * its listener, and borrows one ordinary connection for the compatibility query. The reservation
   * and the borrow share one budget, the larger of the heartbeat interval and 5 s, and the listener
   * wait between them does not count against it. If the two steps do not end within the budget, the
   * worker does not start. A worker claims no new task while the heartbeat holds no connection.
   */
  public static Builder builder(DataSource dataSource) {
    return new Builder(dataSource);
  }

  /** The queue that the durable context writes child requests and group adds through. */
  Queue queue() {
    return queue;
  }

  /** The codec of payloads, results, and durable values. */
  JsonCodec codec() {
    return codec;
  }

  /** The worker's ID in the fleet registry. */
  public String workerId() {
    return workerId;
  }

  /** The queues this worker claims from, in claim order. */
  public List<String> queues() {
    return queueNames;
  }

  /** The most tasks this worker runs at once. */
  public int concurrency() {
    return concurrency;
  }

  /** The number of slot cohorts that fast-tier dispatch splits the concurrency into. */
  public int cohorts() {
    return cohorts;
  }

  /**
   * The cohorts of a worker without the option (ADR 0076): one below concurrency 8, and otherwise
   * one for each 8 slots, from 2 to 8. With a declared pool size, the count is then capped at the
   * spare connections, and never below 1. Without one, the count is not capped.
   */
  static int defaultCohorts(int concurrency, @Nullable Integer spareConnections) {
    int cohorts = concurrency < 8 ? 1 : Math.clamp((concurrency + 7) / 8, 2, 8);
    return spareConnections == null ? cohorts : Math.clamp(spareConnections, 1, cohorts);
  }

  /**
   * The pooled connections that stay for cohorts after the listener and the heartbeat connection
   * take theirs, or {@code null} without a declared {@code poolMaxSize}. A {@code DataSource}
   * reports no pool size, so only a declared size can cap the default cohorts (SM-1668).
   */
  private static @Nullable Integer spareConnections(Builder builder) {
    Integer size = builder.poolMaxSize;
    if (size == null) {
      return null;
    }
    return size - (builder.pollingOnly ? 0 : 1) - 1;
  }

  // ---------------------------------------------------------------------------------------------
  // Lifecycle

  /**
   * Claims and runs tasks until {@link #stop}, then drains.
   *
   * @throws ShutdownIncompleteException if a handler still runs after the drain
   * @throws WorkhorseException for the first error that ended the run
   */
  public void run() {
    runFrom(stopVersion.get());
  }

  /**
   * Claims and runs tasks until a claim finds no handled task, then drains. It opens no listener.
   * Before each claim, it runs a maintenance pass when the maintenance interval has elapsed.
   *
   * @return whether a handled task ran
   */
  public boolean runOnce() {
    long version = stopVersion.get();
    runLock.lock();
    runs.incrementAndGet();
    try {
      return runLoop(false, version);
    } finally {
      runs.decrementAndGet();
      runLock.unlock();
    }
  }

  /**
   * Runs {@link #run} on a worker-owned platform thread, and returns at once. If the run ends
   * without a {@link #stop}, the worker writes the type of its error at once, as the event {@code
   * workhorse.worker.run_failed}, and {@link #close} throws the error. A {@link Builder#logger}
   * gets the record at {@code ERROR}, and OpenTelemetry and standard output get it at warn.
   *
   * @throws IllegalStateException if the worker already runs on its own thread
   */
  public void start() {
    long version = stopVersion.get();
    long stopsAtStart = stops.get();
    Thread thread =
        new Thread(
            () -> {
              try {
                runFrom(version);
              } catch (Throwable error) {
                startedFailure.set(error);
                if (stops.get() == stopsAtStart) {
                  // The owner learns of the failure only at close, so report it at once.
                  logFailure(error);
                }
              }
            },
            "workhorse-worker-" + workerId);
    Thread previous = started.get();
    if ((previous != null && previous.isAlive()) || !started.compareAndSet(previous, thread)) {
      throw new IllegalStateException("the worker already runs on its own thread");
    }
    startedFailure.set(null);
    thread.start();
  }

  /** Ends claiming. A running {@link #run} drains its handlers and returns. */
  public void stop() {
    long deadline = System.nanoTime() + shutdownGraceNanos;
    stopDeadline.accumulateAndGet(deadline, (current, next) -> current == NEVER ? next : current);
    stops.incrementAndGet();
    stopVersion.incrementAndGet();
    log(
        System.Logger.Level.INFO,
        "workhorse.worker.stop_requested",
        "Worker stop requested",
        Map.of(
            "workhorse.worker.queues", queueNames, "workhorse.worker.active_slots", active.size()));
    wakeDispatcher();
  }

  /**
   * Stops the worker and waits for the drain. If the worker ran through {@link #start} and its run
   * failed, this method throws that failure.
   */
  @Override
  public void close() {
    stop();
    Thread thread = started.get();
    if (thread != null && !thread.equals(Thread.currentThread())) {
      boolean interrupted = false;
      while (true) {
        try {
          thread.join();
          break;
        } catch (InterruptedException error) {
          interrupted = true;
        }
      }
      if (interrupted) {
        Thread.currentThread().interrupt();
      }
    }
    // Waits for a run on another thread to finish its drain.
    runLock.lock();
    try {
      // Nothing to do while the lock is held.
    } finally {
      runLock.unlock();
    }
    Throwable failure = startedFailure.getAndSet(null);
    if (failure instanceof RuntimeException runtime) {
      throw runtime;
    }
    if (failure instanceof Error error) {
      throw error;
    }
  }

  /** Starts no claim until {@link #resume}. Running handlers continue. */
  public void pause() {
    locallyPaused.set(true);
    log(
        System.Logger.Level.INFO,
        "workhorse.worker.paused",
        "Worker paused locally",
        Map.of("workhorse.worker.queues", queueNames));
    wakeDispatcher();
  }

  /** Ends a local pause. An operator's remote pause stays. */
  public void resume() {
    locallyPaused.set(false);
    log(
        System.Logger.Level.INFO,
        "workhorse.worker.resumed",
        "Worker resumed locally",
        Map.of("workhorse.worker.queues", queueNames));
    wakeDispatcher();
  }

  /** Whether this worker or an operator paused it. */
  public boolean isPaused() {
    return locallyPaused.get() || remotelyPaused.get();
  }

  /**
   * Whether a run of this worker is in progress: from {@link #start} until its thread ends, or from
   * the start of {@link #run} or {@link #runOnce} until it returns or throws, including the drain.
   * The worker counts the runs in progress. A {@link #close} that waits for a run is not a run.
   */
  public boolean isRunning() {
    Thread thread = started.get();
    return (thread != null && thread.isAlive()) || runs.get() > 0;
  }

  /** The stop version that {@link #runFrom} compares with. {@link WorkerProcess} reads it. */
  long stopVersion() {
    return stopVersion.get();
  }

  /**
   * Runs until a {@link #stop} issued after {@code version} was read. The process helper reads the
   * version before it registers its hook, so a signal that arrives before the loop starts still
   * stops it.
   */
  void runFrom(long version) {
    runLock.lock();
    runs.incrementAndGet();
    try {
      runLoop(true, version);
    } finally {
      runs.decrementAndGet();
      runLock.unlock();
    }
  }

  /** Whether {@link #stop} was called after {@code version} was read. */
  private boolean stopRequested(long version) {
    return stopVersion.get() != version;
  }

  /**
   * Whether {@code run} must stop: {@link #stop} was called after the run read its version, or an
   * attempt of the run failed ({@link #stopRun}).
   */
  private boolean stopRequested(RunState run) {
    return run.failed || stopRequested(run.version);
  }

  // ---------------------------------------------------------------------------------------------
  // Run loop

  /** The state of one run that handler and claim threads share with the dispatch loop. */
  private static final class RunState {
    final long version;
    final List<Throwable> errors = new CopyOnWriteArrayList<>();
    final List<Throwable> maintenanceErrors = new CopyOnWriteArrayList<>();
    final ConcurrentLinkedQueue<ClaimResult> results = new ConcurrentLinkedQueue<>();

    /**
     * False once the dispatch loop stops its wait for the claims in flight, at the end of the run's
     * claims. A claim of the run that returns later, ordinary or fused, is abandoned: it releases
     * its slots, and its tasks do not run. It changes under the state lock.
     */
    final AtomicBoolean claimsOpen = new AtomicBoolean(true);

    final long generation;

    /**
     * True once an attempt of this run failed. It ends this run only ({@link #stopRequested}), so a
     * failure of an attempt that outlived its run cannot stop a later run.
     */
    volatile boolean failed;

    /**
     * The heartbeat reservation of this run, or {@code null} until the run has it. The claim gate
     * of the run reads it ({@link #gateOpen}), so a claim or a completion of this run never reads
     * the reservation of a later run.
     */
    volatile Heartbeat.@Nullable Reservation reservation;

    /** Guards {@link #claimPermits} and the change of {@link #ended}. */
    final ReentrantLock permitLock = new ReentrantLock();

    /**
     * The claim statements of this run, ordinary or fused, that passed the claim gate and have not
     * settled. Each holds the reservation open. It changes under {@link #permitLock}.
     */
    int claimPermits;

    /** True once the run gave up its reservation ({@link #endReservation}). */
    volatile boolean ended;

    // The dispatch progress of this run. Each field changes under the state lock, because
    // fast-tier completions read and change it too.
    Listener.@Nullable Subscription listener;
    int empty;
    // Whether the subscription was live when the run chose its last wait.
    boolean listenedAtLastWait;
    @Nullable EmptyWait emptyWait;
    // Whether the run is the continuous loop. Only that loop claims again in a release run.
    boolean continuous;
    // The claims in a row that released every task they claimed (ADR 0126).
    final ReleaseRun releaseRun = new ReleaseRun();
    boolean passEnded;
    boolean claimedAny;
    @Nullable RuntimeException claimError;
    // True when a completion skipped its fused refill so that a plain claim can ask the other
    // queues. The next plain claim clears it, so only one completion at a time skips its refill.
    boolean fairnessSkipPending;

    /** False once the dispatch loop ends, so completions stop claiming with it. */
    boolean open = true;

    @Nullable Thread maintenance;

    /**
     * The end of the shutdown grace, a {@link System#nanoTime} value. The run loop sets it when it
     * stops claiming, and every later step of the stop waits until it at most.
     */
    long deadline;

    RunState(long version, long generation) {
      this.version = version;
      this.generation = generation;
    }

    /**
     * The claim gate of the run: whether a claim of the run, ordinary or fused, can go out now. It
     * is open while the run has not ended, the stop has not abandoned its claims, and its own
     * heartbeat reservation holds a usable connection.
     */
    boolean gateOpen() {
      Heartbeat.Reservation held = reservation;
      return !ended && claimsOpen.get() && held != null && held.connected();
    }

    /**
     * Takes a claim permit when the claim gate is open, and returns whether it did. The check and
     * the permit are one step, so a run that ends after the check keeps its reservation until the
     * claim settles.
     */
    boolean acquireClaimPermit() {
      permitLock.lock();
      try {
        if (!gateOpen()) {
          return false;
        }
        claimPermits++;
        return true;
      } finally {
        permitLock.unlock();
      }
    }

    /** Gives back a claim permit. The last permit of an ended run closes its reservation. */
    void releaseClaimPermit() {
      Heartbeat.Reservation close = null;
      permitLock.lock();
      try {
        claimPermits--;
        if (ended && claimPermits == 0) {
          close = reservation;
        }
      } finally {
        permitLock.unlock();
      }
      if (close != null) {
        close.close();
      }
    }

    /**
     * Ends the run's hold on its reservation, and closes the gate. With no claim permit active, the
     * reservation closes now. Otherwise the last permit closes it when its statement settles, and
     * this method returns {@code true}. Nothing waits for that, so the stop time does not change.
     */
    boolean endReservation() {
      Heartbeat.Reservation close;
      permitLock.lock();
      try {
        ended = true;
        if (claimPermits > 0) {
          return true;
        }
        close = reservation;
      } finally {
        permitLock.unlock();
      }
      if (close != null) {
        close.close();
      }
      return false;
    }
  }

  /**
   * The claim permit of one claim statement of a run. The first {@link #admit} takes a permit when
   * the run's claim gate is open. A resend after a deadlock reads the gate again, and keeps the
   * permit. {@link #release} gives the permit back once the statement settled, so the run's
   * reservation stays held from the gate check until the result arrives.
   */
  private static final class ClaimPermit {
    private final RunState run;
    private boolean held;

    ClaimPermit(RunState run) {
      this.run = run;
    }

    /** Whether the statement can claim now. */
    boolean admit() {
      if (!held) {
        held = run.acquireClaimPermit();
        return held;
      }
      return run.gateOpen();
    }

    void release() {
      if (held) {
        held = false;
        run.releaseClaimPermit();
      }
    }
  }

  /**
   * The worker's slot accounting, which the dispatch loop and fast-tier completions share. Every
   * field changes under {@link #stateLock}. A slot is busy while its task is admitted, reserved
   * while a claim for it is in flight, and handed over once a completion claimed a task into it.
   * Handed-over slots count as free, because the task that fills them is already admitted. On the
   * fast tier the slots split into cohorts (ADR 0076). The accounting outlives a run, so a handler
   * that an incomplete stop abandoned keeps its slot in the next run.
   */
  private static final class Slots {
    final int concurrency;
    final int refillBatch;
    final int[] capacity;
    final int[] busy;
    final int[] handedOver;
    final int[] reserved;
    final int[] claims;
    int busyTotal;
    int handedOverTotal;
    int reservedTotal;
    int wholeClaims;

    Slots(int concurrency, int refillBatch, int cohorts) {
      this.concurrency = concurrency;
      this.refillBatch = refillBatch;
      // Spreads the remainder over the first cohorts, so sizes differ by at most one slot.
      this.capacity = new int[cohorts];
      for (int cohort = 0; cohort < cohorts; cohort++) {
        capacity[cohort] = concurrency / cohorts + (cohort < concurrency % cohorts ? 1 : 0);
      }
      this.busy = new int[cohorts];
      this.handedOver = new int[cohorts];
      this.reserved = new int[cohorts];
      this.claims = new int[cohorts];
    }

    int free() {
      return concurrency - busyTotal + handedOverTotal - reservedTotal;
    }

    int cohortFree(int cohort) {
      return capacity[cohort] - busy[cohort] + handedOver[cohort] - reserved[cohort];
    }

    /** The cohort with the most free slots, the lowest index on a tie. */
    int roomiest() {
      int best = 0;
      for (int cohort = 1; cohort < capacity.length; cohort++) {
        if (cohortFree(cohort) > cohortFree(best)) {
          best = cohort;
        }
      }
      return best;
    }
  }

  /**
   * One plain claim: its limit, its cohort ({@link #WHOLE} for the whole worker), and the slots it
   * reserved in that cohort.
   */
  private record ClaimPlan(int limit, int cohort, int cohortLimit) {}

  private static final int WHOLE = -1;

  /** What one claim returned. */
  private record ClaimResult(
      ClaimPlan plan, List<Claimed> claimed, long wakeVersion, @Nullable RuntimeException error) {}

  interface TierCheck {
    boolean fast(boolean permitted);
  }

  /**
   * One claimed task with its payload text, the monotonic time its claim left, its tier read, and
   * whether a fast-tier statement claimed it. Only such a task completes through the fused
   * statement.
   */
  record Claimed(
      ClaimedTask task, String payload, long startedAt, TierCheck fastTier, boolean fastClaimed) {}

  /**
   * One shared, deferred read of whether a queue is on the fast tier, for the tasks of one {@code
   * claim_many_v2} call. That function claims a fast-tier queue through {@code fast_claim_v2}, so a
   * queue that moved to the fast tier during the probe interval returns tasks with no tier marker.
   * A handler's first durable call runs the read, once the heartbeat renews the lease, and not the
   * claim, where a slow read would spend leases that nothing renews yet. The tier cannot change
   * while the queue has live tasks, so one read holds for every task of the claim. A failed read is
   * not kept, so the next durable call reads again. A fast answer ends the probe interval.
   */
  private final class TierRead {
    private final String queueName;
    private final ReentrantLock lock = new ReentrantLock();
    private @Nullable Boolean fast;

    TierRead(String queueName) {
      this.queueName = queueName;
    }

    boolean fast(boolean permitted) {
      lock.lock();
      try {
        if (fast == null) {
          boolean found = false;
          List<Row> controls =
              permitted
                  ? permitStatement(connection -> Sql.rows(connection, SqlCatalogue.QUEUE_CONTROL))
                  : rows(SqlCatalogue.QUEUE_CONTROL);
          for (Row control : controls) {
            if (queueName.equals(control.text("queue_name"))) {
              found = "fast".equals(control.text("tier"));
            }
          }
          if (found) {
            markFastTier(queueName);
          }
          fast = found;
        }
        return fast;
      } finally {
        lock.unlock();
      }
    }
  }

  /**
   * An empty-claim wait. A {@code null} version marks a release wait, which a wake does not end.
   */
  private record EmptyWait(long deadline, @Nullable Long version) {}

  private boolean runLoop(boolean continuous, long version) {
    try {
      return runLoopOnce(continuous, version);
    } finally {
      // The deadline belongs to this run's stop. Without the reset, a stop that reaches the next
      // run before its stop check would keep this run's expired deadline.
      stopDeadline.set(NEVER);
    }
  }

  /**
   * Starts the state of a new run. Under {@link #registryLock}, it moves the generation on and
   * clears the registry state of the earlier run. A registry response applies under the same lock,
   * and only to the generation that sent it, so a late response of an earlier run cannot change the
   * state of this run.
   */
  private RunState startRun(long version) {
    RunState run;
    registryLock.lock();
    try {
      run = new RunState(version, generation.incrementAndGet());
      latestRun = run;
      registered.set(false);
      remotelyPaused.set(false);
      // Each run writes its first registration record, also when the deregistration of the run
      // before did not clear the saved state.
      loggedRegistration = null;
    } finally {
      registryLock.unlock();
    }
    Runnable hook = afterRunStarted;
    if (hook != null) {
      hook.run();
    }
    return run;
  }

  private boolean runLoopOnce(boolean continuous, long version) {
    if (!stopRequested(version)) {
      Runnable hook = beforeDeadlineReset;
      if (hook != null) {
        hook.run();
      }
      stopDeadline.set(NEVER);
    }
    RunState run = startRun(version);
    run.continuous = continuous;
    // As in TypeScript, a run writes its start record first: before the readiness check and before
    // the first registration. A one-pass call is not a run, so it writes no start and no stop
    // record.
    if (continuous) {
      log(
          System.Logger.Level.INFO,
          "workhorse.worker.started",
          "Worker started",
          Map.of(
              "workhorse.worker.concurrency", concurrency, "workhorse.worker.queues", queueNames));
    }
    // ADR 0071 rule 3: within one startup budget, the worker reserves the heartbeat connection,
    // and then borrows one ordinary connection for the compatibility check. The heartbeat
    // connection comes first, so the listener and the claims cannot take the last connections of
    // the pool from it. The listener starts between the two steps, so the check proves a free
    // connection beside both reserved ones. The budget is computed once, and its end moves later
    // by the time of the listener wait, which is best effort and uses none of the budget.
    boolean listens = continuous && !pollingOnly;
    long startupDeadline = System.nanoTime() + startupBudgetNanos();
    Heartbeat.Reservation reservation = reserveHeartbeat(run, startupDeadline, listens);
    if (reservation == null) {
      return stoppedBeforeStart(continuous);
    }
    Listener.Subscription listener = null;
    long listenerSubscribedAt = 0;
    boolean ready = false;
    try {
      if (listens) {
        AtomicBoolean listenerFailed = new AtomicBoolean();
        Consumer<Throwable> errors = onNotificationError;
        listenerSubscribedAt = System.nanoTime();
        listener =
            Listener.shared(dataSource)
                .subscribe(
                    queueNames,
                    this::notifyWake,
                    error -> {
                      listenerFailed.set(true);
                      callReporter("onNotificationError", errors, error);
                    });
        // The listener may wait as long as the budget has left, and the readiness check then
        // still has that time.
        long listenerStart = System.nanoTime();
        long left = Math.max(0, startupDeadline - listenerStart);
        awaitListener(listener, listenerFailed, run, listenerStart + left);
        startupDeadline += System.nanoTime() - listenerStart;
      }
      // Every step before the claims waits only until the stop deadline, so a stalled statement
      // cannot keep a stop from its drain.
      ready = checkReadiness(run, startupDeadline, listens);
    } finally {
      if (!ready) {
        if (listener != null) {
          listener.close(System.nanoTime());
        }
        run.endReservation();
      }
    }
    if (!ready) {
      return stoppedBeforeStart(continuous);
    }
    instanceId = UUID.randomUUID();
    draining = false;
    boolean claimedAny;
    int abandoned;
    try {
      // As in TypeScript, a run without a notification subscription warns once immediately, also
      // when the application configured polling only. A run with a subscription measures the
      // startup grace period from subscription creation, and warns immediately if the listener
      // drops after connecting.
      if (continuous && !stopRequested(run)) {
        if (listener == null) {
          logPollingOnly();
        } else {
          long remainingGrace =
              Math.max(0L, listenerSubscribedAt + LISTENER_STARTUP_GRACE_NANOS - System.nanoTime());
          pollingMonitor =
              new PollingOnlyMonitor(remainingGrace, listener::isListening, this::logPollingOnly);
        }
      }
      step(
          () -> joinQuietly(registryStep(() -> refreshRegistration(true, run.generation))),
          run,
          "registration");
      if (continuous && !stopRequested(run)) {
        // ADR 0078: a long-running worker starts its first claim beside its startup maintenance.
        startMaintenance(run);
      }
      claimedAny = dispatch(continuous, run, listener);
    } finally {
      if (run.deadline == 0) {
        run.deadline = shutdownDeadline(run);
      }
      // The total stop time is the grace plus one unwind window. Every wait below ends by then.
      long end = run.deadline + UNWIND_WINDOW_NANOS;
      Thread maintenance = run.maintenance;
      if (maintenance != null) {
        joinUntil(maintenance, run.deadline, "maintenance");
      }
      PollingOnlyMonitor monitor = pollingMonitor;
      pollingMonitor = null;
      if (monitor != null) {
        monitor.stop(end);
      }
      if (listener != null) {
        listener.close(Math.min(end, System.nanoTime() + LISTENER_CLOSE_NANOS));
      }
      try {
        draining = true;
        joinUntil(
            registryStep(() -> refreshRegistration(true, run.generation)),
            run.deadline,
            "draining registration");
        abandoned = drain(run.deadline, end);
      } finally {
        // The drain has ended, so no handler of this run renews a lease any more. A claim statement
        // that passed the gate before the stop abandoned it keeps the reservation until its result
        // arrives. The heartbeat gives its connection back to the pool when no other worker on the
        // DataSource runs.
        if (run.endReservation()) {
          Runnable hook = onReservationKeptForClaims;
          if (hook != null) {
            hook.run();
          }
        }
      }
      // The deregistration waits for the draining registration, so a late registration cannot
      // recreate the row of a stopped worker. It ends with the total stop time, so a full pool
      // cannot hold the stop longer. A deregistration that comes later still runs.
      UUID stoppedInstance = instanceId;
      joinUntil(
          registryStep(() -> deregister(run.generation, stoppedInstance)), end, "deregistration");
    }
    if (abandoned > 0) {
      throw new ShutdownIncompleteException(abandoned);
    }
    if (!run.maintenanceErrors.isEmpty()) {
      throw unchecked(run.maintenanceErrors.get(0));
    }
    if (!run.errors.isEmpty()) {
      throw unchecked(run.errors.get(0));
    }
    // As in TypeScript, only a run that ends without an error writes the stop record.
    if (continuous) {
      logStopped(abandoned);
    }
    return claimedAny;
  }

  /**
   * Ends a run that a stop ended before its readiness check ended. The run ends without an error,
   * and TypeScript then writes the stop record, so this run writes it too. Returns false: the run
   * claimed nothing.
   */
  private boolean stoppedBeforeStart(boolean continuous) {
    if (continuous) {
      logStopped(0);
    }
    return false;
  }

  private void logStopped(int activeSlots) {
    log(
        System.Logger.Level.INFO,
        "workhorse.worker.stopped",
        "Worker stopped",
        Map.of(
            "workhorse.worker.queues", queueNames, "workhorse.worker.active_slots", activeSlots));
  }

  /**
   * Keeps the slots full without one serial claim round trip for each task (ADR 0076). A claim
   * reserves the slots it asks for, so claimed tasks never exceed the concurrency. With no claim in
   * flight, any free slot starts one. While one is in flight, another starts only once the free
   * slots reach the refill batch, so a busy worker claims in batches. A fast-tier completion claims
   * too, from the same accounting (ADR 0077). On the fast tier the slots split into cohorts, and
   * plain claims leave one at a time, each for the roomiest cohort.
   */
  private boolean dispatch(
      boolean continuous, RunState run, Listener.@Nullable Subscription listener) {
    stateLock.lock();
    try {
      run.listener = listener;
    } finally {
      stateLock.unlock();
    }
    // A queue counts as asked when the run starts, so the first completions keep their refills.
    long runStartedAt = System.nanoTime();
    for (int index = 0; index < queueNames.size(); index++) {
      queueAskedAt.set(index, runStartedAt);
    }
    int inFlight = 0;
    try {
      while (true) {
        wake.reset();
        ClaimResult result;
        while ((result = run.results.poll()) != null) {
          inFlight--;
          settleClaim(result, run);
        }
        refreshRegistrationIfDue(run);
        RuntimeException claimError;
        boolean passEnded;
        int empty;
        EmptyWait emptyWait;
        stateLock.lock();
        try {
          claimError = run.claimError;
          passEnded = run.passEnded;
          empty = run.empty;
          emptyWait = run.emptyWait;
        } finally {
          stateLock.unlock();
        }
        if (stopRequested(run)
            || !run.errors.isEmpty()
            || claimError != null
            || !run.maintenanceErrors.isEmpty()) {
          break;
        }
        if (!continuous && passEnded) {
          break;
        }
        if (isPaused()) {
          pauseObservations.incrementAndGet();
          if (!continuous) {
            break;
          }
          // A pause ends the empty wait, so a resume claims at once. A release wait ignores the
          // wake of the resume, so it must end here.
          stateLock.lock();
          try {
            run.emptyWait = null;
          } finally {
            stateLock.unlock();
          }
          wake.await(dispatchWait(run));
          continue;
        }
        if (emptyWait != null) {
          long remaining = emptyWait.deadline - System.nanoTime();
          Long seen = emptyWait.version;
          if (remaining <= 0 || (seen != null && seen != wake.version())) {
            stateLock.lock();
            try {
              if (emptyWait.equals(run.emptyWait)) {
                run.emptyWait = null;
              }
            } finally {
              stateLock.unlock();
            }
          } else {
            wake.await(remaining);
          }
          continue;
        }
        if (!claimGateOpen(run)) {
          // The claim gate is closed. A pass of runOnce ends here, so it does not wait for the
          // database. A long run waits for the replacement connection, whose arrival wakes this
          // loop, and its maintenance still runs.
          if (!continuous) {
            break;
          }
          startMaintenance(run);
        } else if (planClaim(inFlight, run) != null) {
          if (continuous) {
            startMaintenance(run);
          } else {
            if (!step(() -> maintenanceStep(run), run, "maintenance")) {
              break;
            }
          }
          ClaimPlan plan;
          long wakeVersion = wake.version();
          while ((plan = reserveClaim(inFlight, run)) != null) {
            inFlight++;
            startClaim(plan, wakeVersion, empty > 0, run);
          }
        }
        wake.await(dispatchWait(run));
      }
    } finally {
      run.deadline = shutdownDeadline(run);
      stateLock.lock();
      try {
        run.open = false;
      } finally {
        stateLock.unlock();
      }
      // Tasks that an in-flight claim returns hold leases, so they run before the drain. The wait
      // ends at the shutdown deadline, but it lasts one unwind window at least, so a zero grace
      // still takes a claim that is about to return. A claim that returns later is not run: its
      // leases expire, and recovery returns its tasks to the queue.
      long now = System.nanoTime();
      long claimDeadline =
          Math.min(
              now + Math.max(run.deadline - now, UNWIND_WINDOW_NANOS),
              run.deadline + UNWIND_WINDOW_NANOS);
      while (inFlight > 0) {
        ClaimResult result = run.results.poll();
        if (result == null) {
          long remaining = claimDeadline - System.nanoTime();
          if (remaining <= 0) {
            log(
                System.Logger.Level.WARNING,
                "workhorse.worker.claims_abandoned",
                "Claims still in flight at the shutdown deadline were abandoned",
                Map.of(Names.WORKER_CLAIMS, inFlight));
            closeClaims(run);
            releaseLateClaims(run);
            break;
          }
          wake.reset();
          if (run.results.isEmpty()) {
            wake.await(Math.min(remaining, IDLE_CHECK_NANOS));
          }
          continue;
        }
        inFlight--;
        settleClaim(result, run);
      }
      // The claim wait has ended. A fused claim of this run that returns later is abandoned as an
      // ordinary claim is, so no handler of this run starts after its drain.
      closeClaims(run);
    }
    stateLock.lock();
    try {
      if (run.claimError != null) {
        throw run.claimError;
      }
      return run.claimedAny;
    } finally {
      stateLock.unlock();
    }
  }

  /**
   * Whether the stop of {@code run} has passed its deadline. Each startup wait ends then, as in
   * {@link #step}.
   */
  private BooleanSupplier stopDeadlinePassed(RunState run) {
    return () -> {
      long stop = stopDeadline(run);
      return stop != NEVER && System.nanoTime() - stop >= 0;
    };
  }

  /** Logs a startup wait that a stop ended, as {@link #step} logs a stop step. */
  private void logStopStep(String name) {
    log(
        System.Logger.Level.WARNING,
        "workhorse.worker.stop_step_abandoned",
        "A stop step did not finish before the shutdown deadline",
        Map.of(Names.WORKER_STOP_STEP, name));
  }

  /**
   * Reports {@code count} late renewals of one heartbeat round: one count each in {@code
   * workhorse.worker.heartbeat.late_renewal}, and one warning. The record states the smallest
   * margin in whole milliseconds, rounded down and at least 0 (SM-2103).
   */
  private void reportLateRenewals(int count, long marginNanos) {
    try {
      WorkerTelemetry.heartbeatLateRenewals(telemetry.telemetry(), count);
    } catch (RuntimeException ignored) {
      // OpenTelemetry failed.
    }
    log(
        System.Logger.Level.WARNING,
        "workhorse.worker.heartbeat_late",
        "Worker renewed leases with less than one heartbeat interval left",
        Map.of(
            Names.TASK_COUNT,
            count,
            Names.HEARTBEAT_MARGIN_MS,
            Math.max(0, TimeUnit.NANOSECONDS.toMillis(marginNanos)),
            Names.HEARTBEAT_INTERVAL_MS,
            heartbeatMs));
  }

  /**
   * Starts the timer of one maintenance pass or claim statement, and returns the action that
   * cancels it. If the statement still runs after {@code shutdownGrace}, the timer logs one warning
   * with the time waited, so a lock wait names its statement. The caller cancels the timer when the
   * statement returns or fails. The warning does not end, fail, or delay the statement. A zero
   * grace starts no timer, because every statement would pass it.
   */
  private Runnable watchStatement(String statement) {
    if (shutdownGraceNanos == 0) {
      return () -> {};
    }
    long startedAt = System.nanoTime();
    ScheduledFuture<?> timer =
        STATEMENT_TIMERS.schedule(
            () -> {
              try {
                log(
                    System.Logger.Level.WARNING,
                    "workhorse.worker.statement_slow",
                    "Worker statement is still waiting after the stop budget",
                    Map.of(
                        "workhorse.worker.statement",
                        statement,
                        "workhorse.worker.elapsed_ms",
                        TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedAt)));
              } catch (RuntimeException ignored) {
                // A failed log record must not change the statement.
              }
            },
            shutdownGraceNanos,
            TimeUnit.NANOSECONDS);
    return () -> timer.cancel(false);
  }

  /**
   * The size rule, the size that the worker knows, and the next step, which a startup refusal
   * names. The text does not name the removed heartbeat opt-out. {@code listens} is whether the
   * worker uses the shared listener.
   */
  private String startupBudget(boolean listens) {
    String rule =
        listens
            ? " All workers on one DataSource object share one heartbeat connection and one"
                + " listener connection, so the pool needs at least 3 connections: the listener,"
                + " the heartbeat, and one for each statement in flight."
            : " All workers on one DataSource object share one heartbeat connection, so the pool"
                + " needs at least 2 connections: the heartbeat and one for each statement in"
                + " flight.";
    String size =
        poolMaxSize != null
            ? " The declared poolMaxSize is " + poolMaxSize + "."
            : " The DataSource reports no pool size, and no poolMaxSize is declared.";
    return rule + size + " Grow the pool, or check that the database accepts connections.";
  }

  /**
   * Reserves the heartbeat connection that the worker shares with every worker on its {@code
   * DataSource} object, and waits for it until {@code deadline}, the end of the startup budget (ADR
   * 0071). The wait does not depend on the timeout of the pool. As in {@link #step}, a stop ends
   * the wait when the stop passes its deadline, and the method then returns {@code null}.
   *
   * @throws WorkhorseException if the pool gives no connection within the budget
   */
  private Heartbeat.@Nullable Reservation reserveHeartbeat(
      RunState run, long deadline, boolean listens) {
    long budgetMs = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime());
    Heartbeat.Reservation reservation =
        heartbeat.reserve(TimeUnit.MILLISECONDS.toNanos(heartbeatMs), this::wakeDispatcher);
    BooleanSupplier stopped = stopDeadlinePassed(run);
    if (reservation.await(deadline, stopped)) {
      run.reservation = reservation;
      heartbeatReservation = reservation;
      return reservation;
    }
    Throwable failure = reservation.lastFailure();
    reservation.close();
    // A stopping worker does not report a start failure.
    if (stopRequested(run)) {
      if (stopped.getAsBoolean()) {
        logStopStep("heartbeat reservation");
      }
      return null;
    }
    String message =
        "The worker got no heartbeat connection from its DataSource ("
            + dataSource
            + ") within its startup budget of "
            + budgetMs
            + " ms, so it does not start."
            + startupBudget(listens);
    throw failure == null
        ? new WorkhorseException(message)
        : new WorkhorseException(message, failure);
  }

  /**
   * The startup budget, {@code max(heartbeat, 5 s)}. The heartbeat reservation and the readiness
   * check share it. The listener wait between them uses none of it.
   */
  private long startupBudgetNanos() {
    return TimeUnit.MILLISECONDS.toNanos(Math.max(heartbeatMs, STARTUP_BUDGET_FLOOR_MS));
  }

  /**
   * Waits until the shared listener holds its connection or listens, until it reports a failure, or
   * until {@code deadline}, the end of the time that the startup budget has left. The readiness
   * check then sees the pool without the listener's connection. A {@code LISTEN} that is still in
   * flight does not hold the start. The listener is best effort: if it does not listen yet, the
   * worker polls, and the listener keeps trying in the background. The run has a subscription, so
   * it logs no polling warning, as in TypeScript.
   */
  private void awaitListener(
      Listener.Subscription listener, AtomicBoolean failed, RunState run, long deadline) {
    BooleanSupplier stopped = stopDeadlinePassed(run);
    while (!listener.isListening()
        && !listener.holdsConnection()
        && !failed.get()
        && !stopped.getAsBoolean()
        && deadline - System.nanoTime() > 0) {
      try {
        TimeUnit.NANOSECONDS.sleep(Math.min(deadline - System.nanoTime(), IDLE_CHECK_NANOS));
      } catch (InterruptedException interrupted) {
        Thread.currentThread().interrupt();
        return;
      }
    }
  }

  private void logPollingOnly() {
    log(
        System.Logger.Level.WARNING,
        "workhorse.worker.polling_only",
        "Worker has no notification listener and dispatches by polling",
        Map.of(
            "workhorse.worker.id",
            workerId,
            "workhorse.worker.queues",
            queueNames,
            "workhorse.worker.pool_max_size",
            poolMaxSize != null ? poolMaxSize : "unknown"));
  }

  /**
   * A readiness check and its failure. A check that outlives a refused start, because the pool has
   * not given it a connection yet, serves the next start of the worker, so restarts do not add
   * checks that wait in the pool.
   */
  private record ReadinessCheck(Thread thread, AtomicReference<@Nullable Throwable> failure) {}

  private volatile @Nullable ReadinessCheck readinessCheck;

  /**
   * The readiness check of ADR 0071: while the reserved connections are held, it borrows one
   * ordinary connection, runs the compatibility query, and returns the connection at once. It ends
   * by {@code deadline}, the end of the startup budget. A borrow that the pool gives later belongs
   * to the check's own thread, which runs its query and returns the connection. Returns {@code
   * false} when a stop passed its deadline first.
   *
   * @throws CompatibilityException if the schema is not compatible
   * @throws WorkhorseException if the pool gives no connection within the budget, or the check
   *     fails in another way, with that failure as the cause
   */
  private boolean checkReadiness(RunState run, long deadline, boolean listens) {
    long budgetMs = Math.max(heartbeatMs, STARTUP_BUDGET_FLOOR_MS);
    ReadinessCheck current = readinessCheck;
    if (current == null || !current.thread.isAlive()) {
      AtomicReference<@Nullable Throwable> outcome = new AtomicReference<>();
      current =
          new ReadinessCheck(
              Thread.ofVirtual()
                  .name("workhorse-readiness-check")
                  .start(
                      () -> {
                        try {
                          queue.assertCompatible();
                        } catch (Throwable error) {
                          outcome.set(error);
                        }
                      }),
              outcome);
      readinessCheck = current;
    }
    Thread check = current.thread;
    AtomicReference<@Nullable Throwable> failure = current.failure;
    BooleanSupplier stopped = stopDeadlinePassed(run);
    boolean interrupted = false;
    try {
      while (check.isAlive()) {
        if (stopped.getAsBoolean()) {
          logStopStep("compatibility check");
          return false;
        }
        long remaining = deadline - System.nanoTime();
        if (remaining <= 0) {
          if (stopRequested(run)) {
            return false;
          }
          throw new WorkhorseException(
              "The worker got no ordinary connection from its DataSource ("
                  + dataSource
                  + ") for its startup check within its startup budget of "
                  + budgetMs
                  + " ms, while it held its reserved connections, so it does not start."
                  + startupBudget(listens));
        }
        try {
          check.join(Duration.ofNanos(Math.min(remaining, IDLE_CHECK_NANOS)));
        } catch (InterruptedException error) {
          interrupted = true;
        }
      }
    } finally {
      if (interrupted) {
        Thread.currentThread().interrupt();
      }
    }
    Throwable error = failure.get();
    if (error instanceof CompatibilityException refusal) {
      throw refusal;
    }
    if (error != null) {
      // A pool can refuse the borrow before the budget ends, for example at its own checkout
      // timeout. The refusal then names the pool rule too, and keeps the pool error as its cause.
      throw new WorkhorseException(
          "The startup check of the worker failed on its DataSource ("
              + dataSource
              + "), while it held its reserved connections, so it does not start."
              + startupBudget(listens),
          error);
    }
    return true;
  }

  /**
   * Whether the heartbeat holds its connection for the latest run, so it can renew a new lease. A
   * test reads it to know that the claim gate is closed.
   */
  boolean heartbeatConnected() {
    Heartbeat.Reservation reservation = heartbeatReservation;
    return reservation == null || reservation.connected();
  }

  /**
   * The claim gate of {@code run}: whether a claim of the run, ordinary or fused, can go out now.
   * It is open while the run's own heartbeat reservation holds a usable connection, the run has not
   * ended, and the stop has not abandoned the run's claims. While the gate is closed, the run
   * starts no claim, and the installed replacement wakes the dispatch loop. A claim or a completion
   * that outlives its run thus never claims with the reservation of a later run. A statement that
   * passed the gate holds a {@link ClaimPermit} until it settles.
   */
  private static boolean claimGateOpen(RunState run) {
    return run.gateOpen();
  }

  private @Nullable ClaimPlan planClaim(int inFlight, RunState run) {
    stateLock.lock();
    try {
      return claimPlan(inFlight, run);
    } finally {
      stateLock.unlock();
    }
  }

  /**
   * Plans the next plain claim and reserves its slots under one lock, so a fused completion cannot
   * reserve the same free slots in between.
   */
  private @Nullable ClaimPlan reserveClaim(int inFlight, RunState run) {
    stateLock.lock();
    try {
      ClaimPlan plan = claimPlan(inFlight, run);
      if (plan != null) {
        run.fairnessSkipPending = false;
        slots.reservedTotal += plan.limit;
        if (plan.cohort == WHOLE) {
          slots.wholeClaims++;
        } else {
          slots.claims[plan.cohort]++;
          slots.reserved[plan.cohort] += plan.cohortLimit;
        }
      }
      return plan;
    } finally {
      stateLock.unlock();
    }
  }

  /** Gives back the slots a plain claim reserved. The caller holds {@link #stateLock}. */
  private void unreserve(ClaimPlan plan) {
    slots.reservedTotal -= plan.limit;
    if (plan.cohort == WHOLE) {
      slots.wholeClaims--;
    } else {
      slots.claims[plan.cohort]--;
      slots.reserved[plan.cohort] -= plan.cohortLimit;
    }
  }

  /**
   * Plans the next plain claim, or returns {@code null}. With one cohort, or while a queue answers
   * on the full tier, a claim takes every free slot of the worker. Otherwise one claim at a time
   * leaves, for the roomiest cohort. The caller holds {@link #stateLock}.
   */
  private @Nullable ClaimPlan claimPlan(int inFlight, RunState run) {
    int free = slots.free();
    if (free <= 0 || !claimGateOpen(run)) {
      return null;
    }
    if (cohorts == 1 || !fullTierUntil.isEmpty()) {
      if (inFlight > 0 && free < slots.refillBatch) {
        return null;
      }
      return new ClaimPlan(free, WHOLE, free);
    }
    if (inFlight > 0) {
      return null;
    }
    int cohort = slots.roomiest();
    int cohortLimit = Math.min(free, slots.cohortFree(cohort));
    if (fastTierQueues.containsAll(queueNames)) {
      return cohortLimit > 0 ? new ClaimPlan(cohortLimit, cohort, cohortLimit) : null;
    }
    // A claim that still has to learn a queue's tier reserves every free slot, so a queue that
    // answers on the full tier fills them all.
    return new ClaimPlan(free, cohort, Math.max(0, cohortLimit));
  }

  /**
   * Admits the tasks one claim returned, gives back its unused slots, and records whether it made
   * progress.
   */
  private void settleClaim(ClaimResult result, RunState run) {
    stateLock.lock();
    try {
      unreserve(result.plan);
      // A claimed task holds a lease, so it runs even when the loop is stopping or failed.
      for (Claimed claimed : result.claimed) {
        admit(claimed, result.plan.cohort, run);
      }
      settleClaimProgress(run, result.claimed, result.wakeVersion, result.error);
    } finally {
      stateLock.unlock();
    }
  }

  /** Records whether a returned plain claim made progress. The caller holds {@link #stateLock}. */
  private void settleClaimProgress(
      RunState run, List<Claimed> claimed, long wakeVersion, @Nullable RuntimeException error) {
    if (error instanceof IsolationLevelException isolation) {
      // The pool runs above read committed. The worker logs it and claims again after the wait.
      log(
          System.Logger.Level.WARNING,
          "workhorse.worker.claim_isolation",
          "Claims need read committed isolation; configure the pool at read committed",
          Map.of(Names.ISOLATION_LEVEL, isolation.isolationLevel()));
      run.empty++;
      run.emptyWait = new EmptyWait(System.nanoTime() + dispatchWait(run), null);
      return;
    }
    if (error != null) {
      if (run.claimError == null) {
        run.claimError = error;
      }
      return;
    }
    boolean handled = false;
    for (Claimed task : claimed) {
      handled |= handlers.containsKey(task.task.type());
    }
    if (handled) {
      run.empty = 0;
      run.claimedAny = true;
      run.emptyWait = null;
      run.releaseRun.end();
      return;
    }
    // A claim that only handed its tasks back made no progress, so a single pass ends.
    run.passEnded = true;
    List<UUID> released = new ArrayList<>(claimed.size());
    for (Claimed task : claimed) {
      released.add(task.task.id());
    }
    ReleaseRun.Step step = run.releaseRun.settle(released, run.continuous);
    if (step == ReleaseRun.Step.CLAIM_AGAIN) {
      return;
    }
    run.empty++;
    long deadline = System.nanoTime() + dispatchWait(run);
    if (step == ReleaseRun.Step.EMPTY_WAIT) {
      if (run.emptyWait == null) {
        run.emptyWait = new EmptyWait(deadline, wakeVersion);
      }
    } else if (run.emptyWait == null || run.emptyWait.version != null) {
      // A release wait. Each release notifies the queue, so a wake does not end this wait.
      run.emptyWait = new EmptyWait(deadline, null);
    }
  }

  /**
   * The claims that the dispatch loop started and that have not answered. A claim that started
   * before a pause still sends its statement, and the tasks that it returns run, as in the
   * reference SDK. A test reads this count to know that no such claim remains (SM-1547).
   */
  int claimsInFlight() {
    return claimsInFlight.get();
  }

  /**
   * The attempts that the worker admitted and that have not ended, of every run. A test reads it to
   * know that an attempt that outlived its run has ended.
   */
  int activeAttempts() {
    return active.size();
  }

  /**
   * The dispatch passes that saw a pause. After one such pass, the loop starts no claim until the
   * pause ends. So a test that waits for one more pass and then for {@link #claimsInFlight} to
   * reach zero knows that no claim can take a task that it enqueues next (SM-1547).
   */
  long pauseObservations() {
    return pauseObservations.get();
  }

  /**
   * The {@code sentAt} of the latest accepted heartbeat round of the running attempt of {@code
   * taskId}, a {@link System#nanoTime} value. The local lease window ends one lease after it. It
   * exists for tests, which compare the end of an attempt with this time and not with a time that
   * they record themselves (SM-1543). Throws when no attempt of the task holds an ownership.
   */
  long leaseRenewedAt(UUID taskId) {
    for (Active task : active) {
      Ownership ownership = task.ownership.get();
      if (ownership != null && task.claimed.task.id().equals(taskId)) {
        return ownership.renewedAt.get();
      }
    }
    throw new IllegalStateException("no attempt of " + taskId + " holds a lease");
  }

  /** Runs one claim on its own virtual thread. The dispatch loop already reserved its slots. */
  private void startClaim(ClaimPlan plan, long wakeVersion, boolean backingOff, RunState run) {
    // The notification delay spreads idle workers that one notification woke together. A worker
    // whose last claim found work would claim now anyway, so it skips the delay.
    boolean delayed = notified.getAndSet(false) && backingOff;
    claimsInFlight.incrementAndGet();
    Thread.ofVirtual()
        .name("workhorse-claim")
        .start(
            () -> {
              List<Claimed> claimed = new ArrayList<>();
              RuntimeException error = null;
              try {
                if (delayed) {
                  Thread.sleep(
                      ThreadLocalRandom.current().nextLong(NOTIFICATION_CLAIM_DELAY_MS + 1));
                }
                // A worker paused or stopped during the delay sends no claim, and nor does a run
                // whose claim gate closed.
                boolean withdrawn =
                    (delayed && (stopRequested(run) || isPaused())) || !claimGateOpen(run);
                if (!withdrawn) {
                  claimAcrossQueues(
                      run,
                      plan.limit,
                      claimed,
                      plan.cohort == WHOLE ? plan.limit : plan.cohortLimit);
                }
              } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
              } catch (RuntimeException failure) {
                error = failure;
              } finally {
                claimsInFlight.decrementAndGet();
                run.results.add(new ClaimResult(plan, claimed, wakeVersion, error));
                wake.signal();
                if (!run.claimsOpen.get()) {
                  releaseLateClaims(run);
                }
              }
            });
  }

  /**
   * Claims from each queue at most once, starting one queue further on each call. Appends to {@code
   * claimed} as each queue answers, so a later queue's error keeps the leases already taken.
   * Fast-tier queues together give at most {@code fastLimit} tasks, the free slots of one cohort.
   */
  private void claimAcrossQueues(RunState run, int limit, List<Claimed> claimed, int fastLimit) {
    int size = queueNames.size();
    int start = (int) Math.floorMod(nextQueueIndex.getAndIncrement(), (long) size);
    // The claim gate is read again before each queue, so a lost heartbeat connection stops the
    // claims of the remaining queues.
    for (int offset = 0; offset < size && claimed.size() < limit && claimGateOpen(run); offset++) {
      int index = (start + offset) % size;
      String name = queueNames.get(index);
      queueAskedAt.set(index, System.nanoTime());
      Consumer<String> hook = beforeQueueClaim;
      if (hook != null) {
        hook.accept(name);
      }
      int free = limit - claimed.size();
      telemetry.claim(name, () -> claim(run, name, free, fastLimit - claimed.size(), claimed));
    }
  }

  private void claim(RunState run, String name, int limit, int fastLimit, List<Claimed> claimed) {
    long startedAt = System.nanoTime();
    // The lease of a claimed task starts at its claim, not at the tier read, so a slow read cannot
    // make a just-leased task look expired. The claim statement sets this time just before it goes
    // out. The start time stays the probe time and the start of the claim duration.
    AtomicLong sentAt = new AtomicLong(startedAt);
    List<Row> fast = claimFast(run, name, limit, fastLimit, startedAt, sentAt);
    List<Claimed> tasks = new ArrayList<>();
    if (fast != null) {
      for (Row row : fast) {
        tasks.add(claimed(row, name, sentAt.get(), Worker::fastTier, true));
      }
    } else {
      TierRead tier = new TierRead(name);
      // The claim gate is read again on the borrowed connection, just before the claim goes out,
      // because the heartbeat can lose its connection, or the run can end, while the borrow waits
      // for the pool.
      ClaimPermit permit = new ClaimPermit(run);
      List<Row> rows;
      Runnable watch = watchStatement("claim");
      try {
        rows =
            withConnection(
                connection -> {
                  if (!permit.admit()) {
                    return List.of();
                  }
                  sentAt.set(System.nanoTime());
                  return Sql.rows(
                      connection,
                      claimHandlerVersions == null
                          ? SqlCatalogue.CLAIM_MANY_V2
                          : SqlCatalogue.CLAIM_MANY_V3,
                      claimParameters(
                          name,
                          workerId,
                          Integer.toString(limit),
                          Long.toString(leaseMs),
                          claimTaskTypes));
                });
      } finally {
        watch.run();
        permit.release();
      }
      for (Row row : rows) {
        tasks.add(claimed(row, name, sentAt.get(), tier::fast, false));
      }
    }
    claimed.addAll(tasks);
    telemetry.claimed(
        name, startedAt, tasks.stream().map(task -> task.task).toList(), fast == null);
    logClaimed(tasks);
  }

  private SqlCatalogue.Statement fusedClaimStatement() {
    return claimHandlerVersions == null
        ? SqlCatalogue.COMPLETE_MANY_AND_CLAIM_V2
        : SqlCatalogue.COMPLETE_MANY_AND_CLAIM_V3;
  }

  private @Nullable Object[] claimParameters(@Nullable Object... parameters) {
    if (claimHandlerVersions == null) {
      return parameters;
    }
    @Nullable Object[] versioned = Arrays.copyOf(parameters, parameters.length + 1);
    versioned[parameters.length] = claimHandlerVersions;
    return versioned;
  }

  /** The tier read of a task that a fast-tier statement claimed. */
  private static boolean fastTier(boolean unused) {
    return true;
  }

  private static Claimed claimed(
      Row row, String queueName, long startedAt, TierCheck tier, boolean fastClaimed) {
    String payload = row.text("payload");
    return new Claimed(
        claimedTask(row, queueName),
        payload == null ? "null" : payload,
        startedAt,
        tier,
        fastClaimed);
  }

  private void logClaimed(List<Claimed> tasks) {
    for (Claimed task : tasks) {
      log(
          System.Logger.Level.DEBUG,
          "workhorse.task.claimed",
          "Task claimed",
          taskAttributes(task.task));
    }
  }

  /**
   * Claims through the fast tier, or returns {@code null} when the queue is on the full tier. The
   * fast claim is {@code complete_many_and_claim_v2} with no completions. At each probe, the worker
   * first reads the tier of a queue that is not known fast-tier. If the read answers full, the
   * worker sends no fast claim, because PostgreSQL rejects it with an error in its log. The worker
   * then claims that queue through {@code claim_many_v2} until the next probe. A queue can move to
   * the full tier after the read, so a rejected fast claim also marks the queue full-tier.
   *
   * <p>{@code probeAt} is the time of the probe. {@code sentAt} gets the time just before each send
   * of the fast claim, which is the lease start of the tasks that it claims.
   */
  private @Nullable List<Row> claimFast(
      RunState run, String name, int limit, int fastLimit, long probeAt, AtomicLong sentAt) {
    boolean knownFast;
    stateLock.lock();
    try {
      Long until = fullTierUntil.get(name);
      if (until != null && until - probeAt > 0) {
        return null;
      }
      knownFast = fastTierQueues.contains(name);
    } finally {
      stateLock.unlock();
    }
    int claimLimit = Math.min(limit, fastLimit);
    if (claimLimit <= 0) {
      return new ArrayList<>();
    }
    if (!knownFast) {
      String tier = readTier(run, name);
      if (tier == null) {
        return new ArrayList<>();
      }
      if (!"fast".equals(tier)) {
        markFullTier(name, probeAt);
        return null;
      }
    }
    List<Row> rows;
    // The claim gate is read on the borrowed connection before each attempt, a resend after a
    // deadlock too. A run whose heartbeat lost its connection, or that ended, in the meantime sends
    // nothing.
    AtomicBoolean withdrawn = new AtomicBoolean();
    ClaimPermit permit = new ClaimPermit(run);
    Runnable watch = watchStatement("claim");
    try {
      rows =
          withConnection(
              connection ->
                  Sql.fencedRows(
                      connection,
                      fusedClaimStatement(),
                      () -> {
                        if (!permit.admit()) {
                          withdrawn.set(true);
                          return null;
                        }
                        sentAt.set(System.nanoTime());
                        return claimParameters(
                            workerId,
                            new String[0],
                            new String[0],
                            new String[0],
                            name,
                            Integer.toString(claimLimit),
                            Long.toString(leaseMs),
                            claimTaskTypes);
                      }));
    } catch (FastTierUnsupportedException fullTier) {
      markFullTier(name, probeAt);
      return null;
    } finally {
      watch.run();
      permit.release();
    }
    if (withdrawn.get()) {
      return new ArrayList<>();
    }
    markFastTier(name);
    // A claim that finds nothing still returns one row, with every claim column null.
    List<Row> claimed = new ArrayList<>();
    for (Row row : rows) {
      if (row.text("task_id") != null) {
        claimed.add(row);
      }
    }
    reportFused(0, claimLimit, claimed.size());
    return claimed;
  }

  /**
   * Reads the tier of a queue through {@code queue_tier}, or returns {@code null} when the claim
   * gate is closed. A queue with no control row is on the full tier.
   */
  private @Nullable String readTier(RunState run, String name) {
    ClaimPermit permit = new ClaimPermit(run);
    Runnable watch = watchStatement("claim");
    try {
      return withConnection(
          connection ->
              permit.admit()
                  ? Sql.rows(connection, SqlCatalogue.QUEUE_TIER, name).get(0).text("tier")
                  : null);
    } finally {
      watch.run();
      permit.release();
    }
  }

  /** Claims a full-tier queue through {@code claim_many_v2} until its next probe. */
  private void markFullTier(String name, long sentAt) {
    stateLock.lock();
    try {
      fullTierUntil.put(name, sentAt + TIER_PROBE_NANOS);
      fastTierQueues.remove(name);
    } finally {
      stateLock.unlock();
    }
  }

  private void markFastTier(String name) {
    stateLock.lock();
    try {
      fullTierUntil.remove(name);
      fastTierQueues.add(name);
    } finally {
      stateLock.unlock();
    }
  }

  private static ClaimedTask claimedTask(Row row, String queueName) {
    Long timeout = row.longValue("execution_timeout_ms");
    return new ClaimedTask(
        row.requiredUuid("task_id"),
        queueName,
        row.requiredText("task_type"),
        row.requiredInteger("priority"),
        row.json("payload"),
        row.text("contract_version"),
        row.longValue("result_max_bytes"),
        "t".equals(row.text("redact_error_details")),
        row.json("trace_context"),
        row.requiredInteger("attempt"),
        row.requiredInteger("max_attempts"),
        row.json("retry_policy"),
        row.instant("deadline_at"),
        timeout == null ? null : Duration.ofMillis(timeout),
        row.instant("attempt_timeout_at"),
        row.requiredLong("fence_token"),
        row.instant("lease_expires_at"));
  }

  private volatile @Nullable PollingOnlyMonitor pollingMonitor;

  static final class PollingOnlyMonitor {
    private final Object lock = new Object();
    private final BooleanSupplier isListening;
    private final Runnable onWarn;
    private final long graceDeadline;
    private final CountDownLatch stopLatch = new CountDownLatch(1);
    private final @Nullable Thread graceThread;
    private boolean active = true;
    private boolean everListened;
    private boolean warned;

    PollingOnlyMonitor(long graceNanos, BooleanSupplier isListening, Runnable onWarn) {
      this.isListening = isListening;
      this.onWarn = onWarn;
      long boundedGrace = Math.max(0L, graceNanos);
      this.graceDeadline = System.nanoTime() + boundedGrace;
      this.everListened = isListening.getAsBoolean();
      if (!this.everListened && boundedGrace == 0L) {
        this.warned = true;
        this.graceThread = null;
        onWarn.run();
      } else if (!this.everListened) {
        Thread thread =
            new Thread(
                () -> {
                  try {
                    if (stopLatch.await(boundedGrace, TimeUnit.NANOSECONDS)) {
                      return;
                    }
                  } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                  }
                  onGraceElapsed();
                },
                "workhorse-polling-grace");
        thread.setDaemon(true);
        thread.start();
        this.graceThread = thread;
      } else {
        this.graceThread = null;
      }
    }

    void observe() {
      boolean shouldWarn = false;
      synchronized (lock) {
        if (!active) {
          return;
        }
        if (isListening.getAsBoolean()) {
          everListened = true;
          warned = false;
          stopLatch.countDown();
          return;
        }
        if (!warned && (everListened || System.nanoTime() - graceDeadline >= 0)) {
          warned = true;
          shouldWarn = true;
        }
      }
      if (shouldWarn) {
        onWarn.run();
      }
    }

    private void onGraceElapsed() {
      boolean shouldWarn = false;
      synchronized (lock) {
        if (!active) {
          return;
        }
        if (isListening.getAsBoolean()) {
          everListened = true;
          return;
        }
        if (!warned) {
          warned = true;
          shouldWarn = true;
        }
      }
      if (shouldWarn) {
        onWarn.run();
      }
    }

    void stop() {
      stop(System.nanoTime());
    }

    void stop(long deadlineNanos) {
      synchronized (lock) {
        active = false;
      }
      stopLatch.countDown();
      if (graceThread != null) {
        long remainingNanos = deadlineNanos - System.nanoTime();
        if (remainingNanos > 0) {
          try {
            graceThread.join(
                TimeUnit.NANOSECONDS.toMillis(remainingNanos), (int) (remainingNanos % 1_000_000L));
          } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
          }
        }
      }
    }
  }

  private void notifyWake() {
    PollingOnlyMonitor monitor = pollingMonitor;
    if (monitor != null) {
      monitor.observe();
    }
    notified.set(true);
    wakeDispatcher();
  }

  /** Wakes the run loop for a state change, which also ends an empty-claim wait. */
  private void wakeDispatcher() {
    wake.bump();
  }

  /**
   * The wait before the next claim, in nanoseconds. A listening worker waits for a notification; a
   * polling worker backs off exponentially while claims come back empty. When the subscription is
   * lost, the backoff restarts: the empty claims of the live period do not count.
   */
  private long dispatchWait(RunState run) {
    boolean listening;
    int empty;
    stateLock.lock();
    try {
      Listener.Subscription listener = run.listener;
      listening = listener != null && listener.isListening();
      if (!listening && run.listenedAtLastWait) {
        run.empty = Math.min(run.empty, 1);
      }
      run.listenedAtLastWait = listening;
      empty = run.empty;
    } finally {
      stateLock.unlock();
    }
    return TimeUnit.MILLISECONDS.toNanos(
        dispatchWaitMillis(
            listening,
            empty,
            pollMs,
            notificationPollMs,
            registryMs,
            ThreadLocalRandom.current().nextDouble(0.9, 1.1)));
  }

  /**
   * The wait after an empty claim, in milliseconds (ADR 0112). With a live subscription it is the
   * notification base, without backoff or cap, so an explicit poll interval keeps its value.
   * Without one, the base doubles for each empty claim after the first, up to the 5,000 ms cap.
   * Then the jitter factor applies, and a registered worker cuts the wait to its registry interval,
   * because it refreshes the registry from the dispatch loop.
   */
  static long dispatchWaitMillis(
      boolean listening,
      int empty,
      long pollMs,
      long notificationPollMs,
      long registryMs,
      double jitter) {
    long milliseconds;
    if (listening) {
      milliseconds = notificationPollMs;
    } else {
      int doublings = Math.min(Math.max(0, empty - 1), 20);
      milliseconds = Math.min(MAX_EMPTY_POLL_MS, pollMs << doublings);
    }
    milliseconds = Math.max(1, Math.round(milliseconds * jitter));
    if (registryMs > 0) {
      milliseconds = Math.min(milliseconds, registryMs);
    }
    return milliseconds;
  }

  /**
   * Ends the claims of {@code run}. The flag changes under {@link #stateLock}, so a fused result
   * that {@link #settleCompletionClaim} settles under that lock either admits its tasks before the
   * drain starts, or admits none.
   */
  private void closeClaims(RunState run) {
    stateLock.lock();
    try {
      run.claimsOpen.set(false);
    } finally {
      stateLock.unlock();
    }
  }

  /**
   * Gives back the slots of claims that returned after the stop abandoned them. Their tasks do not
   * run: their leases expire, and recovery returns them to the queue. Each result is polled once,
   * so the claim thread and the dispatch loop never release the same slots twice.
   */
  private void releaseLateClaims(RunState run) {
    ClaimResult late;
    while ((late = run.results.poll()) != null) {
      stateLock.lock();
      try {
        unreserve(late.plan);
      } finally {
        stateLock.unlock();
      }
    }
  }

  /** The end of the shutdown grace: the deadline of the current stop, or one grace from now. */
  private long shutdownDeadline(RunState run) {
    long deadline = stopDeadline(run);
    return deadline != NEVER ? deadline : System.nanoTime() + shutdownGraceNanos;
  }

  /**
   * The deadline of a stop that this run sees, or {@link #NEVER} without one. A run that resets the
   * deadline as it starts can race a stop, so a stop with no deadline gets one here, one grace from
   * the moment the run sees it.
   */
  private long stopDeadline(RunState run) {
    if (!stopRequested(run)) {
      return NEVER;
    }
    stopDeadline.compareAndSet(NEVER, System.nanoTime() + shutdownGraceNanos);
    return stopDeadline.get();
  }

  /**
   * Runs {@code body} on a virtual thread and waits for it. The wait ends early only when a stop
   * passes its deadline, so a stalled statement cannot keep the stop from the drain. Returns {@code
   * false} when the step did not finish. An exception of the step is thrown here.
   */
  private boolean step(Runnable body, RunState run, String name) {
    AtomicReference<@Nullable Throwable> failure = new AtomicReference<>();
    Thread thread =
        Thread.ofVirtual()
            .name("workhorse-" + name.replace(' ', '-'))
            .start(
                () -> {
                  try {
                    body.run();
                  } catch (Throwable error) {
                    failure.set(error);
                  }
                });
    boolean interrupted = false;
    try {
      while (thread.isAlive()) {
        long deadline = stopDeadline(run);
        if (deadline != NEVER && System.nanoTime() - deadline >= 0) {
          log(
              System.Logger.Level.WARNING,
              "workhorse.worker.stop_step_abandoned",
              "A stop step did not finish before the shutdown deadline",
              Map.of(Names.WORKER_STOP_STEP, name));
          return false;
        }
        try {
          thread.join(Duration.ofNanos(IDLE_CHECK_NANOS));
        } catch (InterruptedException error) {
          interrupted = true;
        }
      }
    } finally {
      if (interrupted) {
        Thread.currentThread().interrupt();
      }
    }
    Throwable error = failure.get();
    if (error != null) {
      throw unchecked(error);
    }
    return true;
  }

  /**
   * Starts a maintenance pass on its own virtual thread when none runs, so a slow pass never holds
   * up dispatch or a stop.
   */
  private void startMaintenance(RunState run) {
    Thread running = run.maintenance;
    if (running != null && running.isAlive()) {
      return;
    }
    run.maintenance =
        Thread.ofVirtual()
            .name("workhorse-maintenance")
            .start(
                () -> {
                  try {
                    maintenanceStep(run);
                  } catch (Throwable error) {
                    // ADR 0078: any failed pass ends the run, an Error too.
                    run.maintenanceErrors.add(error);
                  } finally {
                    wake.signal();
                  }
                });
  }

  private void maintenanceStep(RunState run) {
    if (generation.get() == run.generation) {
      runMaintenanceIfDue();
    }
  }

  /** Starts a registry refresh when its interval elapsed and no earlier refresh still runs. */
  private void refreshRegistrationIfDue(RunState run) {
    if (registryMs == 0) {
      return;
    }
    long last = lastRegistryAt;
    if (last != NEVER && System.nanoTime() - last < TimeUnit.MILLISECONDS.toNanos(registryMs)) {
      return;
    }
    Thread previous = registryWrite.get();
    if (previous != null && previous.isAlive()) {
      return;
    }
    registryStep(() -> refreshRegistration(false, run.generation));
  }

  /**
   * Starts a registry write on a virtual thread. The write first waits for the write before it, so
   * the draining registration and the deregistration reach PostgreSQL in that order.
   *
   * <p>The write clears its holder of the earlier thread before it waits. An ended virtual thread
   * keeps its task, so a task that kept the earlier thread would keep every ended registry thread
   * reachable from the newest one (SM-1846).
   *
   * <p>The write becomes the current write only after it starts. If the start fails, the earlier
   * write stays current, so the next write still waits for it.
   */
  private Thread registryStep(Runnable body) {
    Thread next;
    registryLock.lock();
    try {
      AtomicReference<@Nullable Thread> before = new AtomicReference<>(registryWrite.get());
      next =
          Thread.ofVirtual()
              .name("workhorse-registry")
              .unstarted(
                  () -> {
                    Thread earlier = before.getAndSet(null);
                    if (earlier != null) {
                      joinQuietly(earlier);
                    }
                    body.run();
                  });
      next.start();
      registryWrite.set(next);
    } finally {
      registryLock.unlock();
    }
    return next;
  }

  /**
   * Waits until the shutdown deadline, cancels what still runs, interrupts it, and gives it one
   * unwind window. Returns the number of handlers abandoned after that window.
   */
  private int drain(long deadline, long end) {
    // A lingering batch cannot grow once claims stop, so it runs as soon as its members arrive.
    for (BatchCoordinator coordinator : coordinators.values()) {
      coordinator.flush();
    }
    waitUntilIdle(deadline);
    // A task that the caller's executor never started has no handler to unwind, so its release
    // starts before the unwind window, and runs during it.
    List<Active> unstarted = new ArrayList<>();
    for (Active task : new ArrayList<>(active)) {
      if (task.abandonUnstarted()) {
        // The caller's executor never started this task, and now never runs its handler. The
        // drain frees its slot here, because an executor can discard a queued runnable. No handler
        // ran, so the task goes back to its queue without an attempt (SM-1525).
        active.remove(task);
        releaseSlot(task);
        unstarted.add(task);
      }
    }
    // Each release borrows a connection, so the releases run on their own thread, and the drain
    // waits for them until the total stop time ends. A full pool thus cannot hold the stop for its
    // own timeout. A release that ends later still hands the task back, and otherwise the lease
    // expires.
    Thread releases =
        unstarted.isEmpty()
            ? null
            : Thread.ofVirtual()
                .name("workhorse-unstarted-release")
                .start(() -> unstarted.forEach(this::releaseUnstarted));
    List<Active> remaining = new ArrayList<>(active);
    if (!remaining.isEmpty()) {
      // Every token gets SHUTDOWN before any thread gets the interrupt. A batch that the interrupt
      // stops then finds SHUTDOWN on each of its members, also on a member the loop reaches later.
      for (Active task : remaining) {
        task.cancellation.cancel(CancellationReason.SHUTDOWN);
      }
      for (Active task : remaining) {
        task.interrupt();
      }
      waitUntilIdle(Math.min(System.nanoTime() + UNWIND_WINDOW_NANOS, end));
    }
    int abandoned = 0;
    for (Active task : new ArrayList<>(active)) {
      abandoned++;
      // The flag goes up before the ownership is read. An attempt that publishes its ownership
      // later reads the flag after that, so one of the two sides always stops the renewal.
      task.abandoned.set(true);
      Ownership ownership = task.ownership.get();
      if (ownership != null) {
        ownership.abandon();
      }
    }
    if (releases != null) {
      joinUntil(releases, end, "unstarted release");
    }
    return abandoned;
  }

  /**
   * Hands the lease of a task that no handler started back to PostgreSQL. If the release fails, the
   * lease expires, and recovery returns the task to the queue.
   */
  private void releaseUnstarted(Active task) {
    try {
      releaseOwned(task.claimed.task, new Arbiter(), null);
    } catch (RuntimeException error) {
      Map<String, @Nullable Object> attributes = taskAttributes(task.claimed.task);
      attributes.put("error.type", error.getClass().getName());
      log(
          System.Logger.Level.WARNING,
          "workhorse.task.release_failed",
          "Unstarted task release failed",
          attributes);
    }
  }

  private void waitUntilIdle(long deadline) {
    while (!active.isEmpty()) {
      long remaining = deadline - System.nanoTime();
      if (remaining <= 0) {
        return;
      }
      wake.reset();
      if (active.isEmpty()) {
        return;
      }
      wake.await(Math.min(remaining, IDLE_CHECK_NANOS));
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Registration and maintenance

  private void refreshRegistration(boolean force, long run) {
    if (registryMs == 0 || generation.get() != run) {
      return;
    }
    long now = System.nanoTime();
    long last = lastRegistryAt;
    if (!force && last != NEVER && now - last < TimeUnit.MILLISECONDS.toNanos(registryMs)) {
      return;
    }
    lastRegistryAt = now;
    int slots = active.size();
    boolean stopping = draining;
    List<Row> rows;
    try {
      rows =
          withConnection(
              // A write that waited for its connection checks again that its run is current.
              connection ->
                  generation.get() != run
                      ? null
                      : Sql.rows(
                          connection,
                          SqlCatalogue.REGISTER_WORKER_V2,
                          workerId,
                          instanceId.toString(),
                          hostname,
                          Long.toString(ProcessHandle.current().pid()),
                          Sql.textArray(queueNames),
                          Sql.textArray(scheduleNamespaces),
                          Integer.toString(concurrency),
                          Long.toString(leaseMs),
                          Long.toString(heartbeatMs),
                          Long.toString(pollMs),
                          Long.toString(maintenanceMs),
                          Long.toString(routineMs),
                          Long.toString(registryMs),
                          Integer.toString(slots),
                          Boolean.toString(stopping),
                          Integer.toString(SqlCatalogue.CLIENT_PROTOCOL_VERSION),
                          LANGUAGE,
                          sdkVersion,
                          workerName));
    } catch (RuntimeException error) {
      log(
          System.Logger.Level.INFO,
          "workhorse.worker.registration_failed",
          "Worker registration failed",
          Map.of("workhorse.worker.queues", queueNames, "error.type", error.getClass().getName()));
      callReporter("onRegistrationError", onRegistrationError, error);
      return;
    }
    if (rows == null) {
      return;
    }
    boolean paused = !rows.isEmpty() && "t".equals(rows.get(0).text("paused"));
    boolean changed;
    List<Object> loggedState;
    registryLock.lock();
    try {
      // A response that arrives after a later run started belongs to its own run, which ended.
      if (generation.get() != run) {
        return;
      }
      changed = remotelyPaused.getAndSet(paused) != paused;
      registered.set(true);
      // As the TypeScript worker, log the first registration of a run and each change of state.
      List<Object> state = List.of(slots, stopping, paused);
      loggedState = state.equals(loggedRegistration) ? null : state;
      if (loggedState != null) {
        loggedRegistration = state;
      }
    } finally {
      registryLock.unlock();
    }
    if (loggedState != null) {
      Map<String, @Nullable Object> attributes = new LinkedHashMap<>();
      attributes.put("workhorse.worker.queues", queueNames);
      attributes.put("workhorse.worker.concurrency", concurrency);
      attributes.put("workhorse.worker.active_slots", slots);
      attributes.put("workhorse.worker.draining", stopping);
      attributes.put("workhorse.worker.paused", paused);
      log(
          System.Logger.Level.DEBUG,
          "workhorse.worker.registered",
          "Worker registration changed",
          attributes);
    }
    if (changed) {
      log(
          System.Logger.Level.INFO,
          paused ? "workhorse.worker.paused" : "workhorse.worker.resumed",
          paused ? "Worker paused remotely" : "Worker resumed remotely",
          Map.of("workhorse.worker.queues", queueNames));
      wakeDispatcher();
    }
  }

  /**
   * Deletes the registry row of the run with {@code instance}. deregister_worker_v2 keeps the row
   * when a later run of this worker ID has replaced it.
   */
  private void deregister(long run, UUID instance) {
    registryLock.lock();
    try {
      if (generation.get() != run || !registered.getAndSet(false)) {
        return;
      }
      loggedRegistration = null;
    } finally {
      registryLock.unlock();
    }
    List<Row> rows;
    try {
      rows =
          withConnection(
              connection ->
                  generation.get() != run
                      ? null
                      : Sql.rows(
                          connection,
                          SqlCatalogue.DEREGISTER_WORKER_V2,
                          workerId,
                          instance.toString()));
    } catch (RuntimeException ignored) {
      // The registry expires a worker that stops reporting.
      return;
    }
    if (rows != null && !rows.isEmpty()) {
      log(
          System.Logger.Level.DEBUG,
          "workhorse.worker.deregistered",
          "Worker deregistered",
          Map.of("workhorse.worker.deregistered", "t".equals(rows.get(0).text("deregistered"))));
    }
  }

  /**
   * Runs one maintenance pass when its interval elapsed. The interval restarts only after a pass
   * succeeds, so a failed pass runs again on the next dispatch.
   */
  private void runMaintenanceIfDue() {
    long now = System.nanoTime();
    long last = lastMaintenanceAt.get();
    if (last != NEVER && now - last < TimeUnit.MILLISECONDS.toNanos(maintenanceMs)) {
      return;
    }
    long routine = lastRoutineAt.get();
    boolean routineDue =
        routine == NEVER || now - routine >= TimeUnit.MILLISECONDS.toNanos(routineMs);
    // The first pass of a loop has no earlier run, so it records no drift.
    if (last != NEVER) {
      telemetry.maintenanceDrift(now - last, maintenanceMs, "tick");
    }
    if (routineDue && routine != NEVER) {
      telemetry.maintenanceDrift(now - routine, routineMs, "background_routines");
    }
    Runnable watch = watchStatement("maintenance");
    try {
      maintenancePass(now, routineDue);
    } finally {
      watch.run();
    }
  }

  /** Runs the statements of one maintenance pass: the tick, the routines, and the schedules. */
  private void maintenancePass(long now, boolean routineDue) {
    telemetry.maintenance(
        () ->
            withConnection(
                connection -> {
                  for (Row row : Sql.rows(connection, SqlCatalogue.TICK_V1, "100", "100")) {
                    recordMaintenance(row);
                  }
                  if (routineDue) {
                    lastRoutineAt.set(now);
                    for (Row row :
                        Sql.rows(connection, SqlCatalogue.RUN_MAINTENANCE_V1, DATABASE_NOW)) {
                      telemetry.maintenancePhase("background_routines", row);
                      logMaintenancePhase("background_routines", row);
                    }
                  }
                  return null;
                }));
    lastMaintenanceAt.set(now);
    if (!scheduleNamespaces.isEmpty()) {
      fireSchedules();
    }
  }

  private void recordMaintenance(Row row) {
    telemetry.maintenancePhase("tick", row);
    Long affected = row.longValue("rows_affected");
    if ("recover".equals(row.text("phase")) && affected != null && affected > 0) {
      Long expired = row.longValue("expired_leases");
      Long retried = row.longValue("retried");
      Map<String, @Nullable Object> recovered = new LinkedHashMap<>();
      recovered.put(Names.RECOVERY_ROWS_AFFECTED, affected);
      recovered.put(Names.RECOVERY_EXPIRED_LEASES, expired == null ? 0L : expired);
      recovered.put(Names.RECOVERY_RETRIED, retried == null ? 0L : retried);
      log(
          System.Logger.Level.INFO,
          "workhorse.leases.recovered",
          "Expired leases recovered",
          recovered);
    }
    logMaintenancePhase("tick", row);
  }

  /**
   * Logs one maintenance phase that changed rows or returned an error, with the attributes of
   * TypeScript. The record never holds the error of the phase.
   */
  private void logMaintenancePhase(String operation, Row row) {
    Long affected = row.longValue("rows_affected");
    if ((affected == null || affected == 0) && row.text("error") == null) {
      return;
    }
    Map<String, @Nullable Object> attributes = new LinkedHashMap<>();
    attributes.put("workhorse.maintenance.operation", operation);
    attributes.put("workhorse.maintenance.phase", row.text("phase"));
    attributes.put("workhorse.maintenance.rows_affected", affected == null ? 0 : affected);
    attributes.put("workhorse.maintenance.skipped_lock", "t".equals(row.text("skipped_lock")));
    log(
        System.Logger.Level.INFO,
        "workhorse.maintenance.completed",
        "Maintenance phase completed",
        attributes);
  }

  private void fireSchedules() {
    List<Row> rows =
        withConnection(
            connection ->
                Sql.rows(
                    connection,
                    SqlCatalogue.FIRE_DUE_SCHEDULES_V2,
                    Sql.textArray(scheduleNamespaces),
                    null,
                    Integer.toString(scheduleCatchupLimit),
                    Long.toString(maintenanceMs)));
    Instant now = Instant.now();
    for (Row row : rows) {
      telemetry.scheduleFired(row, now);
      Map<String, @Nullable Object> attributes = new LinkedHashMap<>();
      attributes.put("workhorse.schedule.namespace", row.text("namespace"));
      attributes.put("workhorse.schedule.name", row.text("schedule_name"));
      String taskId = row.text("task_id");
      if (taskId == null) {
        log(
            System.Logger.Level.DEBUG,
            "workhorse.schedule.fire_replayed",
            "Recurring schedule occurrence replayed",
            attributes);
        continue;
      }
      attributes.put("workhorse.task.id", taskId);
      log(
          System.Logger.Level.INFO,
          "workhorse.schedule.fired",
          "Recurring schedule fired",
          attributes);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Execution

  /**
   * One admitted task: its cancellation token, its lease ownership, its handler thread, its slot
   * cohort, and its claim order.
   */
  static final class Active {
    final Claimed claimed;
    private final RunState run;
    final int cohort;
    final long order;

    /** Whether a fused completion handed this task's slot over. It changes under the state lock. */
    boolean handedOver;

    final TaskCancellation cancellation;
    private final AtomicReference<@Nullable Ownership> ownership = new AtomicReference<>();

    /** Set by the drain for an attempt that still runs at the end of the unwind window. */
    final AtomicBoolean abandoned = new AtomicBoolean();

    private final ReentrantLock lock = new ReentrantLock();
    private final AtomicInteger state = new AtomicInteger(QUEUED);
    private @Nullable Thread handlerThread;

    /** How many of the worker's own writes run on the handler thread now. */
    private int deferrals;

    /** Whether an interrupt waits for the end of the worker's writes. */
    private boolean interruptDeferred;

    /**
     * Whether the token held {@code SHUTDOWN} when the handler returned, or {@code null} before it
     * returns. A batch member records it when the batch handler returns (ADR 0117).
     */
    private @Nullable Boolean shutdownAtReturn;

    private static final int QUEUED = 0;
    private static final int STARTED = 1;
    private static final int ABANDONED = 2;

    private Active(
        Claimed claimed, RunState run, int cohort, long order, Consumer<String> callbackFailed) {
      this.claimed = claimed;
      this.run = run;
      this.cohort = cohort;
      this.order = order;
      this.cancellation = new TaskCancellation(callbackFailed);
    }

    /** The task this attempt runs. */
    ClaimedTask task() {
      return claimed.task;
    }

    /** The order dispatch admitted this attempt in. */
    long order() {
      return order;
    }

    /** Starts the attempt, unless the drain abandoned it first. */
    boolean begin() {
      return state.compareAndSet(QUEUED, STARTED);
    }

    /**
     * Keeps a queued attempt from starting. Returns whether the attempt was still queued; an
     * attempt that already started is not changed.
     */
    boolean abandonUnstarted() {
      return state.compareAndSet(QUEUED, ABANDONED);
    }

    /** Marks the handler call. Only a thread inside the handler takes the drain's interrupt. */
    void enterHandler() {
      lock.lock();
      try {
        handlerThread = Thread.currentThread();
        HANDLER_TASK.set(this);
      } finally {
        lock.unlock();
      }
    }

    /**
     * Ends the handler call, and clears an interrupt the drain sent. The worker's own writes then
     * run without an interrupt, which would close a virtual thread's socket.
     */
    void leaveHandler() {
      lock.lock();
      try {
        handlerThread = null;
        HANDLER_TASK.remove();
        deferrals = 0;
        interruptDeferred = false;
        Thread.interrupted();
      } finally {
        lock.unlock();
      }
    }

    /**
     * Starts one of the worker's own writes on the handler thread. Until the matching {@link
     * #resumeInterrupt}, the drain's interrupt waits, and an interrupt that the thread already has
     * waits too.
     */
    void deferInterrupt() {
      lock.lock();
      try {
        if (deferrals++ == 0) {
          interruptDeferred = Thread.interrupted();
        }
      } finally {
        lock.unlock();
      }
    }

    /**
     * Ends one of the worker's own writes. After the last one, the thread gets the interrupt that
     * waited, before control returns to handler code.
     */
    void resumeInterrupt() {
      lock.lock();
      try {
        if (--deferrals == 0 && interruptDeferred) {
          interruptDeferred = false;
          Thread.currentThread().interrupt();
        }
      } finally {
        lock.unlock();
      }
    }

    /** Whether the drain's interrupt waits for the end of the worker's writes. */
    boolean interruptDeferred() {
      lock.lock();
      try {
        return interruptDeferred;
      } finally {
        lock.unlock();
      }
    }

    /** Records that the handler returned. Only the first call counts. */
    synchronized void markHandlerReturned() {
      if (shutdownAtReturn == null) {
        shutdownAtReturn = cancellation.reason() == CancellationReason.SHUTDOWN;
      }
    }

    /** Whether the shutdown cancellation came before the handler returned. */
    synchronized boolean shutdownAtReturn() {
      return Boolean.TRUE.equals(shutdownAtReturn);
    }

    void interrupt() {
      lock.lock();
      try {
        if (handlerThread != null) {
          if (deferrals > 0) {
            interruptDeferred = true;
          } else {
            handlerThread.interrupt();
          }
        }
      } finally {
        lock.unlock();
      }
    }
  }

  /** The attempt whose handler region this thread is in, if any. */
  private static final ThreadLocal<@Nullable Active> HANDLER_TASK = new ThreadLocal<>();

  /** The attempt whose handler region the current thread is in, or {@code null}. */
  static @Nullable Active handlerTask() {
    return HANDLER_TASK.get();
  }

  /**
   * Runs one of the worker's own statements. In a handler region, the drain's interrupt waits until
   * the statement ends, because an interrupt closes a virtual thread's socket and loses the write.
   * The thread then gets the interrupt before control returns to handler code. {@code body} must
   * not call caller code, such as the codec, because that code would not see the drain.
   */
  private <T extends @Nullable Object> T withoutInterrupt(SqlBody<T> body) {
    return withDeferredInterrupt(() -> withConnection(body));
  }

  /**
   * Runs {@code body}, one of the SDK's own reads or writes on a connection that the caller already
   * holds, as {@link #withoutInterrupt} runs a statement. A child request reads its payload
   * contract this way, so the drain's interrupt cannot close the socket of that read (SM-1525).
   */
  static <T extends @Nullable Object> T withDeferredInterrupt(Supplier<T> body) {
    Active task = HANDLER_TASK.get();
    if (task == null) {
      return body.get();
    }
    task.deferInterrupt();
    try {
      return body.get();
    } finally {
      task.resumeInterrupt();
    }
  }

  /**
   * A handler and the type its payload decodes as. A batch registration has its options and its
   * batch handler instead of a handler.
   */
  private record Registration(
      Type payloadType,
      @Nullable Handler<?> handler,
      @Nullable BatchOptions batchOptions,
      @Nullable BatchHandler<?> batchHandler,
      @Nullable String version) {}

  /**
   * Gives a claimed task a slot and a handler thread. The caller holds {@link #stateLock}, so the
   * slot and the reservation it came from change together. The task joins {@code cohort} while that
   * cohort has a free slot, and the roomiest cohort otherwise. A claimed task always runs, even
   * after stop or pause: its lease is already held.
   */
  private void admit(Claimed claimed, int cohort, RunState run) {
    int chosen = cohort == WHOLE || slots.cohortFree(cohort) <= 0 ? slots.roomiest() : cohort;
    slots.busy[chosen]++;
    slots.busyTotal++;
    // Dispatch assigns the claim order here. A batch coordinator cannot read the arrival order off
    // its own lock, because handler threads reach that lock in scheduler order.
    Active task =
        new Active(
            claimed,
            run,
            chosen,
            dispatchSequence++,
            errorType -> cancellationCallbackFailed(claimed.task, errorType));
    active.add(task);
    Runnable body = () -> runClaimedTask(task, run);
    try {
      if (executor == null) {
        Thread.ofVirtual().name("workhorse-handler-" + claimed.task.id()).start(body);
      } else {
        executor.execute(body);
      }
    } catch (RejectedExecutionException error) {
      // A task the executor refused never runs, so the drain must not wait for it. Its lease
      // expires, and recovery returns it to the queue.
      active.remove(task);
      releaseSlot(task);
      run.errors.add(error);
      stopRun(run);
    }
  }

  /** Frees the slot of an attempt that ended or never started. */
  private void releaseSlot(Active task) {
    stateLock.lock();
    try {
      slots.busy[task.cohort]--;
      slots.busyTotal--;
      if (task.handedOver) {
        task.handedOver = false;
        slots.handedOver[task.cohort]--;
        slots.handedOverTotal--;
      }
    } finally {
      stateLock.unlock();
    }
  }

  private void runClaimedTask(Active task, RunState run) {
    if (!task.begin()) {
      // The drain abandoned this task before the executor started it, and it already freed the
      // slot. The lease expires, and recovery returns the task to the queue.
      return;
    }
    try {
      execute(task);
    } catch (LeaseLostException ignored) {
      // Another attempt owns the task, so this attempt has nothing left to write.
    } catch (Throwable error) {
      run.errors.add(error);
      stopRun(run);
    } finally {
      active.remove(task);
      releaseSlot(task);
      wake.signal();
    }
  }

  /**
   * Ends {@code run} after a failure of one of its attempts. The request marks that run only, and
   * does not change {@link #stopVersion}, which consecutive runs can share. An attempt that
   * outlived its run, and fails later, thus marks a run that already ended, and changes nothing.
   */
  private void stopRun(RunState run) {
    run.failed = true;
    wakeDispatcher();
  }

  private void execute(Active task) {
    ClaimedTask claimed = task.claimed.task;
    Registration registration = handlers.get(claimed.type());
    Arbiter arbiter = new Arbiter();
    Map<String, @Nullable Object> attributes = taskAttributes(claimed);
    long startedAt = System.nanoTime();
    WorkerTelemetry.Execution execution = telemetry.execute(claimed);
    // The handler logs run inside the handler span, so they carry its trace.
    log(System.Logger.Level.DEBUG, "workhorse.handler.started", "Task handler started", attributes);
    @Nullable Throwable settlementError = null;
    try {
      if (registration == null) {
        log(
            System.Logger.Level.WARNING,
            "workhorse.handler.missing",
            "No handler registered for the claimed task type",
            attributes);
        releaseOwned(claimed, arbiter, null);
      } else {
        runHandler(task, registration, arbiter);
      }
    } catch (RuntimeException | Error error) {
      settlementError = error;
      // As in TypeScript, a lost lease is an outcome of the attempt, not an error of the span. Only
      // a handler error, which the failure records before fail_v1, or a failed statement gives the
      // span the error status. A failed statement after a handler error comes second.
      if (!(error instanceof LeaseLostException)) {
        telemetry.handlerError(error.getClass().getName());
      }
      throw error;
    } finally {
      Outcome outcome = arbiter.reportedOutcome();
      // A heartbeat submits a cancellation before acknowledge_cancel_v1 runs. Each settlement
      // throws if that acknowledgement fails or PostgreSQL refuses it. The attempt then settled
      // nothing, so its outcome is unknown, as in TypeScript.
      boolean settled = !(outcome == Outcome.CANCELLED && settlementError != null);
      if (!settled && settlementError instanceof LeaseLostException) {
        // The span gets canceled only after PostgreSQL accepts. A refusal is a lost lease, so the
        // span gets stale, as in TypeScript. A failed acknowledgement keeps unknown.
        telemetry.handlerSpanOutcome("stale");
      }
      try {
        String executionOutcome =
            settled
                ? WorkerTelemetry.metricOutcome(outcome == null ? null : outcome.name())
                : "unknown";
        // An attempt whose settlement failed has no outcome. TypeScript writes no execution record
        // for it, so this worker writes none.
        if (!"unknown".equals(executionOutcome)) {
          Map<String, @Nullable Object> finished = new LinkedHashMap<>(attributes);
          finished.put("workhorse.handler.outcome", executionOutcome);
          log(
              System.Logger.Level.INFO,
              "workhorse.task.execution_finished",
              "Task execution finished",
              finished);
        }
        Map<String, @Nullable Object> duration = new LinkedHashMap<>(attributes);
        duration.put("workhorse.handler.duration_ms", (System.nanoTime() - startedAt) / 1e6);
        log(
            System.Logger.Level.DEBUG,
            "workhorse.handler.finished",
            "Task handler finished",
            duration);
      } finally {
        execution.finish(outcome == null ? null : outcome.name(), settled);
      }
    }
  }

  private void runHandler(Active task, Registration registration, Arbiter arbiter) {
    ClaimedTask claimed = task.claimed.task;
    TaskCancellation cancellation = task.cancellation;
    Ownership ownership =
        new Ownership(task.claimed.startedAt, TimeUnit.MILLISECONDS.toNanos(leaseMs));
    own(claimed, ownership, arbiter, cancellation);
    task.ownership.set(ownership);
    if (task.abandoned.get()) {
      // The drain abandoned the attempt before it published its ownership. The handler does not
      // start, and the lease expires.
      ownership.abandon();
      return;
    }
    String encoded;
    // Whether the shutdown cancellation came before the handler returned. It is read when the
    // handler region ends, so a stop that lands later cannot turn a failure of the handler's own
    // into a shutdown (ADR 0117).
    boolean stopped = false;
    try {
      Object result;
      task.enterHandler();
      try {
        Object payload = codec.decode(task.claimed.payload, registration.payloadType);
        TaskContext context =
            new TaskContext(this, claimed, cancellation, arbiter, task.claimed.fastTier);
        try {
          BatchCoordinator coordinator = coordinators.get(claimed.type());
          if (coordinator != null) {
            result = coordinator.run(task, payload, context);
          } else {
            @SuppressWarnings("unchecked")
            Handler<@Nullable Object> handler =
                (Handler<@Nullable Object>) Objects.requireNonNull(registration.handler);
            result = handler.handle(context, payload);
          }
        } finally {
          context.finish();
        }
        context.checkDecision();
      } finally {
        task.markHandlerReturned();
        stopped = task.shutdownAtReturn();
        task.leaveHandler();
      }
      encoded = codec.encode(result);
      Object tree = Json.parseExact(encoded);
      checkStorable(claimed, tree);
      validateResult(claimed, tree);
      checkResultSize(claimed, encoded);
    } catch (Suspension suspension) {
      if (finishOwnership(claimed, ownership, arbiter)) {
        return;
      }
      throw new WorkhorseException("Durable wait suspension was not accepted by the arbiter");
    } catch (Exception error) {
      if (finishSuspended(claimed, ownership, arbiter)) {
        return;
      }
      // After the shutdown cancellation, each failure and each result that cannot be stored
      // returns the task to the queue without an attempt (ADR 0117). The cancellation decides
      // this, not the type of the error. Thus an I/O failure that the drain's interrupt causes
      // releases the task (SM-1889), also in a batch that runs on another member's thread
      // (SM-1890). A handler that failed before the cancellation keeps its usual settlement.
      if (stopped) {
        afterShutdown(claimed, () -> releaseOwned(claimed, arbiter, ownership));
        return;
      }
      settleFailure(claimed, error, arbiter, ownership);
      return;
    } finally {
      ownership.release();
    }
    if (finishSuspended(claimed, ownership, arbiter)) {
      return;
    }
    // A value that the handler returns after the shutdown cancellation still completes the task.
    if (stopped) {
      afterShutdown(claimed, () -> complete(task, ownership, encoded, arbiter));
      return;
    }
    complete(task, ownership, encoded, arbiter);
  }

  /**
   * Runs the completion or the release of a handler that the shutdown cancellation ended, as the
   * TypeScript worker does. If the write fails, the worker logs the failure and rethrows it, so the
   * run ends with the error. Lease recovery settles the task. A lost lease is not a failure:
   * another attempt owns the task. The record names the error type only, because the error message
   * can hold application data.
   */
  private void afterShutdown(ClaimedTask task, Runnable settlement) {
    try {
      settlement.run();
    } catch (LeaseLostException lost) {
      throw lost;
    } catch (RuntimeException error) {
      Map<String, @Nullable Object> attributes = taskAttributes(task);
      attributes.put("error.type", error.getClass().getName());
      log(
          System.Logger.Level.WARNING,
          "workhorse.worker.shutdown_settlement_failed",
          "Worker could not settle a task after the shutdown abort",
          attributes);
      throw error;
    }
  }

  private void complete(Active active, Ownership ownership, String encoded, Arbiter arbiter) {
    ClaimedTask task = active.claimed.task;
    boolean accepted =
        telemetry.complete(
            task,
            () ->
                active.claimed.fastClaimed
                    ? completeFast(active, encoded)
                    : "t"
                        .equals(
                            fencedRow(SqlCatalogue.COMPLETE_V1, task, encoded).text("accepted")));
    Map<String, @Nullable Object> attributes = taskAttributes(task);
    attributes.put("workhorse.complete.accepted", accepted);
    if (accepted) {
      log(System.Logger.Level.DEBUG, "workhorse.task.completed", "Task completed", attributes);
      arbiter.submit(Outcome.COMPLETED);
      return;
    }
    log(
        System.Logger.Level.INFO,
        "workhorse.task.completion_rejected",
        "Stale task completion rejected",
        attributes);
    reconcileRejectedCompletion(task, ownership, arbiter);
  }

  /**
   * Settles the boundary that made PostgreSQL refuse this attempt's completion. A completion
   * refuses a requested cancellation, a due deadline, or a due attempt timeout without writing it.
   * Renewal stops when the handler returns, so the attempt settles them here under its own fence
   * and does not leave the task to recovery. Only a lost lease throws {@link LeaseLostException}.
   *
   * <p>A heartbeat round that read the membership before the release can still settle the attempt.
   * Both take the settlement lock, so the first one decides. If the round decided first, the
   * attempt finishes with its outcome and writes nothing more.
   */
  // Package-private for RefusedCompletionTest.
  void reconcileRejectedCompletion(ClaimedTask task, Ownership ownership, Arbiter arbiter) {
    reconcileRefusal(task, ownership, arbiter, "complete");
  }

  /**
   * Like {@link #reconcileRejectedCompletion}, for the fenced write of {@code operation}: the
   * completion, or a failure or release that PostgreSQL answered {@code stale} (SM-1884). Without
   * an ownership, no heartbeat round can settle the attempt, so the reconciliation takes no lock.
   */
  private void reconcileRefusal(
      ClaimedTask task, @Nullable Ownership ownership, Arbiter arbiter, String operation) {
    if (ownership == null) {
      settleRefusal(task, arbiter, operation);
      return;
    }
    ownership.settlement.lock();
    try {
      try {
        if (arbiter.outcome() != null && finishOwnership(task, ownership, arbiter)) {
          return;
        }
      } catch (LeaseLostException lost) {
        // A heartbeat round submitted a cancellation that PostgreSQL refused to acknowledge.
        arbiter.refuseCancellation();
        throw lost;
      }
      settleRefusal(task, arbiter, operation);
    } finally {
      ownership.settlement.unlock();
    }
  }

  /**
   * Settles the cause of a fenced write that PostgreSQL refused, under the attempt's own fence.
   * {@code expire_owned_v1} does not read {@code expires_at}, so a due deadline or attempt timeout
   * settles also after the lease lapsed (SM-1884). A requested cancellation settles when {@code
   * acknowledge_cancel_v1} accepts it. Any other answer submits a lost lease and throws {@link
   * LeaseLostException}.
   */
  private void settleRefusal(ClaimedTask task, Arbiter arbiter, String operation) {
    Outcome outcome = outcomeFor(expireOwned(task), Set.of("not_due"), operation);
    if (outcome == Outcome.CANCELLED && acknowledgeCancel(task)) {
      arbiter.submit(Outcome.CANCELLED);
      return;
    }
    if (outcome == Outcome.DEADLINE_EXCEEDED || outcome == Outcome.ATTEMPT_TIMEOUT) {
      arbiter.submit(outcome);
      return;
    }
    arbiter.submit(Outcome.LEASE_EXPIRED);
    arbiter.refuseCancellation();
    throw new LeaseLostException(task.id(), operation);
  }

  /** Hands an owned task back to PostgreSQL without charging the attempt. */
  private void releaseOwned(ClaimedTask task, Arbiter arbiter, @Nullable Ownership ownership) {
    String status = fencedRow(SqlCatalogue.RELEASE_OWNED_V1, task).text("status");
    telemetry.handlerSpanOutcome(status);
    Map<String, @Nullable Object> attributes = taskAttributes(task);
    attributes.put("workhorse.release.status", status);
    log(
        System.Logger.Level.INFO,
        "workhorse.task.release_processed",
        "Owned task release processed",
        attributes);
    if ("released".equals(status)) {
      arbiter.submit(Outcome.RELEASED);
    } else {
      settleStatus(
          task, status, arbiter, "release", Set.of("not_due"), Outcome.LEASE_EXPIRED, ownership);
    }
  }

  /** Records a handler failure. PostgreSQL retries or fails the task by its retry policy. */
  private void settleFailure(
      ClaimedTask task, Exception error, Arbiter arbiter, Ownership ownership) {
    // As in TypeScript, the span records the handler error before the retry delay and fail_v1. If
    // either one then throws, the span records that error second.
    telemetry.handlerFailure(task, error);
    String envelope = Json.write(failureEnvelope(error, task.redactErrorDetails()));
    Long delay = failureDelay(task, error);
    String state = telemetry.fail(task, () -> writeFailure(task, envelope, delay));
    if ("ready".equals(state) || "scheduled".equals(state)) {
      arbiter.submit(Outcome.RETRY);
    } else {
      settleStatus(task, state, arbiter, "fail", Set.of("failed"), Outcome.FAILED, ownership);
    }
  }

  private @Nullable String writeFailure(ClaimedTask task, String envelope, @Nullable Long delay) {
    String state =
        fencedRow(SqlCatalogue.FAIL_V2, task, envelope, delay == null ? null : Long.toString(delay))
            .text("state");
    Map<String, @Nullable Object> attributes = taskAttributes(task);
    attributes.put("workhorse.attempt.outcome", state);
    log(
        System.Logger.Level.INFO,
        "workhorse.task.failure_processed",
        "Task attempt failure processed",
        attributes);
    return state;
  }

  private @Nullable Long retryDelayOverride(ClaimedTask task) {
    if (retryDelay == null) {
      return null;
    }
    Duration delay = retryDelay.delay(task.attempt(), task);
    return delay == null ? null : retryDelayMilliseconds(delay);
  }

  private @Nullable Long failureDelay(ClaimedTask task, Throwable error) {
    if (replayConflict(error) != null) {
      return -1L;
    }
    Throwable current = error;
    for (int depth = 0; depth < CAUSE_DEPTH && current != null; depth++) {
      if (current instanceof CheckpointPermitConfigurationException) {
        return null;
      }
      current = current.getCause();
    }
    return retryDelayOverride(task);
  }

  /**
   * The milliseconds that {@code fail_v1} takes for a retry delay override. The delay rounds to the
   * nearest millisecond, half up. A negative delay, or one that rounds above the PostgreSQL integer
   * maximum, throws before {@code fail_v1}; the worker never clamps it (ADR 0111).
   */
  static long retryDelayMilliseconds(Duration delay) {
    return Values.milliseconds(delay, "retryDelay", 0, MAX_RETRY_DELAY_MS);
  }

  /** The failure envelope of {@code protocol/v1/failures.json}. */
  static Map<String, @Nullable Object> failureEnvelope(Throwable error, boolean redact) {
    Map<String, @Nullable Object> envelope = new LinkedHashMap<>();
    if (redact) {
      envelope.put("name", REDACTED_NAME);
      envelope.put("message", REDACTED_MESSAGE);
      return envelope;
    }
    StringWriter stack = new StringWriter();
    error.printStackTrace(new PrintWriter(stack));
    // A durable replay conflict keeps its class name through a wrapper, as in Go and Rust.
    WorkhorseException conflict = replayConflict(error);
    String name = failureName(conflict == null ? error : conflict);
    String message = storable(error.getMessage() == null ? "" : error.getMessage());
    String trace = storable(stack.toString());
    envelope.put("name", utf8Prefix(name, ENVELOPE_NAME_MAX_BYTES));
    envelope.put("message", utf8Prefix(message, ENVELOPE_MESSAGE_MAX_BYTES));
    envelope.put("stack", utf8Prefix(trace, ENVELOPE_STACK_MAX_BYTES));
    if (!name.equals(envelope.get("name"))
        || !message.equals(envelope.get("message"))
        || !trace.equals(envelope.get("stack"))) {
      envelope.put("truncated", true);
    }
    return envelope;
  }

  // The UTF-8 byte limit of each envelope field, as protocol/v1/failures.json states it (SM-1983).
  // bound_error_envelope_v1 applies the same cut, so fail_v2 does not change this envelope.
  private static final int ENVELOPE_NAME_MAX_BYTES = 1024;
  private static final int ENVELOPE_MESSAGE_MAX_BYTES = 16384;
  private static final int ENVELOPE_STACK_MAX_BYTES = 65536;

  /**
   * The longest prefix of {@code text} whose UTF-8 form has at most {@code maxBytes} bytes. The cut
   * never splits a surrogate pair. {@link #storable} already replaced each lone surrogate with
   * U+FFFD, which has three bytes.
   */
  static String utf8Prefix(String text, int maxBytes) {
    // A UTF-16 code unit is at most three UTF-8 bytes, so a short text needs no count.
    if ((long) text.length() * 3 <= maxBytes) {
      return text;
    }
    int bytes = 0;
    int index = 0;
    while (index < text.length()) {
      int codePoint = text.codePointAt(index);
      int size = codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
      if (bytes + size > maxBytes) {
        return text.substring(0, index);
      }
      bytes += size;
      index += Character.charCount(codePoint);
    }
    return text;
  }

  /**
   * {@code text} with each NUL and each surrogate outside a pair replaced by U+FFFD. PostgreSQL
   * {@code jsonb} cannot store either, and a refused envelope would end the worker instead of
   * recording the handler's failure.
   */
  static String storable(String text) {
    StringBuilder out = null;
    for (int index = 0; index < text.length(); index++) {
      char character = text.charAt(index);
      boolean paired =
          Character.isHighSurrogate(character)
              && index + 1 < text.length()
              && Character.isLowSurrogate(text.charAt(index + 1));
      if (paired) {
        if (out != null) {
          out.append(character).append(text.charAt(index + 1));
        }
        index++;
        continue;
      }
      boolean refused = character == '\0' || Character.isSurrogate(character);
      if (refused && out == null) {
        out = new StringBuilder(text.length()).append(text, 0, index);
      }
      if (out != null) {
        out.append(refused ? '\uFFFD' : character);
      }
    }
    return out == null ? text : out.toString();
  }

  /**
   * The simple class name of {@code error}, or the generic name {@code Exception} for an anonymous
   * or hidden class, whose name is a type-system artifact.
   */
  static String failureName(Throwable error) {
    Class<?> type = error.getClass();
    String name = type.getSimpleName();
    if (type.isAnonymousClass() || type.isHidden() || name.isEmpty()) {
      return GENERIC_NAME;
    }
    for (String forbidden : FORBIDDEN_NAME_CHARACTERS) {
      if (name.contains(forbidden)) {
        return GENERIC_NAME;
      }
    }
    return name;
  }

  /**
   * The durable replay conflict of ADR 0098, or another terminal durable error, that {@code error}
   * is or wraps, or {@code null}. Each one ends the task with no retry. An oversized checkpoint
   * value is terminal because a retry runs the operation again and still cannot store its value
   * (SM-1982). A child limit or child result limit error is terminal because a retry replays the
   * same child calls and gets the same refusal (SM-2025). Such an error is terminal also inside a
   * wrapper, such as the {@code CompletionException} of a {@code join()}, as in Go and Rust
   * (SM-1512). The walk stays bounded against a cyclic chain.
   */
  static @Nullable WorkhorseException replayConflict(Throwable error) {
    Throwable current = error;
    for (int depth = 0; depth < CAUSE_DEPTH && current != null; depth++) {
      if (current instanceof ConflictException conflict) {
        return conflict;
      }
      if (current instanceof OperationRefusedException refusal
          && List.of("input_conflict", "policy_conflict", "exhausted").contains(refusal.status())) {
        return refusal;
      }
      if (current instanceof LimitExceededException limit
          && CHILD_OPERATIONS.contains(limit.operation())) {
        return limit;
      }
      if (current instanceof ChildResultLimitExceededException childResult) {
        return childResult;
      }
      if (current instanceof CheckpointValueSizeLimitException oversized) {
        return oversized;
      }
      current = current.getCause();
    }
    return null;
  }

  // ---------------------------------------------------------------------------------------------
  // Fast-tier completion

  /**
   * The fused claim that one fast-tier completion reserved: its limit, its cohort, and the wake
   * version when it reserved. A zero limit reserves nothing.
   */
  private record CompletionClaim(int limit, int cohort, long wakeVersion) {}

  /**
   * The statement key of batched completions: one statement for each queue and cohort. Each claim
   * of a worker names the same task types, so the key does not need them.
   */
  private record CompletionKey(String queue, int cohort) {}

  /**
   * One completion that waits for a batched {@code complete_many_and_claim_v2} statement. The
   * statement's sender fills {@code accepted}, {@code claimed}, {@code fullTier}, or {@code error},
   * and then counts down {@code done}. {@code lead} makes a waiting completion the sender of the
   * next statement.
   */
  private static final class PendingCompletion {
    final ClaimedTask task;
    final String encoded;
    final int limit;

    /**
     * The claim permit of this completion's fused claim, for the run of the attempt. The claim gate
     * of that run decides whether this completion claims, and the permit is held while its
     * statement runs.
     */
    final ClaimPermit permit;

    final CountDownLatch done = new CountDownLatch(1);
    volatile boolean accepted;
    volatile List<Claimed> claimed = List.of();
    volatile boolean fullTier;
    volatile @Nullable Throwable error;
    volatile boolean lead;

    /**
     * True when the claim gate of the attempt's run withheld this completion's claim before the
     * statement went out.
     */
    volatile boolean withheld;

    PendingCompletion(ClaimedTask task, RunState run, String encoded, int limit) {
      this.task = task;
      this.encoded = encoded;
      this.limit = limit;
      this.permit = new ClaimPermit(run);
    }

    void await() {
      boolean interrupted = false;
      while (true) {
        try {
          done.await();
          break;
        } catch (InterruptedException error) {
          interrupted = true;
        }
      }
      if (interrupted) {
        Thread.currentThread().interrupt();
      }
    }
  }

  /**
   * Completes a fast-tier attempt through the batched statement, and refills its slot. Completions
   * of one queue and cohort that arrive while its statement is in flight share the next one. The
   * statement also claims tasks into the slots that this call set aside. A queue that left the fast
   * tier after the claim rejects that statement, so the attempt completes through {@code
   * complete_v1} instead.
   */
  private boolean completeFast(Active task, String encoded) {
    ClaimedTask claimed = task.claimed.task;
    CompletionClaim reservation = reserveCompletionClaim(task);
    PendingCompletion pending =
        new PendingCompletion(claimed, task.run, encoded, reservation.limit);
    try {
      sendBatchedCompletion(pending, new CompletionKey(claimed.queue(), reservation.cohort));
    } finally {
      // A withheld claim settles as a failed one does: the reserved slots go back, and the queue
      // does not count as empty.
      settleCompletionClaim(
          task, reservation, pending.error != null || pending.withheld ? null : pending.claimed);
    }
    Throwable error = pending.error;
    if (error != null) {
      throw unchecked(error);
    }
    if (pending.fullTier) {
      return "t".equals(fencedRow(SqlCatalogue.COMPLETE_V1, claimed, encoded).text("accepted"));
    }
    return pending.accepted;
  }

  /**
   * Sets aside the slots that a completion's fused claim can fill (ADR 0076). The claim asks for
   * the free slots of the task's cohort plus the slot the task leaves. It claims nothing while the
   * worker stops, pauses, or waits after an empty claim. While another claim for the cohort is in
   * flight, it claims the other free slots only when they reach the refill batch, but it always
   * refills the slot the task leaves (SM-1833). It also claims nothing when another queue of the
   * worker has waited one fairness interval for a claim (ADR 0076, rule 17).
   */
  private CompletionClaim reserveCompletionClaim(Active task) {
    RunState run = task.run;
    int cohort = task.cohort;
    stateLock.lock();
    try {
      CompletionClaim idle = new CompletionClaim(0, cohort, wake.version());
      if (!run.open
          || stopRequested(run)
          || !run.errors.isEmpty()
          || isPaused()
          || run.claimError != null
          || run.emptyWait != null
          || !claimGateOpen(run)) {
        return idle;
      }
      int free = Math.min(slots.free(), slots.cohortFree(cohort)) + 1;
      if (free <= 0) {
        return idle;
      }
      // The completion gives its slot back, so the loop's next plain claim continues the rotation.
      int queueIndex = queueNames.indexOf(task.claimed.task.queue());
      if (!run.fairnessSkipPending && otherQueueWaiting(queueIndex)) {
        run.fairnessSkipPending = true;
        return idle;
      }
      boolean claiming = slots.wholeClaims > 0 || slots.claims[cohort] > 0;
      boolean held = claiming && free < slots.refillBatch;
      // Until the plain claim after a skip starts, a fused claim refills only its own slot, so it
      // cannot take the slot that the skipped completion gave back.
      int limit = held || run.fairnessSkipPending ? 1 : free;
      if (queueIndex >= 0) {
        queueAskedAt.set(queueIndex, System.nanoTime());
      }
      slots.reservedTotal += limit;
      slots.reserved[cohort] += limit;
      task.handedOver = true;
      slots.handedOverTotal++;
      slots.handedOver[cohort]++;
      return new CompletionClaim(limit, cohort, idle.wakeVersion);
    } finally {
      stateLock.unlock();
    }
  }

  /**
   * Whether a queue other than the one at {@code queueIndex} has had no claim for one fairness
   * interval: the poll interval, but at least the default poll interval. A fused claim asks only
   * its own queue, so while that queue has a backlog its completions keep every slot, and no plain
   * claim asks the other queues (ADR 0076, rule 17). A worker with one queue never waits for this.
   */
  private boolean otherQueueWaiting(int queueIndex) {
    if (queueNames.size() < 2) {
      return false;
    }
    long now = System.nanoTime();
    // A short poll would make the plain claims of rule 17 as frequent as the round trips.
    long interval = TimeUnit.MILLISECONDS.toNanos(Math.max(pollMs, DEFAULT_POLL_MS));
    for (int index = 0; index < queueNames.size(); index++) {
      if (index != queueIndex && now - queueAskedAt.get(index) >= interval) {
        return true;
      }
    }
    return false;
  }

  /**
   * Releases a fused claim's reservation and starts the tasks it claimed in its cohort. {@code
   * claimed} is {@code null} when the completion failed, or when the claim gate withheld its claim.
   * A result that returns after the claims of its run ended is abandoned, as an ordinary claim is:
   * its tasks do not run, their leases expire, and recovery returns them to the queue.
   */
  private void settleCompletionClaim(
      Active task, CompletionClaim reservation, @Nullable List<Claimed> returned) {
    if (reservation.limit == 0) {
      return;
    }
    RunState run = task.run;
    int abandoned = 0;
    stateLock.lock();
    try {
      List<Claimed> claimed = returned;
      if (claimed != null && !run.claimsOpen.get()) {
        abandoned = claimed.size();
        claimed = null;
      }
      slots.reservedTotal -= reservation.limit;
      slots.reserved[reservation.cohort] -= reservation.limit;
      // A claimed task took over this handler's slot. Without one, the slot stays this handler's
      // until it returns.
      if ((claimed == null || claimed.isEmpty()) && task.handedOver) {
        task.handedOver = false;
        slots.handedOverTotal--;
        slots.handedOver[reservation.cohort]--;
      }
      boolean handled = false;
      if (claimed != null) {
        for (Claimed next : claimed) {
          admit(next, reservation.cohort, task.run);
          handled |= handlers.containsKey(next.task.type());
        }
      }
      if (handled) {
        run.claimedAny = true;
        run.empty = 0;
      } else if (claimed != null && claimed.isEmpty() && queueNames.size() == 1) {
        // The fused claim asks one queue only, so it proves that queue empty when this worker has
        // no other.
        run.empty++;
        run.passEnded = true;
        if (run.emptyWait == null) {
          run.emptyWait =
              new EmptyWait(System.nanoTime() + dispatchWait(run), reservation.wakeVersion);
        }
      }
    } finally {
      stateLock.unlock();
    }
    if (abandoned > 0) {
      log(
          System.Logger.Level.WARNING,
          "workhorse.worker.claims_abandoned",
          "Claims still in flight at the shutdown deadline were abandoned",
          Map.of(Names.WORKER_CLAIMS, 1));
    }
    wake.signal();
  }

  /**
   * The completions that wait behind a statement in flight. A test reads it to know that a
   * completion queued behind another batch.
   */
  int completionsWaiting() {
    completionLock.lock();
    try {
      int waiting = 0;
      for (List<PendingCompletion> batch : pendingCompletions.values()) {
        waiting += batch.size();
      }
      return waiting;
    } finally {
      completionLock.unlock();
    }
  }

  /**
   * Sends a completion in the next statement of its key, and waits for its result. One statement
   * for each key is in flight. The first completion sends its own at once. Those that arrive
   * meanwhile wait, and the first of them sends them all together when the statement returns.
   */
  private void sendBatchedCompletion(PendingCompletion pending, CompletionKey key) {
    List<PendingCompletion> batch;
    completionLock.lock();
    try {
      List<PendingCompletion> waiting = pendingCompletions.get(key);
      if (waiting == null) {
        pendingCompletions.put(key, new ArrayList<>());
        batch = List.of(pending);
      } else {
        waiting.add(pending);
        batch = null;
      }
    } finally {
      completionLock.unlock();
    }
    if (batch == null) {
      pending.await();
      if (!pending.lead) {
        return;
      }
      completionLock.lock();
      try {
        batch = pendingCompletions.put(key, new ArrayList<>());
      } finally {
        completionLock.unlock();
      }
    }
    try {
      flushCompletions(key.queue, Objects.requireNonNull(batch));
    } finally {
      completionLock.lock();
      try {
        List<PendingCompletion> waiting = Objects.requireNonNull(pendingCompletions.get(key));
        if (waiting.isEmpty()) {
          pendingCompletions.remove(key);
        } else {
          PendingCompletion next = waiting.get(0);
          next.lead = true;
          next.done.countDown();
        }
      } finally {
        completionLock.unlock();
      }
    }
  }

  /**
   * Completes a batch in statements within the protocol's array and claim limits. A failed
   * statement fails only the completions it carried.
   */
  private void flushCompletions(String queueName, List<PendingCompletion> batch) {
    int start = 0;
    while (start < batch.size()) {
      int finish = start;
      int claimLimit = 0;
      while (finish < batch.size()
          && finish - start < COMPLETION_BATCH_LIMIT
          && claimLimit + batch.get(finish).limit <= COMPLETION_BATCH_LIMIT) {
        claimLimit += batch.get(finish).limit;
        finish++;
      }
      List<PendingCompletion> chunk = new ArrayList<>(batch.subList(start, finish));
      start = finish;
      try {
        sendCompletionChunk(queueName, chunk, claimLimit);
      } catch (Throwable error) {
        for (PendingCompletion member : chunk) {
          member.error = error;
        }
      } finally {
        for (PendingCompletion member : chunk) {
          member.done.countDown();
        }
      }
    }
  }

  /**
   * Sends one {@code complete_many_and_claim_v2} statement and answers every completion in it. The
   * chunk names its tasks in task ID order, as a heartbeat names its leases, so the two statements
   * lock shared runtime rows in the same order. A deadlock between the fused claim and another
   * worker's lease rolls the statement back with 40P01, and the fenced write sends it again.
   */
  private void sendCompletionChunk(
      String queueName, List<PendingCompletion> chunk, int claimLimit) {
    chunk.sort((left, right) -> left.task.id().toString().compareTo(right.task.id().toString()));
    List<String> ids = new ArrayList<>();
    List<String> fences = new ArrayList<>();
    List<String> results = new ArrayList<>();
    for (PendingCompletion member : chunk) {
      ids.add(member.task.id().toString());
      fences.add(Long.toString(member.task.fenceToken()));
      results.add(member.encoded);
    }
    long sentAt = System.nanoTime();
    List<Row> rows;
    // The claim limit is read on the borrowed connection before each attempt, a resend after a
    // deadlock too. Each completion claims only while the claim gate of its own run is open. The
    // heartbeat can lose its connection, or a run can end, while this chunk waits behind another
    // batch or for the pool. The statement then still settles every completion, and claims only
    // for those whose gate is open, with a claim limit of 0 when none is.
    AtomicInteger sentLimit = new AtomicInteger(claimLimit);
    // A send that only completes claims nothing, so only a send that can claim is watched.
    Runnable watch = claimLimit > 0 ? watchStatement("claim") : () -> {};
    try {
      rows =
          withConnection(
              connection ->
                  Sql.fencedRows(
                      connection,
                      fusedClaimStatement(),
                      () -> {
                        int limit = 0;
                        for (PendingCompletion member : chunk) {
                          member.withheld = member.limit > 0 && !member.permit.admit();
                          if (!member.withheld) {
                            limit += member.limit;
                          }
                        }
                        sentLimit.set(limit);
                        return claimParameters(
                            workerId,
                            Sql.textArray(ids),
                            Sql.textArray(fences),
                            Sql.textArray(results),
                            queueName,
                            Integer.toString(limit),
                            Long.toString(leaseMs),
                            claimTaskTypes);
                      }));
    } catch (FastTierUnsupportedException fullTier) {
      markFullTier(queueName, sentAt);
      for (PendingCompletion member : chunk) {
        member.fullTier = true;
      }
      return;
    } finally {
      watch.run();
      // The statement settled, so each fused claim of the chunk gives back its permit.
      for (PendingCompletion member : chunk) {
        member.permit.release();
      }
    }
    markFastTier(queueName);
    // Only the first row carries the accepted completions. A statement that claims nothing still
    // returns that row, with every claim column null.
    Set<UUID> accepted = new java.util.HashSet<>();
    if (!rows.isEmpty() && rows.get(0).text("accepted") != null) {
      accepted.addAll(Rows.uuids(rows.get(0), "accepted"));
    }
    List<Claimed> claimed = new ArrayList<>();
    for (Row row : rows) {
      if (row.text("task_id") != null) {
        claimed.add(claimed(row, queueName, sentAt, Worker::fastTier, true));
      }
    }
    logClaimed(claimed);
    int limitSent = sentLimit.get();
    if (limitSent > 0) {
      telemetry.claimed(queueName, sentAt, claimed.stream().map(task -> task.task).toList(), false);
    }
    reportFused(chunk.size(), limitSent, claimed.size());
    // Claimed tasks go to the completions in order, each up to the slots it reserved. A claim that
    // the gate withheld gets no task, and proves nothing about the queue.
    int offset = 0;
    for (PendingCompletion member : chunk) {
      member.accepted = accepted.contains(member.task.id());
      int end = Math.min(claimed.size(), offset + (member.withheld ? 0 : member.limit));
      member.claimed = List.copyOf(claimed.subList(offset, end));
      offset = end;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Batch delivery

  /**
   * Whether the worker drains and every task of {@code taskType} it admitted from {@code queueName}
   * has reached its batch coordinator, as {@code entered} records. No later member can join a batch
   * then. The caller holds the coordinator's lock.
   */
  boolean batchArrivalsComplete(String taskType, String queueName, Set<Active> entered) {
    if (!draining) {
      return false;
    }
    for (Active task : active) {
      ClaimedTask claimed = task.claimed.task;
      if (claimed.type().equals(taskType)
          && claimed.queue().equals(queueName)
          && !entered.contains(task)) {
        return false;
      }
    }
    return true;
  }

  boolean draining() {
    return draining;
  }

  /**
   * Records a batch's dispatch or failure evidence. A write failure only logs, because the evidence
   * must not decide the members' outcomes. The drain's interrupt waits until the write ends, as
   * {@link #withoutInterrupt} describes.
   */
  void recordBatchEvidence(
      SqlCatalogue.Statement statement,
      String phase,
      UUID batchId,
      String taskType,
      List<ClaimedTask> tasks,
      boolean full) {
    List<String> ids = new ArrayList<>();
    List<String> attempts = new ArrayList<>();
    List<String> fences = new ArrayList<>();
    for (ClaimedTask task : tasks) {
      ids.add(task.id().toString());
      attempts.add(Integer.toString(task.attempt()));
      fences.add(Long.toString(task.fenceToken()));
    }
    try {
      List<Row> rows =
          withoutInterrupt(
              connection ->
                  Sql.fencedRows(
                      connection,
                      statement,
                      batchId.toString(),
                      Sql.textArray(ids),
                      Sql.textArray(attempts),
                      Sql.textArray(fences),
                      workerId));
      Long recorded = rows.isEmpty() ? null : rows.get(0).longValue("recorded");
      if (recorded == null || recorded != tasks.size()) {
        throw new WorkhorseException("PostgreSQL did not record every batch member");
      }
    } catch (RuntimeException error) {
      Map<String, @Nullable Object> attributes = batchAttributes(taskType, tasks, full);
      attributes.put("workhorse.handler.batch.evidence_phase", phase);
      attributes.put("error.type", error.getClass().getName());
      log(
          System.Logger.Level.WARNING,
          "workhorse.handler.batch_evidence_failed",
          "Batch execution evidence could not be persisted",
          attributes);
    }
  }

  /** Logs one batch as it starts. */
  void recordBatchDispatch(String taskType, List<ClaimedTask> tasks, boolean full, long lingerMs) {
    telemetry.batch(taskType, tasks, full, lingerMs);
    Map<String, @Nullable Object> attributes = batchAttributes(taskType, tasks, full);
    attributes.put("workhorse.handler.batch.linger_ms", lingerMs);
    log(
        System.Logger.Level.INFO,
        "workhorse.handler.batch_dispatched",
        "Task batch dispatched",
        attributes);
  }

  private static Map<String, @Nullable Object> batchAttributes(
      String taskType, List<ClaimedTask> tasks, boolean full) {
    Map<String, @Nullable Object> attributes = new LinkedHashMap<>();
    attributes.put("workhorse.queue.name", tasks.get(0).queue());
    attributes.put("workhorse.task.type", taskType);
    attributes.put("workhorse.handler.batch.full", full);
    attributes.put("workhorse.handler.batch.size", tasks.size());
    return attributes;
  }

  // ---------------------------------------------------------------------------------------------
  // Leases

  /** One attempt's hold on its lease: the heartbeat membership and the lease watchdog. */
  static final class Ownership {
    final AtomicLong renewedAt;
    final long leaseNanos;
    final CountDownLatch stop = new CountDownLatch(1);
    final List<Exception> errors = new CopyOnWriteArrayList<>();
    final ReentrantLock settlement = new ReentrantLock();

    /** True while a heartbeat settlement waits or runs, so repeated statuses coalesce. */
    final AtomicBoolean settling = new AtomicBoolean();

    private final AtomicBoolean released = new AtomicBoolean();
    private volatile @Nullable Runnable unregister;
    private volatile @Nullable Thread watchdog;

    /**
     * Guards the local lease window. A renewal and the watchdog check the window under it, so a
     * renewal cannot move a window that has already ended.
     */
    private final ReentrantLock window = new ReentrantLock();

    /** True once the window has ended. Only one caller closes it and ends the attempt. */
    private boolean lapsed;

    Ownership(long renewedAt, long leaseNanos) {
      this.renewedAt = new AtomicLong(renewedAt);
      this.leaseNanos = leaseNanos;
    }

    /**
     * Applies an accepted round that left at {@code sentAt}. Returns {@code true} when the window
     * had already ended: the round then renews nothing, this call closes the window, and the caller
     * must end the attempt as the watchdog would. A late answer never opens the window again.
     */
    boolean renew(long sentAt) {
      window.lock();
      try {
        if (lapsed || stop.getCount() == 0) {
          return false;
        }
        if (leaseDeadline() - System.nanoTime() <= 0) {
          lapsed = true;
          return true;
        }
        renewedAt.accumulateAndGet(sentAt, (current, sent) -> sent - current > 0 ? sent : current);
        return false;
      } finally {
        window.unlock();
      }
    }

    /** The time left in the window at {@code now}, or at most zero once it has ended. */
    long leaseRemaining(long now) {
      window.lock();
      try {
        return lapsed ? 0 : leaseDeadline() - now;
      } finally {
        window.unlock();
      }
    }

    /**
     * Closes a window that has ended. Returns {@code true} for the one caller that closes it, which
     * then ends the attempt. A window that has ended cannot be renewed, so this cannot race a
     * renewal.
     */
    boolean lapse() {
      window.lock();
      try {
        if (lapsed) {
          return false;
        }
        lapsed = true;
        return true;
      } finally {
        window.unlock();
      }
    }

    long leaseDeadline() {
      return renewedAt.get() + leaseNanos;
    }

    void start(Runnable unregister, Thread watchdog) {
      this.unregister = unregister;
      this.watchdog = watchdog;
    }

    /** Stops renewing without waiting for the watchdog. A shutdown abandons with this. */
    void abandon() {
      Runnable current = unregister;
      if (current != null) {
        current.run();
      }
      stop.countDown();
    }

    /** Whether {@link #release} ran, so the attempt no longer owns its lease. */
    boolean released() {
      return released.get();
    }

    /** Stops renewing and waits for the watchdog. Only the first call acts. */
    void release() {
      if (!released.compareAndSet(false, true)) {
        return;
      }
      abandon();
      Thread current = watchdog;
      if (current != null && !current.equals(Thread.currentThread())) {
        joinQuietly(current);
      }
    }
  }

  /**
   * Decides one attempt's outcome. The first submission wins, whether it comes from the handler,
   * the heartbeat, or the worker.
   */
  static final class Arbiter {
    private final AtomicReference<@Nullable Outcome> outcome = new AtomicReference<>();
    private final AtomicReference<@Nullable Outcome> released = new AtomicReference<>();

    @Nullable Outcome outcome() {
      return outcome.get();
    }

    /**
     * The outcome the attempt reports: the suspension that a durable write released the task for,
     * when one did, because the heartbeat reports that release as a lost lease.
     */
    @Nullable Outcome reportedOutcome() {
      Outcome suspension = released.get();
      return suspension != null ? suspension : outcome.get();
    }

    /** Submits an outcome. Returns whether it won. */
    boolean submit(Outcome submitted) {
      return outcome.compareAndSet(null, submitted);
    }

    /**
     * Replaces a cancellation that PostgreSQL refused to acknowledge with a lost lease. A heartbeat
     * round can submit the cancellation request first, but the worker settled nothing.
     */
    void refuseCancellation() {
      outcome.compareAndSet(Outcome.CANCELLED, Outcome.LEASE_EXPIRED);
    }

    /**
     * Records that a fenced durable write released the task for the suspension {@code suspension}.
     * The attempt then suspends whichever outcome won.
     */
    void release(Outcome suspension) {
      released.compareAndSet(null, suspension);
    }

    boolean released() {
      return released.get() != null;
    }

    boolean suspended() {
      Outcome current = outcome.get();
      return released()
          || current == Outcome.SUSPENDED_FOR_WAIT
          || current == Outcome.SUSPENDED_FOR_CHILD;
    }
  }

  /** Registers the attempt with the heartbeat and starts its lease watchdog. */
  private void own(
      ClaimedTask task, Ownership ownership, Arbiter arbiter, TaskCancellation cancellation) {
    Consumer<Exception> failAttempt =
        error -> {
          ownership.errors.add(error);
          cancellation.cancel(CancellationReason.LEASE_LOST);
        };
    long intervalNanos = TimeUnit.MILLISECONDS.toNanos(heartbeatMs);
    Heartbeat.Member member =
        new Heartbeat.Member() {
          @Override
          public String workerId() {
            return workerId;
          }

          @Override
          public UUID taskId() {
            return task.id();
          }

          @Override
          public long fenceToken() {
            return task.fenceToken();
          }

          @Override
          public long leaseMs() {
            return leaseMs;
          }

          @Override
          public long intervalNanos() {
            return intervalNanos;
          }

          @Override
          public long leaseEndsAt() {
            return ownership.leaseDeadline();
          }

          @Override
          public void renew(long sentAt) {
            log(
                System.Logger.Level.DEBUG,
                "workhorse.task.heartbeat_accepted",
                "Task heartbeat accepted",
                taskAttributes(task));
            acceptRenewal(ownership, arbiter, cancellation, sentAt);
          }

          @Override
          public Telemetry telemetry() {
            return telemetry.telemetry();
          }

          @Override
          public void lateRenewals(int count, long marginNanos) {
            reportLateRenewals(count, marginNanos);
          }

          @Override
          public void roundFailed(String reason, String errorType) {
            log(
                System.Logger.Level.WARNING,
                "workhorse.worker.heartbeat_round_failed",
                "Heartbeat round failed; the worker retries",
                Map.of(Names.HEARTBEAT_FAILURE_REASON, reason, "error.type", errorType));
          }

          @Override
          public void settle(String status) {
            Map<String, @Nullable Object> attributes = taskAttributes(task);
            attributes.put("workhorse.heartbeat.status", status);
            telemetry.heartbeatRejected(status);
            log(
                System.Logger.Level.INFO,
                "workhorse.task.heartbeat_rejected",
                "Task heartbeat rejected",
                attributes);
            // Another transaction held the task's row. The round renewed nothing and gave no
            // ownership verdict, so the lease watchdog keeps its window and the heartbeat retries.
            if (status.equals("busy")) {
              return;
            }
            // The settlement can wait for this attempt's lock and send a statement. The shared
            // heartbeat thread renews every other lease, so the settlement runs off it. A status
            // that arrives while one settlement is pending adds nothing, so it is dropped.
            if (!ownership.settling.compareAndSet(false, true)) {
              return;
            }
            Thread.ofVirtual()
                .name("workhorse-settlement-" + task.id())
                .start(
                    () ->
                        settleOwned(
                            ownership,
                            () -> {
                              try {
                                if (status.equals("deadline_exceeded")
                                    || status.equals("timeout_exceeded")) {
                                  // A failed request does not confirm the expiry, so the handler
                                  // keeps running. The next round and the expiry watch ask again
                                  // (SM-1934).
                                  requestExpiration(task, arbiter, cancellation);
                                } else {
                                  deliverStatus(status, arbiter, cancellation);
                                }
                              } catch (RuntimeException error) {
                                failAttempt.accept(error);
                              }
                            }));
          }

          @Override
          public void fail(Exception error) {
            failAttempt.accept(error);
          }
        };
    Runnable unregister = heartbeat.register(member);
    Thread watchdog =
        Thread.ofVirtual()
            .name("workhorse-expiration-" + task.id())
            .unstarted(() -> watchExpiration(task, ownership, arbiter, cancellation, failAttempt));
    ownership.start(unregister, watchdog);
    watchdog.start();
  }

  /**
   * Runs {@code settle} for a heartbeat status under the settlement lock of {@code ownership}. An
   * attempt that ended while the settlement waited for the lock has released its ownership. Then
   * the settlement does nothing, so a finished attempt sends no expiry request.
   */
  static void settleOwned(Ownership ownership, Runnable settle) {
    ownership.settlement.lock();
    try {
      if (ownership.released()) {
        return;
      }
      settle.run();
    } finally {
      ownership.settlement.unlock();
      ownership.settling.set(false);
    }
  }

  /**
   * Ends an attempt locally when its lease lapses unrenewed, and asks PostgreSQL to settle a
   * deadline or an attempt timeout when one passes. While PostgreSQL answers {@code not_due}, the
   * first retry waits {@link #EXPIRATION_RETRY_NANOS} and each later one waits twice as long, up to
   * {@link #EXPIRATION_RETRY_MAX_NANOS}. Each request locks the task row, so a short fixed retry
   * makes the heartbeat of the attempt answer {@code busy} (SM-1701).
   */
  private void watchExpiration(
      ClaimedTask task,
      Ownership ownership,
      Arbiter arbiter,
      TaskCancellation cancellation,
      Consumer<Exception> failAttempt) {
    try {
      watchExpiration(
          earliest(task.deadlineAt(), task.attemptTimeoutAt()),
          Clock.systemUTC(),
          ownership,
          () -> {
            ownership.settlement.lock();
            try {
              return requestExpiration(task, arbiter, cancellation);
            } finally {
              ownership.settlement.unlock();
            }
          },
          () -> expireLease(ownership, arbiter, cancellation));
    } catch (InterruptedException interrupted) {
      Thread.currentThread().interrupt();
    } catch (RuntimeException error) {
      failAttempt.accept(error);
    }
  }

  /**
   * Waits on the lease window of {@code ownership} and on {@code expirationAt}. If the window ends
   * first, it calls {@code loseLease}. If the expiry passes first, it calls {@code ask}, and again
   * while {@code ask} answers {@code not_due}. The expiry is a database timestamp, so {@code
   * wallClock} converts it to a monotonic due time once. Every wait reads only the monotonic clock,
   * so a step of the wall clock does not move it (SM-1869).
   */
  static void watchExpiration(
      @Nullable Instant expirationAt,
      Clock wallClock,
      Ownership ownership,
      Supplier<@Nullable String> ask,
      Runnable loseLease)
      throws InterruptedException {
    // A past expiry is due now. nanosUntil saturates, and the sum can wrap, so every comparison
    // below uses a difference of monotonic values.
    Long expirationDue =
        expirationAt == null ? null : System.nanoTime() + nanosUntil(wallClock, expirationAt);
    Long retryAt = null;
    long retry = EXPIRATION_RETRY_NANOS;
    while (true) {
      Long dueAt = retryAt != null ? retryAt : expirationDue;
      Long delay = dueAt == null ? null : dueAt - System.nanoTime();
      long leaseDelay = ownership.leaseRemaining(System.nanoTime());
      if (delay == null || leaseDelay < delay) {
        if (leaseDelay > 0) {
          if (ownership.stop.await(leaseDelay, TimeUnit.NANOSECONDS)) {
            return;
          }
          continue;
        }
        // A late accepted answer can close the window first. It then ends the attempt itself.
        if (ownership.lapse()) {
          loseLease.run();
        }
        return;
      }
      if (ownership.stop.await(Math.max(0, delay), TimeUnit.NANOSECONDS)) {
        return;
      }
      if (!"not_due".equals(ask.get())) {
        return;
      }
      retryAt = System.nanoTime() + retry;
      retry = Math.min(retry * 2, EXPIRATION_RETRY_MAX_NANOS);
    }
  }

  /**
   * Applies an accepted heartbeat round that left at {@code sentAt}. An answer that arrives after
   * the local window ended renews nothing, and ends the attempt with a lost lease, as the watchdog
   * would.
   */
  static void acceptRenewal(
      Ownership ownership, Arbiter arbiter, TaskCancellation cancellation, long sentAt) {
    if (ownership.renew(sentAt)) {
      expireLease(ownership, arbiter, cancellation);
    }
  }

  /** Ends an attempt whose local lease window closed without an accepted renewal. */
  private static void expireLease(
      Ownership ownership, Arbiter arbiter, TaskCancellation cancellation) {
    arbiter.submit(Outcome.LEASE_EXPIRED);
    ownership.abandon();
    cancellation.cancel(CancellationReason.LEASE_LOST);
  }

  private static @Nullable Instant earliest(@Nullable Instant first, @Nullable Instant second) {
    if (first == null) {
      return second;
    }
    if (second == null) {
      return first;
    }
    return first.isBefore(second) ? first : second;
  }

  /** The nanoseconds until {@code time}: zero for a past time, saturated for a far one. */
  private static long nanosUntil(Clock wallClock, Instant time) {
    Duration remaining = Duration.between(wallClock.instant(), time);
    if (remaining.isNegative()) {
      return 0;
    }
    try {
      return remaining.toNanos();
    } catch (ArithmeticException overflow) {
      return Long.MAX_VALUE;
    }
  }

  /**
   * Asks PostgreSQL to settle the expiry, as {@link #settleExpiration} does. A failed request
   * proves nothing about the expiry: the worker logs it and answers {@code not_due}, so the handler
   * keeps running and the watch asks again after its backoff. The lease watchdog still ends an
   * attempt that nobody renews (SM-1934).
   */
  private @Nullable String requestExpiration(
      ClaimedTask task, Arbiter arbiter, TaskCancellation cancellation) {
    try {
      return settleExpiration(task, arbiter, cancellation);
    } catch (RuntimeException error) {
      Map<String, @Nullable Object> attributes = taskAttributes(task);
      attributes.put("error.type", error.getClass().getName());
      log(
          System.Logger.Level.WARNING,
          "workhorse.worker.expiration_request_failed",
          "Ownership expiration request failed; the worker asks again",
          attributes);
      return "not_due";
    }
  }

  private @Nullable String settleExpiration(
      ClaimedTask task, Arbiter arbiter, TaskCancellation cancellation) {
    String status = expireOwned(task);
    if (!"not_due".equals(status)) {
      deliverStatus(status, arbiter, cancellation);
    }
    return status;
  }

  /**
   * Asks PostgreSQL to settle a due deadline or attempt timeout under the attempt's fence, and
   * records the telemetry and the log line for a settled one. Returns the expiration status.
   */
  private @Nullable String expireOwned(ClaimedTask task) {
    Row row = fencedRow(SqlCatalogue.EXPIRE_OWNED_TELEMETRY_V1, task);
    String status = row.text("status");
    if ("not_due".equals(status)) {
      return status;
    }
    telemetry.expired(task, row);
    Map<String, @Nullable Object> attributes = taskAttributes(task);
    attributes.put("workhorse.expiration.status", status);
    log(
        System.Logger.Level.INFO,
        "workhorse.task.ownership_expired",
        "Owned task lease expired",
        attributes);
    return status;
  }

  /** Submits the outcome a heartbeat or expiration status names, and cancels the handler. */
  private static void deliverStatus(
      @Nullable String status, Arbiter arbiter, TaskCancellation cancellation) {
    Outcome outcome = outcomeFor(status, Set.of("accepted"), "heartbeat");
    if (outcome == null) {
      return;
    }
    arbiter.submit(outcome);
    cancellation.cancel(
        switch (outcome) {
          case CANCELLED -> CancellationReason.REQUESTED;
          case DEADLINE_EXCEEDED -> CancellationReason.DEADLINE_EXCEEDED;
          case ATTEMPT_TIMEOUT -> CancellationReason.EXECUTION_TIMEOUT;
          default -> CancellationReason.LEASE_LOST;
        });
  }

  private static @Nullable Outcome outcomeFor(
      @Nullable String status, Set<String> neutral, String operation) {
    if (status == null) {
      throw new UnexpectedStatusException(operation, null);
    }
    if (neutral.contains(status)) {
      return null;
    }
    return switch (status) {
      case "cancel_requested" -> Outcome.CANCELLED;
      case "deadline_exceeded" -> Outcome.DEADLINE_EXCEEDED;
      case "timeout_exceeded" -> Outcome.ATTEMPT_TIMEOUT;
      case "stale" -> Outcome.LEASE_EXPIRED;
      default -> throw new UnexpectedStatusException(operation, status);
    };
  }

  /**
   * Submits the outcome for a status that the worker's own write returned. A cancel request is
   * acknowledged. A {@code stale} answer settles its cause, as {@link #settleRefusal} describes. A
   * lost lease submits {@link Outcome#LEASE_EXPIRED} and throws {@link LeaseLostException}. The
   * reconciliation waits for a heartbeat settlement of {@code ownership}, as {@link
   * #reconcileRefusal} describes.
   */
  private void settleStatus(
      ClaimedTask task,
      @Nullable String status,
      Arbiter arbiter,
      String operation,
      Set<String> neutral,
      Outcome neutralOutcome,
      @Nullable Ownership ownership) {
    Outcome outcome = outcomeFor(status, neutral, operation);
    if (outcome == null) {
      arbiter.submit(neutralOutcome);
      return;
    }
    if (outcome == Outcome.LEASE_EXPIRED) {
      // A lease that lapsed under an unchanged fence can still settle a due boundary. The span
      // then takes its outcome from the settled cause, as after a refused completion.
      telemetry.handlerSpanOutcome(null);
      reconcileRefusal(task, ownership, arbiter, operation);
      return;
    }
    if (outcome == Outcome.CANCELLED && !acknowledgeCancel(task)) {
      // The worker settled nothing, so the attempt reports the lost lease, also on the span.
      telemetry.handlerSpanOutcome(null);
      arbiter.submit(Outcome.LEASE_EXPIRED);
      arbiter.refuseCancellation();
      throw new LeaseLostException(task.id(), operation);
    }
    arbiter.submit(outcome);
  }

  /**
   * Stops renewing and reports whether the heartbeat already decided the attempt. Throws the
   * heartbeat's error when it failed and nothing decided the attempt.
   */
  private boolean finishOwnership(ClaimedTask task, Ownership ownership, Arbiter arbiter) {
    ownership.release();
    // A task that a durable write released needs nothing more from the worker, whichever outcome
    // won.
    if (arbiter.released()) {
      return true;
    }
    Outcome outcome = arbiter.outcome();
    if (outcome != null) {
      switch (outcome) {
        case SUSPENDED_FOR_WAIT, SUSPENDED_FOR_CHILD, DEADLINE_EXCEEDED, ATTEMPT_TIMEOUT -> {
          return true;
        }
        case CANCELLED -> {
          if (!acknowledgeCancel(task)) {
            throw new LeaseLostException(task.id(), "cancel");
          }
          return true;
        }
        case LEASE_EXPIRED -> throw new LeaseLostException(task.id(), "heartbeat");
        default -> {}
      }
    }
    if (!ownership.errors.isEmpty()) {
      throw unchecked(ownership.errors.get(0));
    }
    return false;
  }

  /**
   * Like {@link #finishOwnership}, for a handler that returned or threw an exception. A handler
   * that did either after a durable call suspended it kept the suspension; the attempt still
   * suspends, and the worker logs a warning.
   */
  private boolean finishSuspended(ClaimedTask task, Ownership ownership, Arbiter arbiter) {
    if (!finishOwnership(task, ownership, arbiter)) {
      return false;
    }
    if (arbiter.suspended()) {
      Map<String, @Nullable Object> attributes = taskAttributes(task);
      attributes.put(
          "workhorse.handler.outcome",
          arbiter.reportedOutcome() == Outcome.COMPLETED ? "succeeded" : "suspended");
      log(
          System.Logger.Level.WARNING,
          "workhorse.handler.signal_swallowed",
          "Task handler swallowed its abort signal",
          attributes);
    }
    return true;
  }

  private boolean acknowledgeCancel(ClaimedTask task) {
    boolean accepted =
        "t".equals(fencedRow(SqlCatalogue.ACKNOWLEDGE_CANCEL_V1, task).text("accepted"));
    Map<String, @Nullable Object> attributes = taskAttributes(task);
    attributes.put("workhorse.cancel.accepted", accepted);
    log(
        System.Logger.Level.INFO,
        "workhorse.task.cancellation_acknowledged",
        "Task cancellation acknowledged",
        attributes);
    return accepted;
  }

  // ---------------------------------------------------------------------------------------------
  // Results

  private void validateResult(ClaimedTask task, @Nullable Object result) {
    String version = task.contractVersion();
    if (version == null) {
      return;
    }
    List<String> key = List.of(task.type(), version);
    ContractSchema schema = resultContracts.get(key);
    if (schema == null) {
      List<Row> rows =
          withConnection(
              connection ->
                  Sql.rows(
                      connection, SqlCatalogue.GET_CONTRACT_DEFINITION_V1, task.type(), version));
      if (rows.size() != 1) {
        throw new ContractUnavailableException(task.type(), version);
      }
      Map<String, @Nullable Object> document =
          Json.object(run.workhorse.internal.Contracts.storedSchema(rows.get(0)));
      if (document == null || !document.containsKey("result")) {
        throw new ContractUnavailableException(task.type(), version);
      }
      schema = new ContractSchema(document.get("result"));
      resultContracts.put(key, schema);
    }
    if (!schema.valid(result)) {
      throw new ContractValidationException(task.type(), version, "result");
    }
  }

  /**
   * PostgreSQL refuses a {@code jsonb} string or key that holds NUL, and that refusal would end the
   * worker rather than the attempt. The core's parser already refused a lone surrogate. The error
   * carries no part of the result, so the failure envelope that reports it stays storable.
   */
  private static void checkStorable(ClaimedTask task, @Nullable Object value) {
    checkStorable(task.type() + " result", value);
  }

  /** Throws for a value whose {@code jsonb} PostgreSQL cannot store. */
  static void checkStorable(String label, @Nullable Object value) {
    if (holdsNul(value, 0)) {
      throw new IllegalArgumentException(
          label + " contains a NUL character, which PostgreSQL jsonb cannot store");
    }
  }

  private static boolean holdsNul(@Nullable Object value, int depth) {
    if (value instanceof String text) {
      return text.indexOf('\0') >= 0;
    }
    if (value instanceof List<?> items) {
      for (Object item : items) {
        if (holdsNul(item, depth + 1)) {
          return true;
        }
      }
    }
    if (value instanceof Map<?, ?> members) {
      for (Map.Entry<?, ?> member : members.entrySet()) {
        if (holdsNul(member.getKey(), depth + 1) || holdsNul(member.getValue(), depth + 1)) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * PostgreSQL refuses a result whose {@code jsonb} text exceeds the task's limit, and that refusal
   * would end the worker rather than the attempt, so the worker measures the same text first.
   * Without exponent notation that text is at most twice as long as the compact JSON, which lets
   * most results skip the exact measure.
   */
  private static void checkResultSize(ClaimedTask task, String encoded) {
    Long limit = task.resultMaxBytes();
    if (limit == null) {
      return;
    }
    long compact = encoded.getBytes(StandardCharsets.UTF_8).length;
    if (compact * 2 <= limit && !EXPONENT_NUMBER.matcher(encoded).find()) {
      return;
    }
    long actual = JsonbSize.of(encoded);
    if (actual > limit) {
      throw new ValueSizeLimitException(task.type(), "result", actual, limit);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Statements

  interface SqlBody<T extends @Nullable Object> {
    T run(Connection connection);
  }

  /** Runs {@code body} on a connection from the pool, in autocommit. */
  <T extends @Nullable Object> T withConnection(SqlBody<T> body) {
    Connection connection;
    try {
      connection = connections.acquire();
    } catch (SQLException error) {
      throw Sql.translate(error);
    }
    T result;
    try {
      result = body.run(connection);
    } catch (RuntimeException | Error error) {
      try {
        connections.release(connection, false);
      } catch (SQLException release) {
        error.addSuppressed(Sql.translate(release));
      }
      throw error;
    }
    try {
      connections.release(connection, false);
    } catch (SQLException error) {
      throw Sql.translate(error);
    }
    return result;
  }

  /**
   * Runs {@code body} on a connection from the pool, in autocommit. {@code body} can call caller
   * code, such as the codec, so the drain's interrupt can reach it. The acquire and the release are
   * the worker's own statements, so in a handler region the interrupt waits for each of them, as
   * {@link #withoutInterrupt} describes. A read inside {@code body} defers the interrupt with
   * {@link #withDeferredInterrupt}.
   */
  <T extends @Nullable Object> T withCallerConnection(SqlBody<T> body) {
    Connection connection =
        withDeferredInterrupt(
            () -> {
              try {
                return connections.acquire();
              } catch (SQLException error) {
                throw Sql.translate(error);
              }
            });
    T result;
    try {
      result = body.run(connection);
    } catch (RuntimeException | Error error) {
      withDeferredInterrupt(
          () -> {
            try {
              connections.release(connection, false);
            } catch (SQLException release) {
              error.addSuppressed(Sql.translate(release));
            }
            return null;
          });
      throw error;
    }
    withDeferredInterrupt(
        () -> {
          try {
            connections.release(connection, false);
          } catch (SQLException error) {
            throw Sql.translate(error);
          }
          return null;
        });
    return result;
  }

  /**
   * The rows of a read on a connection from the pool. In a handler region, the drain's interrupt
   * waits until the read ends, as {@link #withoutInterrupt} describes.
   */
  List<Row> rows(SqlCatalogue.Statement statement, @Nullable Object... parameters) {
    return withoutInterrupt(connection -> Sql.rows(connection, statement, parameters));
  }

  boolean batchHandler(String type) {
    return coordinators.containsKey(type);
  }

  boolean versionedHandler(String type) {
    Registration registration = handlers.get(type);
    return registration != null && registration.version != null;
  }

  private <T> T permitStatement(SqlBody<T> body) {
    return withDeferredInterrupt(
        () -> {
          try (Connection connection = dataSource.getConnection();
              PermitConnection permit = PermitConnection.open(connection)) {
            return body.run(permit.connection());
          } catch (SQLException error) {
            throw Sql.translate(error);
          }
        });
  }

  /** A lifecycle write returns exactly one row; anything else means the protocol changed. */
  Row fencedRow(SqlCatalogue.Statement statement, ClaimedTask task, @Nullable Object... rest) {
    return fencedRow(statement == SqlCatalogue.CHECKPOINT_PERMIT_V1, statement, task, rest);
  }

  Row fencedRow(
      boolean permitted,
      SqlCatalogue.Statement statement,
      ClaimedTask task,
      @Nullable Object... rest) {
    Object[] parameters = new Object[3 + rest.length];
    parameters[0] = task.id().toString();
    parameters[1] = workerId;
    parameters[2] = Long.toString(task.fenceToken());
    System.arraycopy(rest, 0, parameters, 3, rest.length);
    SqlBody<List<Row>> write = connection -> Sql.fencedRows(connection, statement, parameters);
    List<Row> rows = permitted ? permitStatement(write) : withoutInterrupt(write);
    if (rows.size() != 1) {
      throw new WorkhorseException(
          "PostgreSQL lifecycle transition did not return exactly one row");
    }
    return rows.get(0);
  }

  // ---------------------------------------------------------------------------------------------
  // Support

  /** Logs one handler of the builder, as the TypeScript {@code handle} and {@code handleBatch}. */
  private void logRegistered(String taskType, @Nullable BatchOptions batch) {
    Map<String, @Nullable Object> attributes = new LinkedHashMap<>();
    attributes.put("workhorse.task.type", taskType);
    if (batch != null) {
      attributes.put("workhorse.handler.batch.max_size", batch.maxSize());
      attributes.put("workhorse.handler.batch.linger_ms", batch.linger().toMillis());
    }
    log(
        System.Logger.Level.DEBUG,
        "workhorse.handler.registered",
        batch == null ? "Task handler registered" : "Batch task handler registered",
        attributes);
  }

  Map<String, @Nullable Object> taskAttributes(ClaimedTask task) {
    Map<String, @Nullable Object> attributes = new LinkedHashMap<>();
    attributes.put("workhorse.queue.name", task.queue());
    attributes.put("workhorse.task.id", task.id().toString());
    attributes.put("workhorse.task.type", task.type());
    attributes.put("workhorse.task.attempt", task.attempt());
    return attributes;
  }

  /**
   * Writes one worker record, with {@code workhorse.worker.id}, to the one destination that the log
   * sink selects: {@link Builder#logger}, else OpenTelemetry, else standard output (ADR 0131). A
   * destination that throws never reaches the caller, because a log record must not change a claim,
   * a settlement, or a handler run. A record without an event name has a {@code null} {@code
   * event}.
   */
  void log(
      System.Logger.Level level, @Nullable String event, String body, Map<String, ?> attributes) {
    Map<String, @Nullable Object> fields = new LinkedHashMap<>();
    fields.put("workhorse.worker.id", workerId);
    fields.putAll(attributes);
    logSink.log(level, event, body, fields);
  }

  /**
   * Writes the record of a cancellation callback of {@code task} that threw. The record has no
   * event name, as before ADR 0131. It names the error type only.
   */
  private void cancellationCallbackFailed(ClaimedTask task, String errorType) {
    Map<String, @Nullable Object> attributes = taskAttributes(task);
    attributes.put("error.type", errorType);
    log(System.Logger.Level.WARNING, null, "Cancellation callback failed", attributes);
  }

  /**
   * Calls an application reporter callback so that its failure never reaches the run. A reporter
   * observes the worker. It is not part of the dispatch contract, so a throw from it must not stop
   * claims or change the result of the run.
   */
  private void callReporter(String name, @Nullable Consumer<Throwable> reporter, Throwable error) {
    if (reporter == null) {
      return;
    }
    try {
      reporter.accept(error);
    } catch (RuntimeException failure) {
      reporterFailed(name, failure);
    }
  }

  /**
   * The logger is the diagnostic path, so a failed reporter is never called again for its own
   * failure. The interval bounds the output of a reporter that always fails. The record names the
   * error type only, because the error message can hold application data.
   */
  private void reporterFailed(String name, RuntimeException failure) {
    long suppressed =
        reporterFailures
            .computeIfAbsent(name, ignored -> new ReporterFailures())
            .admit(System.nanoTime());
    if (suppressed < 0) {
      return;
    }
    String detail = suppressed > 0 ? " after " + suppressed + " unreported failures" : "";
    String reporter = reporterValue(name);
    Map<String, @Nullable Object> fields = new LinkedHashMap<>();
    fields.put(Names.WORKER_REPORTER, reporter);
    fields.put("error.type", failure.getClass().getName());
    // The body names the callback with its shared value (ADR 0131, 6). Standard output and
    // OpenTelemetry get WARN, and a System.Logger keeps ERROR (ADR 0131, 4.3).
    log(
        System.Logger.Level.ERROR,
        "workhorse.worker.reporter_failed",
        "Workhorse worker " + reporter + " reporter failed" + detail,
        fields);
  }

  /** The {@code workhorse.worker.reporter} value of a reporter callback, which every SDK shares. */
  private static String reporterValue(String name) {
    return switch (name) {
      case "onRegistrationError" -> "registration_error";
      case "onNotificationError" -> "notification_error";
      default -> throw new IllegalArgumentException("Unknown reporter callback " + name);
    };
  }

  /** When the worker last logged a failure of one reporter callback. */
  static final class ReporterFailures {
    private boolean reported;
    long reportedAt;
    // Failures since reportedAt that the worker did not log.
    private long suppressed;

    /**
     * Returns the failures that the worker did not log since the last one it logged, or -1 when the
     * worker does not log this failure.
     */
    synchronized long admit(long now) {
      if (reported && now - reportedAt < REPORTER_FAILURE_REPORT_NANOS) {
        suppressed++;
        return -1;
      }
      long unreported = suppressed;
      reported = true;
      reportedAt = now;
      suppressed = 0;
      return unreported;
    }
  }

  /**
   * Writes the type of the error that ended a run of {@link #start} without a stop, as {@code
   * workhorse.worker.run_failed}, to the destination of each worker record. The record names the
   * error type only, because the message and the stack trace can hold application data. The line is
   * complete when the call returns, so the thread of {@link #start} ends after it.
   */
  private void logFailure(Throwable error) {
    log(
        System.Logger.Level.ERROR,
        "workhorse.worker.run_failed",
        "Worker run ended without a stop",
        Map.of("error.type", error.getClass().getName()));
  }

  private static RuntimeException unchecked(Throwable error) {
    if (error instanceof RuntimeException runtime) {
      return runtime;
    }
    if (error instanceof Error fatal) {
      throw fatal;
    }
    return new WorkhorseException(error.toString(), error);
  }

  private void joinUntil(Thread thread, long deadline, String step) {
    boolean interrupted = false;
    try {
      while (thread.isAlive()) {
        long remaining = deadline - System.nanoTime();
        if (remaining <= 0) {
          log(
              System.Logger.Level.WARNING,
              "workhorse.worker.stop_step_abandoned",
              "A stop step did not finish before the shutdown deadline",
              Map.of(Names.WORKER_STOP_STEP, step));
          return;
        }
        try {
          thread.join(Duration.ofNanos(remaining));
        } catch (InterruptedException error) {
          interrupted = true;
        }
      }
    } finally {
      if (interrupted) {
        Thread.currentThread().interrupt();
      }
    }
  }

  private static void joinQuietly(Thread thread) {
    boolean interrupted = false;
    while (true) {
      try {
        thread.join();
        break;
      } catch (InterruptedException error) {
        interrupted = true;
      }
    }
    if (interrupted) {
      Thread.currentThread().interrupt();
    }
  }

  private static String localHostname() {
    try {
      return InetAddress.getLocalHost().getHostName();
    } catch (UnknownHostException error) {
      return "localhost";
    }
  }

  /**
   * The run loop's wakeup. {@link #signal} wakes a wait; {@link #bump} also counts a state change,
   * so an empty-claim wait ends when one arrives during its claim.
   */
  private static final class Wake {
    private final ReentrantLock lock = new ReentrantLock();
    private final Condition condition = lock.newCondition();
    private final AtomicLong version = new AtomicLong();
    private boolean signalled;

    void signal() {
      lock.lock();
      try {
        signalled = true;
        condition.signalAll();
      } finally {
        lock.unlock();
      }
    }

    void bump() {
      version.incrementAndGet();
      signal();
    }

    long version() {
      return version.get();
    }

    void reset() {
      lock.lock();
      try {
        signalled = false;
      } finally {
        lock.unlock();
      }
    }

    void await(long nanos) {
      lock.lock();
      try {
        long remaining = nanos;
        while (!signalled && remaining > 0) {
          remaining = condition.awaitNanos(remaining);
        }
      } catch (InterruptedException interrupted) {
        Thread.currentThread().interrupt();
      } finally {
        lock.unlock();
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Builder

  /**
   * Configures a {@link Worker}. Each option has the default of {@code docs/parity.md}, "Worker
   * runtime defaults". An invalid option throws {@link IllegalArgumentException}.
   */
  public static final class Builder {
    private final DataSource dataSource;
    private List<String> queues = List.of("default");
    private @Nullable String workerName;
    private int concurrency = 1;
    private @Nullable ExecutorService executor;
    private long leaseMs = 30_000;
    private @Nullable Long heartbeatMs;
    private @Nullable Long pollMs;
    private boolean pollingOnly;
    private long maintenanceMs = 1_000;
    private long routineMs = 60_000;
    private long registryMs = 5_000;
    private boolean disableRegistry;
    private List<String> scheduleNamespaces = List.of();
    private int scheduleCatchupLimit = 100;
    private long shutdownGraceMs = 25_000;
    private @Nullable Integer poolMaxSize;
    private @Nullable RetryDelay retryDelay;
    private @Nullable Consumer<Throwable> onRegistrationError;
    private @Nullable Consumer<Throwable> onNotificationError;
    private System.@Nullable Logger logger;
    // The environment that the worker reads WORKHORSE_LOG_LEVEL and OTEL_SERVICE_NAME from. Tests
    // give their own values, so they do not change the process environment.
    private UnaryOperator<@Nullable String> environment = System::getenv;
    private JsonCodec codec = JsonCodec.standard();
    private WorkhorseTelemetry telemetry = WorkhorseTelemetry.global();
    private @Nullable Integer cohorts;
    private final Map<String, Registration> handlers = new LinkedHashMap<>();
    private int versionedTypeCount;

    private Builder(DataSource dataSource) {
      this.dataSource = Objects.requireNonNull(dataSource, "dataSource");
    }

    /** The queues to claim from. Duplicates are dropped. The default is {@code default}. */
    public Builder queues(String... queues) {
      List<String> names = uniqueNames(queues, "queues");
      if (names.isEmpty()) {
        throw new IllegalArgumentException("queues must contain at least one non-empty queue name");
      }
      // Registration refuses a queue name of more than 256 UTF-8 bytes (ADR 0133), so the worker
      // refuses it here, before it starts.
      for (String name : names) {
        NameSizeLimitException.checkQueueName(name);
      }
      this.queues = names;
      return this;
    }

    public Builder workerName(@Nullable String workerName) {
      this.workerName = workerName;
      return this;
    }

    /** The most tasks the worker runs at once, from 1 to 100. The default is 1. */
    public Builder concurrency(int concurrency) {
      if (concurrency < 1 || concurrency > 100) {
        throw new IllegalArgumentException("concurrency must be between 1 and 100");
      }
      this.concurrency = concurrency;
      return this;
    }

    /**
     * Runs handlers on {@code executor} instead of one virtual thread for each task. The worker
     * never shuts it down, and the concurrency still bounds the handlers.
     */
    public Builder executor(ExecutorService executor) {
      this.executor = Objects.requireNonNull(executor, "executor");
      return this;
    }

    /** The lease each claim and renewal grants, from 100 ms to 1 day. The default is 30 s. */
    public Builder lease(Duration lease) {
      this.leaseMs = Values.milliseconds(lease, "lease", 100, 86_400_000);
      return this;
    }

    /**
     * The interval between lease renewals. It must be less than the lease. The default is a third
     * of it. The smallest supported value is 100 ms. The worker accepts a shorter value, but on a
     * loaded host it can renew no lease.
     */
    public Builder heartbeat(Duration heartbeat) {
      this.heartbeatMs = Values.milliseconds(heartbeat, "heartbeat", 1, Integer.MAX_VALUE);
      return this;
    }

    /**
     * The claim poll interval. Without it, a listening worker polls every 5 s, and a polling worker
     * starts at 250 ms and doubles toward 5 s while claims come back empty.
     */
    public Builder pollInterval(Duration pollInterval) {
      this.pollMs = Values.milliseconds(pollInterval, "pollInterval", 1, Integer.MAX_VALUE);
      return this;
    }

    /** Polls only, with no {@code LISTEN} connection. The default is {@code false}. */
    public Builder pollingOnly(boolean pollingOnly) {
      this.pollingOnly = pollingOnly;
      return this;
    }

    /** The maintenance tick interval, at least 100 ms. The default is 1 s. */
    public Builder maintenanceInterval(Duration interval) {
      this.maintenanceMs =
          Values.milliseconds(interval, "maintenanceInterval", 100, Integer.MAX_VALUE);
      return this;
    }

    /** The retention routine offer interval, at least 100 ms. The default is 60 s. */
    public Builder maintenanceRoutineInterval(Duration interval) {
      this.routineMs =
          Values.milliseconds(interval, "maintenanceRoutineInterval", 100, Integer.MAX_VALUE);
      return this;
    }

    /** The fleet registry interval, at least 100 ms. The default is 5 s. */
    public Builder registryInterval(Duration interval) {
      this.registryMs = Values.milliseconds(interval, "registryInterval", 100, Integer.MAX_VALUE);
      return this;
    }

    /** Leaves the worker out of the fleet registry, so no operator can pause it remotely. */
    public Builder disableRegistry(boolean disable) {
      this.disableRegistry = disable;
      return this;
    }

    /** The schedule namespaces this worker fires. The default is none. */
    public Builder scheduleNamespaces(String... namespaces) {
      this.scheduleNamespaces = uniqueNames(namespaces, "scheduleNamespaces");
      return this;
    }

    /** The most missed occurrences one schedule fires, from 1 to 10,000. The default is 100. */
    public Builder scheduleCatchupLimit(int limit) {
      if (limit < 1 || limit > 10_000) {
        throw new IllegalArgumentException("scheduleCatchupLimit must be between 1 and 10000");
      }
      this.scheduleCatchupLimit = limit;
      return this;
    }

    /** How long a stopping worker waits for its handlers, up to 1 day. The default is 25 s. */
    public Builder shutdownGrace(Duration grace) {
      this.shutdownGraceMs = Values.milliseconds(grace, "shutdownGrace", 0, 86_400_000);
      return this;
    }

    /**
     * Declares the maximum size of the pool behind the {@code DataSource}, because a {@code
     * DataSource} does not report it. The worker trusts the value and never probes the pool. {@link
     * #build()} refuses a declared size below 3. The declared size also caps the default {@link
     * #cohorts}. The default is unset, which means an unknown size. With an unknown size, the
     * readiness check at startup is the only check of the pool.
     */
    public Builder poolMaxSize(int size) {
      if (size < 1) {
        throw new IllegalArgumentException("poolMaxSize must be at least 1");
      }
      this.poolMaxSize = size;
      return this;
    }

    /**
     * The slot cohorts of fast-tier dispatch (ADR 0076), from 1 to the concurrency. Each cohort can
     * have one fused completion statement in flight for each queue. The default is 1 below
     * concurrency 8, and otherwise one cohort for each 8 slots, from 2 to 8. With a declared {@link
     * #poolMaxSize}, the default is capped at the connections that stay after the listener and the
     * heartbeat connection, and never below 1. An explicit count is never capped.
     */
    public Builder cohorts(int cohorts) {
      if (cohorts < 1 || cohorts > 100) {
        throw new IllegalArgumentException("cohorts must be between 1 and concurrency");
      }
      this.cohorts = cohorts;
      return this;
    }

    /** Chooses each retry delay in place of the persisted retry policy. The default is unset. */
    public Builder retryDelay(RetryDelay retryDelay) {
      this.retryDelay = Objects.requireNonNull(retryDelay, "retryDelay");
      return this;
    }

    /**
     * Receives each fleet registration failure. The worker keeps running. If the listener throws,
     * the worker logs the failure and continues. It logs at most one such failure in each minute.
     */
    public Builder onRegistrationError(Consumer<Throwable> listener) {
      this.onRegistrationError = Objects.requireNonNull(listener, "listener");
      return this;
    }

    /**
     * Receives each listener connection failure. The worker keeps polling. A throw from the
     * listener has the same isolation as a throw from {@link #onRegistrationError}.
     */
    public Builder onNotificationError(Consumer<Throwable> listener) {
      this.onNotificationError = Objects.requireNonNull(listener, "listener");
      return this;
    }

    /**
     * The logger that gets each worker record, in place of OpenTelemetry and standard output.
     * Without a logger, a record goes to OpenTelemetry when the worker telemetry has a logs bridge,
     * else to standard output as one JSON line (ADR 0131). {@code WORKHORSE_LOG_LEVEL} sets the
     * threshold of standard output only. To send the records to {@code java.util.logging} or SLF4J,
     * give a logger from {@link System#getLogger}.
     *
     * <p>The worker calls {@link System.Logger#log(System.Logger.Level, java.util.ResourceBundle,
     * String, Object...)} with no resource bundle. The text is the body and the attributes, for
     * example {@code Worker paused locally {event.name=workhorse.worker.paused,
     * workhorse.worker.id=w1}}. The one parameter is an unmodifiable {@code Map<String, Object>} of
     * the same attributes, with {@code event.name} first. The worker adds no placeholder such as
     * {@code {0}} to the text, so a logger that formats the text with its parameters writes it
     * unchanged.
     */
    public Builder logger(System.Logger logger) {
      this.logger = Objects.requireNonNull(logger, "logger");
      return this;
    }

    /** The environment that {@link #build} reads, for tests. */
    Builder environment(UnaryOperator<@Nullable String> environment) {
      this.environment = Objects.requireNonNull(environment, "environment");
      return this;
    }

    /** The codec for payloads and results. The default is {@link JsonCodec#standard()}. */
    public Builder codec(JsonCodec codec) {
      this.codec = Objects.requireNonNull(codec, "codec");
      return this;
    }

    /**
     * The OpenTelemetry instance that the worker and its queue report to. The default reads {@code
     * GlobalOpenTelemetry} when the API is on the class path.
     */
    public Builder telemetry(WorkhorseTelemetry telemetry) {
      this.telemetry = Objects.requireNonNull(telemetry, "telemetry");
      return this;
    }

    /**
     * Registers the handler of {@code taskType}. A replacement must keep the same version. A
     * claimed task with no handler goes back to its queue for another worker.
     */
    public <P extends @Nullable Object> Builder handle(
        String taskType, Class<P> payloadType, Handler<P> handler) {
      return registerHandler(taskType, null, payloadType, handler);
    }

    /** Handles tasks with no required version or with exactly this version. */
    public <P extends @Nullable Object> Builder handleVersioned(
        String taskType, String version, Class<P> payloadType, Handler<P> handler) {
      return registerHandler(
          taskType, EnqueueOptions.requireHandlerVersion(version), payloadType, handler);
    }

    private Builder registerHandler(
        String taskType, @Nullable String version, Type payloadType, Handler<?> handler) {
      return register(
          taskType,
          new Registration(
              Objects.requireNonNull(payloadType, "payloadType"),
              Objects.requireNonNull(handler, "handler"),
              null,
              null,
              version));
    }

    /** Registers a handler under its own task type and payload type. */
    public <P extends @Nullable Object> Builder handle(TaskHandler<P> handler) {
      return registerHandler(handler.taskType(), null, handler.payloadType(), handler);
    }

    /** Registers a handler under its own task type for this version and unpinned tasks. */
    public <P extends @Nullable Object> Builder handleVersioned(
        String version, TaskHandler<P> handler) {
      return registerHandler(
          handler.taskType(),
          EnqueueOptions.requireHandlerVersion(version),
          handler.payloadType(),
          handler);
    }

    private Builder register(String taskType, Registration registration) {
      if (taskType.isEmpty()) {
        throw new IllegalArgumentException("taskType must be a non-empty String");
      }
      Registration existing = handlers.get(taskType);
      if (existing != null && !Objects.equals(existing.version, registration.version)) {
        throw new IllegalArgumentException(
            "A replacement handler must keep the same handlerVersion");
      }
      if (existing == null && registration.version != null) {
        if (versionedTypeCount >= 100) {
          throw new IllegalArgumentException("A worker accepts at most 100 versioned task types");
        }
        versionedTypeCount++;
      }
      handlers.put(taskType, registration);
      return this;
    }

    /**
     * Registers a batch handler for {@code taskType}. Each claimed task waits up to {@code
     * options.linger()} for others of its queue, and at most {@code options.maxSize()} run in one
     * call. Once the worker stops, a batch waits only for tasks it already claimed. Every task
     * still holds its own lease and settles on its own. A second registration replaces the first,
     * whether it is a batch handler or a handler, and must keep the same version.
     */
    public <P extends @Nullable Object> Builder handleBatch(
        String taskType, Class<P> payloadType, BatchOptions options, BatchHandler<P> handler) {
      return handleBatch(taskType, (Type) payloadType, options, handler);
    }

    /**
     * Registers a batch handler for {@code taskType}, as {@link #handleBatch(String, Class,
     * BatchOptions, BatchHandler)} does. The worker's codec decodes each payload as {@code
     * payloadType}, with its type arguments, so a payload type such as {@code List<Order>} decodes
     * each element as {@code Order}. A {@code Class} argument selects the other overload, with the
     * same result. A {@code null} payload type is refused.
     */
    public <P extends @Nullable Object> Builder handleBatch(
        String taskType, Type payloadType, BatchOptions options, BatchHandler<P> handler) {
      return registerBatch(taskType, null, payloadType, options, handler);
    }

    /** Handles a batch of tasks with no required version or with exactly this version. */
    public <P extends @Nullable Object> Builder handleBatchVersioned(
        String taskType,
        String version,
        Class<P> payloadType,
        BatchOptions options,
        BatchHandler<P> handler) {
      return handleBatchVersioned(taskType, version, (Type) payloadType, options, handler);
    }

    /** Handles a versioned batch and decodes each payload with its type arguments. */
    public <P extends @Nullable Object> Builder handleBatchVersioned(
        String taskType,
        String version,
        Type payloadType,
        BatchOptions options,
        BatchHandler<P> handler) {
      return registerBatch(
          taskType, EnqueueOptions.requireHandlerVersion(version), payloadType, options, handler);
    }

    private Builder registerBatch(
        String taskType,
        @Nullable String version,
        Type payloadType,
        BatchOptions options,
        BatchHandler<?> handler) {
      return register(
          taskType,
          new Registration(
              Objects.requireNonNull(payloadType, "payloadType"),
              null,
              Objects.requireNonNull(options, "options"),
              Objects.requireNonNull(handler, "handler"),
              version));
    }

    /**
     * Builds the worker.
     *
     * @throws IllegalStateException if the PgJDBC driver on the class path is older than 42.7.15,
     *     or {@code WORKHORSE_LOG_LEVEL} is not {@code debug}, {@code info}, {@code warn}, or
     *     {@code off}
     * @throws IllegalArgumentException if the heartbeat is not less than the lease, the cohorts
     *     exceed the concurrency, or a batch handler's maximum size exceeds the concurrency
     */
    public Worker build() {
      return new Worker(this);
    }

    private static List<String> uniqueNames(String[] values, String label) {
      Set<String> names = new LinkedHashSet<>();
      for (String value : Arrays.asList(values)) {
        if (value == null || value.isEmpty()) {
          throw new IllegalArgumentException(label + " must contain only non-empty Strings");
        }
        names.add(value);
      }
      return List.copyOf(names);
    }
  }
}
