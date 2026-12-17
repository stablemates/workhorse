package run.workhorse;

import java.lang.reflect.Type;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.TreeMap;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.locks.ReentrantLock;
import java.util.function.Function;
import org.jspecify.annotations.Nullable;
import run.workhorse.internal.Contracts.PayloadContract;
import run.workhorse.internal.Json;
import run.workhorse.internal.JsonbSize;
import run.workhorse.internal.Row;
import run.workhorse.internal.SqlCatalogue;
import run.workhorse.internal.Suspension;
import run.workhorse.internal.Values;
import run.workhorse.internal.coroutines.CheckpointOperation;
import run.workhorse.internal.telemetry.Names;

/**
 * The worker's {@link HandlerContext} for one attempt. The counterpart of Ruby's {@code
 * HandlerContext} in {@code ruby/lib/stablemates/workhorse/context.rb}.
 */
final class TaskContext implements HandlerContext, CheckpointOperation.Registry {
  private static final long MAX_WAIT_MS = 31_536_000_000L;
  private static final long MAX_EXTERNAL_TIMEOUT_MS = 604_800_000L;
  private static final int MAX_EXTERNAL_VALUE_BYTES = 65_536;
  private static final int MAX_CHILDREN = 100;
  private static final int MAX_NAME_LENGTH = 200;
  private static final String WHITESPACE = "\0\t\n\u000B\f\r ";
  private static final Map<String, ChildStatus> CHILD_OUTCOMES =
      Map.of(
          "succeeded", ChildStatus.SUCCEEDED,
          "failed", ChildStatus.FAILED,
          "canceled", ChildStatus.CANCELED);

  private final Worker worker;
  private final ClaimedTask task;
  private final TaskCancellation cancellation;
  private final Worker.Arbiter arbiter;
  private final Worker.TierCheck fastTierRead;
  private final TaskGroupContext taskGroup;
  private final CheckpointGate gate;
  private final Map<String, Running> calls = new HashMap<>();
  private final Map<String, CheckpointGroup> checkpoints = new HashMap<>();
  private final Map<String, String> compensationInputs = new HashMap<>();

  // The lock guards the fields below. A load holds it while it reads, as Ruby's Monitor does.
  private final ReentrantLock lock = new ReentrantLock();
  private final Map<String, Loaded> loaded = new HashMap<>();
  private final Map<String, Saved> saved = new HashMap<>();
  private @Nullable Boolean fastTier;

  /** A saved checkpoint, and its value as the JSON text PostgreSQL returned. */
  private record Saved(TaskCheckpoint checkpoint, String text) {}

  /** One lazily read value, or the error of its first read. */
  private record Loaded(@Nullable Object value, @Nullable RuntimeException error) {}

  /** A durable call in flight: its request, and the result that every caller shares. */
  private record Running(@Nullable Object request, CompletableFuture<@Nullable Object> result) {}

  private record NamedJoin(String joinName, String mode, @Nullable String child, String encoded) {}

  private record RetryPolicy(int maxStarts, long delayMs) {}

  private record CheckpointRequest(
      @Nullable String fingerprint, boolean permitted, @Nullable RetryPolicy retry) {}

  private static final class CheckpointGroup {
    final LinkedHashSet<Entry> waiting = new LinkedHashSet<>();
    final CompletableFuture<@Nullable Object> result = new CompletableFuture<>();
    @Nullable CheckpointRequest selected;
  }

  private final class Entry implements CheckpointOperation.Reservation {
    final String name;
    final CheckpointGroup group;

    Entry(String name, CheckpointGroup group) {
      this.name = name;
      this.group = group;
    }

    private boolean ready() {
      synchronized (checkpoints) {
        return group.selected != null || group.waiting.getFirst() == this;
      }
    }

    @Nullable CheckpointRequest register(Callable<?> operation, CheckpointRequest request)
        throws InterruptedException {
      if (!ready()) {
        gate.await(operation, this::ready, request.permitted);
      }
      if (operation instanceof CheckpointOperation<?> caller) {
        caller.checkActive();
      }
      boolean notify;
      synchronized (checkpoints) {
        if (group.selected != null) {
          return group.selected;
        }
        group.selected = request;
        notify = group.waiting.size() > 1;
        group.waiting.clear();
      }
      if (notify) {
        gate.signal();
      }
      return null;
    }

    @Nullable Object run(Body body) throws Exception {
      try {
        return body.run();
      } finally {
        synchronized (checkpoints) {
          checkpoints.remove(name, group);
        }
      }
    }

    @Override
    public void close() {
      synchronized (checkpoints) {
        if (!group.waiting.remove(this)) {
          return;
        }
        if (group.waiting.isEmpty()) {
          checkpoints.remove(name, group);
          return;
        }
      }
      gate.signal();
    }
  }

  @Override
  public CheckpointOperation.Reservation reserveCheckpoint(String name) {
    return reserveEntry(name);
  }

  private Entry reserveEntry(String name) {
    synchronized (checkpoints) {
      var group = checkpoints.computeIfAbsent(name, ignored -> new CheckpointGroup());
      var entry = new Entry(name, group);
      if (group.selected == null) {
        group.waiting.add(entry);
      }
      return entry;
    }
  }

  /** The body of a durable call. A checkpoint operation can throw a checked exception. */
  private interface Body {
    @Nullable Object run() throws Exception;
  }

  TaskContext(
      Worker worker,
      ClaimedTask task,
      TaskCancellation cancellation,
      Worker.Arbiter arbiter,
      Worker.TierCheck fastTierRead) {
    this.worker = worker;
    this.task = task;
    this.cancellation = cancellation;
    this.arbiter = arbiter;
    this.fastTierRead = fastTierRead;
    this.gate = new CheckpointGate(task.id(), this::checkpointLive);
    cancellation.onCancel(gate::signal);
    this.taskGroup =
        new ActivationTaskGroup(
            () ->
                Optional.ofNullable(
                    (TaskGroupLink)
                        load(
                            "taskGroup",
                            () -> worker.queue().findTaskGroup(task.id()).orElse(null))),
            requests -> {
              live("taskGroupAdd");
              return worker.queue().addToTaskGroupAsMember(task, worker.workerId(), requests);
            });
  }

  @Override
  public ClaimedTask task() {
    return task;
  }

  @Override
  public CancellationToken cancellation() {
    return cancellation;
  }

  @Override
  public boolean isCancelled() {
    return cancellation.isCancelled();
  }

  @Override
  public TaskGroupContext taskGroup() {
    return taskGroup;
  }

  // ---------------------------------------------------------------------------------------------
  // Checkpoints

  @Override
  public Optional<TaskCheckpoint> getCheckpoint(String name) {
    Saved saved = savedCheckpoint(name);
    return saved == null ? Optional.empty() : Optional.of(saved.checkpoint);
  }

  @Override
  public <T extends @Nullable Object> T checkpoint(String name, Type type, Callable<T> operation) {
    return checkpointCall(name, type, null, null, operation);
  }

  @Override
  public <T extends @Nullable Object> T checkpoint(
      String name, Type type, CheckpointOptions options, Callable<T> operation) {
    Objects.requireNonNull(options, "options");
    return checkpointCall(name, type, options, null, operation);
  }

  @Override
  public <T extends @Nullable Object> T checkpoint(
      String name,
      Type type,
      @Nullable CheckpointOptions options,
      CheckpointPermit permit,
      Callable<T> operation) {
    return checkpointCall(name, type, options, Objects.requireNonNull(permit, "permit"), operation);
  }

  private <T extends @Nullable Object> T checkpointCall(
      String name,
      Type type,
      @Nullable CheckpointOptions options,
      @Nullable CheckpointPermit permit,
      Callable<T> operation) {
    durableName(name, "checkpoint");
    Objects.requireNonNull(type, "type");
    Objects.requireNonNull(operation, "operation");
    String fingerprint =
        options == null ? null : Checkpoints.inputFingerprint(options.input(), worker.codec());
    synchronized (checkpoints) {
      String registered = compensationInputs.get(name);
      if (registered != null && !registered.equals(fingerprint)) {
        throw new OperationRefusedException("checkpoint", name, "input_conflict");
      }
    }
    if (permit != null) {
      Values.checkText(name, "checkpoint name");
      if (worker.batchHandler(task.type())) {
        throw new UnsupportedOperationException("A batch handler cannot use checkpoint permits");
      }
      checkCaller(operation);
    }
    String text =
        (String)
            checkpointOnce(
                name,
                new CheckpointRequest(fingerprint, permit != null, null),
                operation,
                () -> {
                  durable("checkpoints", permit != null);
                  Saved existing =
                      permit == null
                          ? savedCheckpoint(name)
                          : admit(name, fingerprint, permit, operation);
                  if (existing != null) {
                    checkInput(name, existing.checkpoint.inputFingerprint(), fingerprint);
                    return existing.text;
                  }
                  try {
                    if (permit == null) {
                      live("checkpoint");
                      gate.checkFence();
                    } else {
                      gate.check(operation);
                    }
                    return save(name, fingerprint, operation.call(), permit != null);
                  } finally {
                    if (permit != null) {
                      gate.savedOrFailed();
                    }
                  }
                });
    return decode(text, type);
  }

  private @Nullable Object checkpointOnce(
      String name, CheckpointRequest request, Callable<?> operation, Body body) {
    var reserved = operation instanceof CheckpointOperation<?> caller ? caller.reservation() : null;
    try (Entry entry = reserved instanceof Entry existing ? existing : reserveEntry(name)) {
      var result = entry.group.result;
      CheckpointRequest selected;
      try {
        selected = entry.register(operation, request);
        if (selected != null) {
          checkInput(name, selected.fingerprint, request.fingerprint);
          if (!Objects.equals(selected.retry, request.retry)) {
            throw new ConflictException("retryCheckpoint", name);
          }
          if (request.permitted || selected.permitted || request.retry != null) {
            gate.await(operation, result::isDone);
          }
        }
      } catch (InterruptedException interrupted) {
        Thread.currentThread().interrupt();
        throw sneaky(interrupted);
      }
      if (selected != null) {
        return shared(result);
      }
      try {
        return publish(result, () -> entry.run(body));
      } finally {
        gate.signal();
      }
    }
  }

  private void checkpointLive() {
    if (arbiter.suspended()) {
      throw new Suspension();
    }
    live("checkpoint");
  }

  private void versioned(String feature) {
    durable(feature);
    if (!worker.versionedHandler(task.type()) || worker.batchHandler(task.type())) {
      throw new UnsupportedOperationException(feature + " requires a versioned non-batch handler");
    }
    live(feature);
  }

  private RuntimeException refusal(String operation, String name, String status) {
    return switch (status) {
      case "stale" -> new LeaseLostException(task.id(), operation);
      case "conflict" -> new ConflictException(operation, name);
      case "already_waiting" -> new AlreadyWaitingException(operation, name);
      case "limit_exceeded" -> new LimitExceededException(operation, name);
      case "unsupported",
          "full",
          "invalid",
          "unavailable",
          "out_of_order",
          "not_delivered",
          "input_conflict",
          "policy_conflict",
          "not_started",
          "in_flight",
          "exhausted" ->
          new OperationRefusedException(operation, name, status);
      default -> new UnexpectedStatusException(operation, status);
    };
  }

  @Override
  public CompensationRegistration registerCompensation(
      String name, @Nullable Object input, TaskCompensation cleanup) {
    durableName(name, "checkpoint");
    Values.checkText(name, "checkpoint name");
    String fingerprint = Checkpoints.inputFingerprint(input, worker.codec());
    Map<String, @Nullable Object> request = new LinkedHashMap<>();
    request.put("queue", cleanup.queue());
    request.put("type", cleanup.type());
    request.put("payload", tree(cleanup.payload(), "cleanup payload"));
    if (cleanup.handlerVersion() != null) {
      request.put("handlerVersion", cleanup.handlerVersion());
    }
    versioned("registerCompensation");
    Row row =
        worker.fencedRow(
            SqlCatalogue.REGISTER_TASK_COMPENSATION_V1,
            task,
            name,
            fingerprint,
            Json.write(request));
    String status = row.requiredText("status");
    if (!status.equals("registered") && !status.equals("existing")) {
      throw refusal("registerCompensation", name, status);
    }
    synchronized (checkpoints) {
      compensationInputs.put(name, fingerprint);
    }
    return new CompensationRegistration(
        Rows.constant(CompensationRegistration.Status.class, "registerCompensation", status),
        row.requiredInteger("position"));
  }

  @Override
  public <T extends @Nullable Object> T retryCheckpoint(
      String name,
      Type type,
      @Nullable Object input,
      int maxStarts,
      Duration delay,
      Callable<T> operation) {
    durableName(name, "checkpoint");
    Values.checkText(name, "checkpoint name");
    Objects.requireNonNull(type, "type");
    Objects.requireNonNull(operation, "operation");
    if (maxStarts < 1 || maxStarts > 100) {
      throw new IllegalArgumentException("maxStarts must be between 1 and 100");
    }
    RetryPolicy policy =
        new RetryPolicy(
            maxStarts, Values.milliseconds(delay, "checkpoint retry delay", 1, MAX_WAIT_MS));
    String fingerprint = Checkpoints.inputFingerprint(input, worker.codec());
    checkCaller(operation);
    String text =
        (String)
            checkpointOnce(
                name,
                new CheckpointRequest(fingerprint, false, policy),
                operation,
                () -> runRetry(name, fingerprint, policy, operation));
    return decode(text, type);
  }

  private Row retryDecision(String name, String fingerprint, RetryPolicy policy, String action) {
    return worker.fencedRow(
        SqlCatalogue.CHECKPOINT_RETRY_V1,
        task,
        name,
        fingerprint,
        Integer.toString(policy.maxStarts),
        Long.toString(policy.delayMs),
        action);
  }

  private String runRetry(
      String name, String fingerprint, RetryPolicy policy, Callable<?> operation) throws Exception {
    versioned("retryCheckpoint");
    gate.check(operation);
    Row start = retryDecision(name, fingerprint, policy, "start");
    String status = start.requiredText("status");
    if (status.equals("existing")) {
      return start.requiredText("checkpoint_value");
    }
    if (!status.equals("execute")) {
      throw refusal("retryCheckpoint", name, status);
    }
    gate.check(operation);
    Object value;
    try {
      value = operation.call();
    } catch (InterruptedException | CancellationException | WorkhorseException stopped) {
      throw stopped;
    } catch (Exception failed) {
      if (Worker.replayConflict(failed) != null) {
        throw failed;
      }
      gate.check(operation);
      String decision = retryDecision(name, fingerprint, policy, "fail").requiredText("status");
      switch (decision) {
        case "scheduled" -> throw suspend(Worker.Outcome.SUSPENDED_FOR_WAIT);
        case "exhausted" -> throw failed;
        default -> throw refusal("retryCheckpoint", name, decision);
      }
    }
    live("retryCheckpoint");
    return save(name, fingerprint, value, false);
  }

  @Override
  public void publishTaskState(@Nullable Object initial) {
    String encoded = storable(initial, "initial task state");
    versioned("publishTaskState");
    String status =
        worker.fencedRow(SqlCatalogue.PUBLISH_TASK_STATE_V1, task, encoded).requiredText("status");
    if (!status.equals("published")) {
      throw refusal("publishTaskState", task.id().toString(), status);
    }
  }

  @Override
  public TaskUpdateDelivery receiveUpdate(String receiveId) {
    externalName(receiveId, "receive ID");
    Values.checkText(receiveId, "receive ID");
    versioned("receiveUpdate");
    return (TaskUpdateDelivery)
        Objects.requireNonNull(
            once(
                "receiveUpdate",
                receiveId,
                null,
                receiveId,
                () -> {
                  live("receiveUpdate");
                  Row row = worker.fencedRow(SqlCatalogue.RECEIVE_TASK_UPDATE_V1, task, receiveId);
                  String status = row.requiredText("status");
                  return switch (status) {
                    case "waiting" -> throw suspend(Worker.Outcome.SUSPENDED_FOR_WAIT);
                    case "delivered", "applied", "rejected" ->
                        new TaskUpdateDelivery(
                            Rows.constant(TaskUpdateDelivery.Status.class, "receiveUpdate", status),
                            row.requiredUuid("request_id"),
                            row.requiredText("requested_by"),
                            decode(row.requiredText("input"), Object.class));
                    default -> throw refusal("receiveUpdate", receiveId, status);
                  };
                }));
  }

  @Override
  public TaskUpdateDecision acknowledgeUpdate(
      String receiveId,
      UUID requestId,
      int revision,
      TaskUpdateDecision decision,
      @Nullable Object state,
      @Nullable Object result) {
    externalName(receiveId, "receive ID");
    Values.checkText(receiveId, "receive ID");
    if (decision == TaskUpdateDecision.REJECTED && state != null) {
      throw new IllegalArgumentException("A rejected update cannot replace the task state");
    }
    String encodedState =
        decision == TaskUpdateDecision.APPLIED ? storable(state, "task state") : null;
    String encodedResult = storable(result, "update result");
    String expected = decision.name().toLowerCase(Locale.ROOT);
    versioned("acknowledgeUpdate");
    String status =
        worker
            .fencedRow(
                SqlCatalogue.ACKNOWLEDGE_TASK_UPDATE_V1,
                task,
                receiveId,
                requestId.toString(),
                Integer.toString(revision),
                expected,
                encodedState,
                encodedResult)
            .requiredText("status");
    if (!status.equals(expected)) {
      throw refusal("acknowledgeUpdate", receiveId, status);
    }
    return decision;
  }

  private void checkCaller(Callable<?> operation) {
    try {
      gate.check(operation);
    } catch (InterruptedException interrupted) {
      throw sneaky(interrupted);
    }
  }

  void finish() {
    gate.finish();
  }

  void checkDecision() {
    gate.checkDecision();
  }

  private @Nullable Saved admit(
      String name, @Nullable String fingerprint, CheckpointPermit permit, Callable<?> operation)
      throws InterruptedException {
    boolean maySuspend = gate.enter(operation);
    boolean granted = false;
    try {
      for (; ; ) {
        gate.check(operation);
        String status;
        Saved existing;
        try {
          Row row =
              worker.fencedRow(
                  SqlCatalogue.CHECKPOINT_PERMIT_V1,
                  task,
                  name,
                  fingerprint,
                  permit.budget(),
                  Integer.toString(permit.cost()),
                  Boolean.toString(maySuspend));
          status = row.requiredText("status");
          existing = permitResult(row, name, status, maySuspend, fingerprint);
        } catch (RuntimeException error) {
          gate.stop(error);
          throw error;
        }
        if (status.equals("denied")) {
          gate.drain(operation);
          maySuspend = true;
          continue;
        }
        if (status.equals("scheduled")) {
          arbiter.release(Worker.Outcome.SUSPENDED_FOR_WAIT);
        }
        if (status.equals("stale")) {
          LeaseLostException lost = gate.markStale();
          logPermit(name, permit, status);
          throw lost;
        }
        logPermit(name, permit, status);
        return switch (status) {
          case "scheduled" -> throw suspend(Worker.Outcome.SUSPENDED_FOR_WAIT);
          case "existing", "input_conflict" -> {
            remember(name, Objects.requireNonNull(existing));
            yield existing;
          }
          case "own_budget" ->
              throw new CheckpointPermitConflictException(name, permit.budget(), permit.cost());
          case "missing_budget", "no_rate", "over_burst" ->
              throw new CheckpointPermitConfigurationException(
                  name, permit.budget(), permit.cost(), status);
          case "granted" -> {
            granted = true;
            yield null;
          }
          default -> throw new UnexpectedStatusException("checkpointPermit", status);
        };
      }
    } finally {
      gate.leave(granted);
    }
  }

  private @Nullable Saved permitResult(
      Row row, String name, String status, boolean maySuspend, @Nullable String fingerprint) {
    if (status.equals("existing") || status.equals("input_conflict")) {
      Saved existing = checkpointRecord(row, name);
      String stored = existing.checkpoint.inputFingerprint();
      boolean conflict = stored != null && fingerprint != null && !stored.equals(fingerprint);
      if (conflict != status.equals("input_conflict")
          || (stored != null && !stored.matches("[0-9a-f]{64}"))) {
        throw new WorkhorseException("PostgreSQL returned an invalid checkpoint fingerprint");
      }
      return existing;
    }
    if (!Set.of(
                "granted",
                "scheduled",
                "denied",
                "stale",
                "own_budget",
                "missing_budget",
                "no_rate",
                "over_burst")
            .contains(status)
        || (maySuspend && status.equals("denied"))
        || (!maySuspend && status.equals("scheduled"))) {
      throw new UnexpectedStatusException("checkpointPermit", status);
    }
    for (String column :
        List.of(
            "checkpoint_value",
            "attempt",
            "fence_token",
            "worker_id",
            "created_at",
            "input_fingerprint")) {
      if (row.text(column) != null) {
        throw new WorkhorseException("PostgreSQL returned unexpected checkpoint data");
      }
    }
    return null;
  }

  private void logPermit(String name, CheckpointPermit permit, String status) {
    try {
      log(
          System.Logger.Level.DEBUG,
          "workhorse.task.checkpoint_permit",
          "Checkpoint permit decided",
          Map.of(
              Names.CHECKPOINT_NAME,
              name,
              Names.BUDGET_NAME,
              permit.budget(),
              Names.OPERATION_STATUS,
              status,
              Names.CHECKPOINT_PERMIT_COST,
              permit.cost()));
    } catch (Throwable ignored) {
      return;
    }
  }

  private String save(
      String name, @Nullable String fingerprint, @Nullable Object value, boolean permitted) {
    String encoded = storable(value, "checkpoint value");
    Row row =
        worker.fencedRow(
            permitted, SqlCatalogue.SAVE_CHECKPOINT_V3, task, name, encoded, fingerprint);
    if (permitted && "stale".equals(row.text("status"))) {
      throw gate.markStale();
    }
    if ("input_conflict".equals(row.text("status"))) {
      checkInput(name, row.text("input_fingerprint"), fingerprint);
    }
    if ("value_too_large".equals(row.text("status"))) {
      Long actualBytes = row.longValue("value_bytes");
      Long maxBytes = row.longValue("max_bytes");
      throw new CheckpointValueSizeLimitException(
          name, actualBytes == null ? 0 : actualBytes, maxBytes == null ? 0 : maxBytes);
    }
    String status = expect("checkpoint", row, Set.of("saved", "existing"), name);
    log(
        System.Logger.Level.DEBUG,
        "workhorse.task.checkpoint_saved",
        "Task checkpoint persisted",
        Map.of("workhorse.checkpoint.name", name, "workhorse.checkpoint.status", status));
    Saved record = checkpointRecord(row, name);
    remember(name, record);
    return record.text;
  }

  private void remember(String name, Saved record) {
    lock.lock();
    try {
      saved.put(name, record);
    } finally {
      lock.unlock();
    }
  }

  /**
   * Inputs are compared only when both sides carry a fingerprint, so a handler that adds or removes
   * an input keeps the stored result.
   */
  private static void checkInput(String name, @Nullable String stored, @Nullable String requested) {
    if (stored == null || requested == null || stored.equals(requested)) {
      return;
    }
    throw new CheckpointInputConflictException(name, stored, requested);
  }

  /** The saved checkpoint {@code name}, or {@code null}. The read holds the context lock. */
  private @Nullable Saved savedCheckpoint(String name) {
    lock.lock();
    try {
      if (!saved.containsKey(name)) {
        load(
            "checkpoints",
            () -> {
              for (Row row : worker.rows(SqlCatalogue.LIST_CHECKPOINTS, task.id().toString())) {
                String key = row.requiredText("checkpoint_name");
                saved.putIfAbsent(key, checkpointRecord(row, key));
              }
              return null;
            });
      }
      return saved.get(name);
    } finally {
      lock.unlock();
    }
  }

  private Saved checkpointRecord(Row row, String name) {
    String text = row.requiredText("checkpoint_value");
    TaskCheckpoint checkpoint =
        new TaskCheckpoint(
            task.id(),
            name,
            Json.parse(text),
            row.requiredInteger("attempt"),
            row.requiredLong("fence_token"),
            row.requiredText("worker_id"),
            row.requiredInstant("created_at"),
            row.text("input_fingerprint"));
    return new Saved(checkpoint, text);
  }

  // ---------------------------------------------------------------------------------------------
  // Durable timers

  @Override
  public void sleep(String name, Duration duration) {
    durableName(name, "wait");
    durable("durable waits");
    Objects.requireNonNull(duration, "duration");
    scheduleWait(name, Values.milliseconds(duration, "wait duration", 1, MAX_WAIT_MS), null);
  }

  @Override
  public void sleepUntil(String name, Instant time) {
    durableName(name, "wait");
    durable("durable waits");
    Objects.requireNonNull(time, "time");
    if (time.isAfter(Instant.now().plusMillis(MAX_WAIT_MS))) {
      throw new IllegalArgumentException("wait time must be no more than 365 days in the future");
    }
    // The protocol text cuts the instant to milliseconds, so a target of .1239996 s sends .123,
    // also before 1970. schedule_wait_v2 compares at milliseconds.
    scheduleWait(name, null, Values.timestamp(time));
  }

  /**
   * Relative sleeps under one name share the first write, whatever their durations. An absolute
   * sleep shares only with the same wake time.
   */
  private void scheduleWait(String name, @Nullable Long durationMs, @Nullable String wakeAt) {
    once(
        "sleep",
        name,
        wakeAt == null ? "relative" : "absolute:" + wakeAt,
        name,
        () -> {
          live("sleep");
          Row row =
              worker.fencedRow(
                  SqlCatalogue.SCHEDULE_WAIT_V2,
                  task,
                  name,
                  durationMs == null ? null : Long.toString(durationMs),
                  wakeAt);
          String status = row.text("status");
          switch (status == null ? "" : status) {
            case "stale" -> throw new LeaseLostException(task.id(), "sleep");
            case "conflict" -> throw new ConflictException("sleep", name);
            case "limit_exceeded" -> throw new LimitExceededException("sleep", name);
            case "scheduled", "elapsed" -> {}
            default -> throw new UnexpectedStatusException("sleep", status);
          }
          processed(
              "scheduled".equals(status) ? Worker.Outcome.SUSPENDED_FOR_WAIT : null,
              () ->
                  log(
                      System.Logger.Level.INFO,
                      "workhorse.task.wait_processed",
                      "Durable task wait processed",
                      Map.of("workhorse.wait.name", name, "workhorse.wait.status", status)));
          return null;
        });
  }

  // ---------------------------------------------------------------------------------------------
  // External waits

  @Override
  // ADR 0103 fixes this signature: the type argument comes from the call site.
  @SuppressWarnings("TypeParameterUnusedInFormals")
  public <T extends @Nullable Object> T waitForSignal(
      String name, Type type, @Nullable Duration timeout) {
    return decode(signalPayload(name, null, type, timeout), type);
  }

  @Override
  @SuppressWarnings("TypeParameterUnusedInFormals")
  public <T extends @Nullable Object> T receiveSignal(
      String name, String receiveId, Type type, @Nullable Duration timeout) {
    externalName(receiveId, "receive ID");
    return decode(signalPayload(name, receiveId, type, timeout), type);
  }

  private @Nullable String signalPayload(
      String name, @Nullable String receiveId, Type type, @Nullable Duration timeout) {
    externalName(name, "signal");
    durable("signal waits");
    Objects.requireNonNull(type, "type");
    Long timeoutMs = externalTimeout(timeout, "signal");
    String operation = receiveId == null ? "waitForSignal" : "receiveSignal";
    String identity = receiveId == null ? name : receiveId;
    String timeoutText = timeoutMs == null ? null : Long.toString(timeoutMs);
    return (String)
        once(
            operation,
            identity,
            name,
            identity,
            () -> {
              live(operation);
              Row row =
                  receiveId == null
                      ? worker.fencedRow(SqlCatalogue.WAIT_FOR_SIGNAL_V1, task, name, timeoutText)
                      : worker.fencedRow(
                          SqlCatalogue.RECEIVE_SIGNAL_V1, task, name, receiveId, timeoutText);
              String status = row.text("status");
              return switch (status == null ? "" : status) {
                case "stale" -> throw new LeaseLostException(task.id(), operation);
                case "already_waiting" -> throw new AlreadyWaitingException(operation, name);
                case "limit_exceeded" -> throw new LimitExceededException(operation, name);
                case "conflict" -> throw new ConflictException(operation, identity);
                case "waiting" -> throw suspend(Worker.Outcome.SUSPENDED_FOR_WAIT);
                case "delivered" -> jsonText(row, "payload");
                default -> throw new UnexpectedStatusException(operation, status);
              };
            });
  }

  /**
   * Refuses a human wait context before its statement when PostgreSQL would refuse it. PostgreSQL
   * bounds the context with {@code octet_length(context::jsonb::text)}, which can be longer than
   * the compact JSON, so the worker measures the same text.
   */
  static String checkHumanContext(String encoded) {
    if (JsonbSize.of(encoded) > MAX_EXTERNAL_VALUE_BYTES) {
      throw new IllegalArgumentException(
          "human wait context must be at most " + MAX_EXTERNAL_VALUE_BYTES + " bytes of JSON");
    }
    return encoded;
  }

  @Override
  // ADR 0103 fixes this signature: the type argument comes from the call site.
  @SuppressWarnings("TypeParameterUnusedInFormals")
  public <T extends @Nullable Object> T waitForHuman(
      String name, @Nullable Object context, Type type, @Nullable Duration timeout) {
    externalName(name, "human wait");
    Objects.requireNonNull(type, "type");
    Long timeoutMs = externalTimeout(timeout, "human wait");
    // The size check runs before the tier lookup, which can read PostgreSQL.
    String encoded = checkHumanContext(sortedJson(tree(context, "human wait context")));
    durable("human waits");
    String text =
        (String)
            once(
                "waitForHuman",
                name,
                encoded,
                name,
                () -> {
                  live("waitForHuman");
                  Row row =
                      worker.fencedRow(
                          SqlCatalogue.WAIT_FOR_HUMAN_V1,
                          task,
                          name,
                          encoded,
                          timeoutMs == null ? null : Long.toString(timeoutMs));
                  String status = row.text("status");
                  return switch (status == null ? "" : status) {
                    case "stale" -> throw new LeaseLostException(task.id(), "waitForHuman");
                    case "already_waiting" ->
                        throw new AlreadyWaitingException("waitForHuman", name);
                    case "limit_exceeded" -> throw new LimitExceededException("waitForHuman", name);
                    case "conflict" -> throw new ConflictException("waitForHuman", name);
                    case "waiting" -> throw suspend(Worker.Outcome.SUSPENDED_FOR_WAIT);
                    case "completed" -> jsonText(row, "result");
                    default -> throw new UnexpectedStatusException("waitForHuman", status);
                  };
                });
    return decode(text, type);
  }

  // ---------------------------------------------------------------------------------------------
  // Child tasks

  @Override
  // ADR 0103 fixes this signature: the type argument comes from the call site.
  @SuppressWarnings("TypeParameterUnusedInFormals")
  public <T extends @Nullable Object> T runChild(
      String name,
      String taskType,
      @Nullable Object payload,
      EnqueueOptions options,
      Type resultType) {
    return child(null, name, taskType, payload, options, resultType);
  }

  @Override
  @SuppressWarnings("TypeParameterUnusedInFormals")
  public <T extends @Nullable Object> T runChildIn(
      String joinName,
      String name,
      String taskType,
      @Nullable Object payload,
      EnqueueOptions options,
      Type resultType) {
    checkJoinName(joinName);
    return child(joinName, name, taskType, payload, options, resultType);
  }

  @SuppressWarnings("TypeParameterUnusedInFormals")
  private <T extends @Nullable Object> T child(
      @Nullable String joinName,
      String name,
      String taskType,
      @Nullable Object payload,
      EnqueueOptions options,
      Type resultType) {
    durableName(name, "child");
    Objects.requireNonNull(taskType, "taskType");
    Objects.requireNonNull(options, "options");
    Objects.requireNonNull(resultType, "resultType");
    // The tier read of durable can send a statement, so the options of the child, its queue name
    // too, are checked first, as the child set does.
    worker.queue().checkChildRequest(task, taskType, options, joinName);
    durable("child tasks");
    Map<String, @Nullable Object> input =
        worker.queue().childInput(task, taskType, payload, options, joinName);
    Function<Map<String, Queue.ChildVersion>, String> build =
        versions ->
            sortedJson(
                worker.withCallerConnection(
                    connection ->
                        worker
                            .queue()
                            .serializeChildRequest(
                                connection,
                                input,
                                taskType,
                                options,
                                new HashMap<>(),
                                versions.get(name))));
    String identity = joinName == null ? initial(null, build) : sortedJson(input);
    Function<String, Row> send =
        request ->
            joinName == null
                ? worker.fencedRow(SqlCatalogue.CREATE_CHILD_V2, task, name, request)
                : worker.fencedRow(SqlCatalogue.CREATE_CHILD_V3, task, name, request, joinName);
    String text =
        (String)
            once(
                "runChild",
                name,
                joinName == null ? identity : new NamedJoin(joinName, "single", name, identity),
                name,
                () -> {
                  String encoded = joinName == null ? identity : initial(joinName, build);
                  live("runChild");
                  Row row = replayed(joinName, send.apply(encoded), encoded, build, send);
                  String status = row.text("status");
                  switch (status == null ? "" : status) {
                    case "stale" -> throw new LeaseLostException(task.id(), "runChild");
                    case "conflict" ->
                        throw new ConflictException(
                            "runChild", name, row.text("stored_child_name"));
                    case "limit_exceeded" -> throw new LimitExceededException("runChild", name);
                    case "result_too_large" ->
                        throw new ChildResultLimitExceededException(
                            row.requiredLong("result_bytes"),
                            row.requiredLong("result_limit_bytes"));
                    case "created", "completed" ->
                        processed(
                            "created".equals(status) ? Worker.Outcome.SUSPENDED_FOR_CHILD : null,
                            () ->
                                log(
                                    System.Logger.Level.INFO,
                                    "workhorse.task.child_processed",
                                    "Child task processed",
                                    Map.of(
                                        "workhorse.child.name", name,
                                        "workhorse.child.status", status)));
                    default -> throw new UnexpectedStatusException("runChild", status);
                  }
                  return jsonText(row, "result");
                });
    return decode(text, resultType);
  }

  @Override
  @SuppressWarnings("unchecked")
  public Map<String, ChildOutcome> runChildren(List<ChildRequest> children) {
    return (Map<String, ChildOutcome>) runChildSet(null, children, "settled");
  }

  @Override
  @SuppressWarnings("unchecked")
  public Map<String, @Nullable Object> runChildrenAll(List<ChildRequest> children) {
    return (Map<String, @Nullable Object>) runChildSet(null, children, "all_success");
  }

  @Override
  @SuppressWarnings("unchecked")
  public Map<String, ChildOutcome> runChildrenIn(String joinName, List<ChildRequest> children) {
    checkJoinName(joinName);
    return (Map<String, ChildOutcome>) runChildSet(joinName, children, "settled");
  }

  @Override
  @SuppressWarnings("unchecked")
  public Map<String, @Nullable Object> runChildrenAllIn(
      String joinName, List<ChildRequest> children) {
    checkJoinName(joinName);
    return (Map<String, @Nullable Object>) runChildSet(joinName, children, "all_success");
  }

  @SuppressWarnings("unchecked")
  private Map<String, ?> runChildSet(
      @Nullable String joinName, List<ChildRequest> children, String mode) {
    List<ChildRequest> requests = List.copyOf(children);
    if (joinName != null && requests.isEmpty()) {
      throw new IllegalArgumentException("a named join must have at least one child");
    }
    if (requests.size() > MAX_CHILDREN) {
      throw new LimitExceededException("runChildren", "child set");
    }
    Set<String> names = new HashSet<>();
    for (ChildRequest child : requests) {
      durableName(child.name(), "child");
      names.add(child.name());
    }
    if (names.size() != requests.size()) {
      throw new IllegalArgumentException("child names must be unique");
    }
    // Every child is checked before the deferred tier read and the first contract read.
    for (ChildRequest child : requests) {
      worker.queue().checkChildRequest(task, child.taskType(), child.options(), joinName);
    }
    durable("child tasks");
    Map<String, Map<String, @Nullable Object>> inputs = new LinkedHashMap<>();
    for (ChildRequest child : requests) {
      inputs.put(
          child.name(),
          worker
              .queue()
              .childInput(task, child.taskType(), child.payload(), child.options(), joinName));
    }
    Function<Map<String, Queue.ChildVersion>, String> build =
        versions ->
            worker.withCallerConnection(
                connection -> {
                  Map<String, @Nullable PayloadContract> contracts = new HashMap<>();
                  List<Object> document = new ArrayList<>();
                  for (ChildRequest child : requests) {
                    Map<String, @Nullable Object> item = new LinkedHashMap<>();
                    item.put("name", child.name());
                    item.put(
                        "request",
                        worker
                            .queue()
                            .serializeChildRequest(
                                connection,
                                Objects.requireNonNull(inputs.get(child.name())),
                                child.taskType(),
                                child.options(),
                                contracts,
                                versions.get(child.name())));
                    document.add(item);
                  }
                  return sortedJson(document);
                });
    String identity =
        joinName == null
            ? initial(null, build)
            : sortedJson(
                inputs.entrySet().stream()
                    .map(entry -> Map.of("name", entry.getKey(), "request", entry.getValue()))
                    .toList());
    Function<String, Row> send =
        request ->
            joinName == null
                ? worker.fencedRow(SqlCatalogue.CREATE_CHILDREN_V2, task, request, mode)
                : worker.fencedRow(SqlCatalogue.CREATE_CHILDREN_V3, task, request, mode, joinName);
    Object joined =
        once(
            "runChildren",
            "set",
            joinName == null
                ? mode + ":" + identity
                : new NamedJoin(joinName, mode, null, identity),
            "child set",
            () -> {
              String encoded = joinName == null ? identity : initial(joinName, build);
              live("runChildren");
              Row row = replayed(joinName, send.apply(encoded), encoded, build, send);
              String status = row.text("status");
              switch (status == null ? "" : status) {
                case "stale" -> throw new LeaseLostException(task.id(), "runChildren");
                case "conflict" -> throw new ConflictException("runChildren", "child set");
                case "limit_exceeded" ->
                    throw new LimitExceededException("runChildren", "child set");
                case "result_too_large" ->
                    throw new ChildResultLimitExceededException(
                        row.requiredLong("result_bytes"), row.requiredLong("result_limit_bytes"));
                case "created", "completed" ->
                    processed(
                        "created".equals(status) ? Worker.Outcome.SUSPENDED_FOR_CHILD : null,
                        () ->
                            log(
                                System.Logger.Level.INFO,
                                "workhorse.task.child_processed",
                                "Child set processed",
                                Map.of(
                                    "workhorse.child.count",
                                    requests.size(),
                                    "workhorse.child.status",
                                    status)));
                default -> throw new UnexpectedStatusException("runChildren", status);
              }
              return joined(row.json("children"), mode);
            });
    return (Map<String, ?>) Objects.requireNonNull(joined);
  }

  /**
   * Builds the child request under the current contracts. A replayed request that the current
   * contracts reject builds again with each existing child at the version it was created under.
   * PostgreSQL still rejects a request that differs from the accepted one.
   */
  private String initial(
      @Nullable String joinName, Function<Map<String, Queue.ChildVersion>, String> build) {
    try {
      return build.apply(Map.of());
    } catch (ContractValidationException error) {
      Map<String, Queue.ChildVersion> versions = acceptedContractVersions(joinName);
      if (versions.isEmpty()) {
        throw error;
      }
      try {
        return build.apply(versions);
      } catch (ContractValidationException ignored) {
        throw error;
      }
    }
  }

  /**
   * PostgreSQL compares a replayed child request with the one it accepted, contract stamp included.
   * After a contract change, a {@code conflict} retries once with each existing child stamped with
   * the contract version it was created under.
   */
  private Row replayed(
      @Nullable String joinName,
      Row row,
      String encoded,
      Function<Map<String, Queue.ChildVersion>, String> build,
      Function<String, Row> resend) {
    if (!"conflict".equals(row.text("status"))) {
      return row;
    }
    Map<String, Queue.ChildVersion> versions = acceptedContractVersions(joinName);
    if (versions.isEmpty()) {
      return row;
    }
    String accepted;
    try {
      accepted = build.apply(versions);
    } catch (ContractValidationException rejected) {
      return row;
    }
    return accepted.equals(encoded) ? row : resend.apply(accepted);
  }

  /** The contract version and the queue of each child in the join, by child name. */
  private Map<String, Queue.ChildVersion> acceptedContractVersions(@Nullable String joinName) {
    String id = task.id().toString();
    Map<String, Queue.ChildVersion> versions = new HashMap<>();
    List<Row> edges =
        joinName == null
            ? worker.rows(SqlCatalogue.TASK_CHILD, id, Integer.toString(MAX_CHILDREN + 1))
            : worker.rows(SqlCatalogue.TASK_CHILD_IN, id, joinName);
    for (Row edge : edges) {
      if (!id.equals(edge.text("parent_task_id"))) {
        continue;
      }
      List<Row> rows = worker.rows(SqlCatalogue.GET_TASK, edge.requiredText("child_task_id"));
      Row child = rows.isEmpty() ? null : rows.get(0);
      versions.put(
          edge.requiredText("child_name"),
          new Queue.ChildVersion(
              child == null ? null : child.text("contract_version"),
              child == null ? null : child.text("queue_name")));
    }
    return versions;
  }

  private static Map<String, ?> joined(@Nullable Object children, String mode) {
    Map<String, @Nullable Object> joined = new LinkedHashMap<>();
    List<?> items = children instanceof List<?> list ? list : List.of();
    for (Object item : items) {
      Map<String, @Nullable Object> child = Json.object(item);
      if (child == null || !(child.get("name") instanceof String name)) {
        throw new UnexpectedStatusException("runChildren", null);
      }
      if (mode.equals("all_success")) {
        joined.put(name, child.get("result"));
        continue;
      }
      Map<String, @Nullable Object> outcome = Json.object(child.get("outcome"));
      Object text = outcome == null ? null : outcome.get("status");
      ChildStatus status = text instanceof String key ? CHILD_OUTCOMES.get(key) : null;
      if (outcome == null || status == null) {
        throw new UnexpectedStatusException("runChildren", text instanceof String key ? key : null);
      }
      joined.put(name, new ChildOutcome(status, outcome.get("result"), outcome.get("error")));
    }
    return joined;
  }

  @Override
  public void continueAsNew(@Nullable Object payload) {
    durable("continuation");
    String encoded = storable(payload, "payload");
    live("continueAsNew");
    gate.enterContinuation();
    try {
      Row row = worker.fencedRow(SqlCatalogue.CONTINUE_AS_NEW_V1, task, encoded);
      String status = row.text("status");
      switch (status == null ? "" : status) {
        case "stale" -> throw new LeaseLostException(task.id(), "continueAsNew");
        case "limit_exceeded" -> throw new LimitExceededException("continueAsNew", "continuation");
        case "continued", "replayed" -> throw suspend(Worker.Outcome.COMPLETED);
        default -> throw new IllegalArgumentException("Cannot continue task: " + status);
      }
    } finally {
      gate.leave(false);
    }
  }

  @Override
  public Optional<Instant> cooldown(String budgetName, Duration delay) {
    durable("cooldown");
    CheckpointPermit.checkBudget(budgetName);
    long delayMs = Values.milliseconds(delay, "delay", 1, 86_400_000);
    live("cooldown");
    Row row = worker.fencedRow(SqlCatalogue.COOLDOWN_V1, task, budgetName, Long.toString(delayMs));
    String status = expect("cooldown", row, Set.of("applied", "not_configured"), budgetName);
    return status.equals("applied")
        ? Optional.of(row.requiredInstant("cooldown_until"))
        : Optional.empty();
  }

  // ---------------------------------------------------------------------------------------------
  // Progress

  @Override
  public Optional<TaskProgress> getProgress() {
    return Optional.ofNullable(
        (TaskProgress)
            load(
                "progress",
                () -> {
                  List<Row> rows = worker.rows(SqlCatalogue.LIST_PROGRESS, task.id().toString());
                  if (rows.size() > 1) {
                    throw new WorkhorseException("PostgreSQL returned an invalid progress result");
                  }
                  return rows.isEmpty() ? null : progressRecord(rows.get(0));
                }));
  }

  @Override
  public TaskProgress setProgress(@Nullable Object progress) {
    durable("progress");
    String encoded = storable(progress, "progress");
    live("setProgress");
    Row row = worker.fencedRow(SqlCatalogue.UPDATE_PROGRESS_V1, task, encoded);
    String status = row.text("status");
    switch (status == null ? "" : status) {
      case "stale" -> throw new LeaseLostException(task.id(), "setProgress");
      case "rate_limited" ->
          throw new ProgressRateLimitedException(
              Duration.ofMillis(row.requiredLong("retry_after_ms")));
      case "updated", "unchanged" -> {}
      default -> throw new UnexpectedStatusException("setProgress", status);
    }
    TaskProgress saved = progressRecord(row);
    lock.lock();
    try {
      Loaded cached = loaded.get("progress");
      boolean newer =
          cached != null
              && cached.error == null
              && cached.value instanceof TaskProgress current
              && current.revision() > saved.revision();
      if (!newer) {
        loaded.put("progress", new Loaded(saved, null));
      }
    } finally {
      lock.unlock();
    }
    log(
        System.Logger.Level.DEBUG,
        "workhorse.task.progress_updated",
        "Task progress persisted",
        Map.of("workhorse.progress.status", status));
    return saved;
  }

  private TaskProgress progressRecord(Row row) {
    return new TaskProgress(
        task.id(),
        row.json("progress_value"),
        row.requiredLong("revision"),
        row.requiredInteger("attempt"),
        row.requiredLong("fence_token"),
        row.requiredText("worker_id"),
        row.requiredInstant("created_at"),
        row.requiredInstant("updated_at"));
  }

  // ---------------------------------------------------------------------------------------------
  // Shared calls and suspension

  /**
   * Runs {@code body} once per {@code kind} and {@code name} at a time. A concurrent caller with
   * the same {@code request} receives the running call's result or error; a different request
   * conflicts.
   */
  private @Nullable Object once(
      String kind, String name, @Nullable Object request, String conflictName, Body body) {
    String key = request instanceof NamedJoin ? "namedJoin" : kind + "\0" + name;
    CompletableFuture<@Nullable Object> result;
    Running running;
    Running mine = null;
    synchronized (calls) {
      running = calls.get(key);
      if (running == null) {
        result = new CompletableFuture<>();
        mine = new Running(request, result);
        calls.put(key, mine);
      } else {
        result = running.result;
        if (!Objects.equals(running.request, request)) {
          if ("runChildren".equals(kind) && !(request instanceof NamedJoin)) {
            throw new LimitExceededException("runChildren", "child set");
          }
          throw new ConflictException(kind, conflictName);
        }
      }
    }
    if (running != null) {
      return shared(result);
    }
    try {
      return publish(result, body);
    } finally {
      synchronized (calls) {
        calls.remove(key, mine);
      }
    }
  }

  private static @Nullable Object publish(CompletableFuture<@Nullable Object> result, Body body) {
    try {
      Object value = body.run();
      result.complete(value);
      return value;
    } catch (Throwable error) {
      result.completeExceptionally(error);
      throw sneaky(error);
    }
  }

  /** The result of a call that another caller runs, or its error. */
  private static @Nullable Object shared(CompletableFuture<@Nullable Object> result) {
    try {
      return result.get();
    } catch (ExecutionException failed) {
      Throwable cause = failed.getCause();
      throw sneaky(cause == null ? failed : cause);
    } catch (InterruptedException interrupted) {
      Thread.currentThread().interrupt();
      throw sneaky(interrupted);
    }
  }

  /**
   * Throws {@code error} unchanged, checked or not. An exception from a checkpoint operation, and
   * an {@link InterruptedException}, reach the handler as they were thrown.
   */
  @SuppressWarnings("unchecked")
  private static <E extends Throwable> RuntimeException sneaky(Throwable error) throws E {
    throw (E) error;
  }

  /**
   * Runs the bookkeeping after a durable write. When {@code outcome} names a suspension, the write
   * released the task: the release is recorded first, and the call unwinds even when the
   * bookkeeping throws, so neither the heartbeat nor a failing logger lets the handler continue.
   */
  private void processed(Worker.@Nullable Outcome outcome, Runnable bookkeeping) {
    if (outcome != null) {
      arbiter.release(outcome);
    }
    // An error of any type, such as an AssertionError from a logger, must not skip the suspension.
    Throwable failure = null;
    try {
      bookkeeping.run();
    } catch (Throwable error) {
      failure = error;
    }
    if (outcome != null) {
      throw suspend(outcome);
    }
    if (failure != null) {
      throw sneaky(failure);
    }
  }

  /**
   * Returns a fresh {@link Suspension} for the caller to throw after a write released the task,
   * even when another outcome already won. Only a winning suspension cancels the token.
   */
  private Suspension suspend(Worker.Outcome outcome) {
    arbiter.release(outcome);
    if (arbiter.submit(outcome)) {
      cancellation.cancel(CancellationReason.SUSPENDED);
    }
    return new Suspension();
  }

  // ---------------------------------------------------------------------------------------------
  // Checks

  /**
   * A fast-tier task has no durable execution state (ADR 0077), so each call that would write it
   * throws before any round trip. The worker gives each context a tier read that the first durable
   * call runs. A failed read throws, and the next durable call reads again.
   */
  private void durable(String feature) {
    durable(feature, false);
  }

  private void durable(String feature, boolean permitted) {
    boolean fast;
    lock.lock();
    try {
      if (fastTier == null) {
        fastTier = fastTierRead.fast(permitted);
      }
      fast = fastTier;
    } finally {
      lock.unlock();
    }
    if (fast) {
      throw new FastTierUnsupportedException(task.queue(), feature, null);
    }
  }

  /**
   * Refuses a durable write once the attempt is cancelled. An attempt that lost its lease throws
   * {@link LeaseLostException}, as its fenced write would.
   */
  private void live(String operation) {
    if (cancellation.reason() == CancellationReason.LEASE_LOST) {
      throw new LeaseLostException(task.id(), operation);
    }
    cancellation.throwIfCancelled();
  }

  private String expect(String operation, Row row, Set<String> known, String name) {
    String status = row.text("status");
    if ("stale".equals(status)) {
      throw new LeaseLostException(task.id(), operation);
    }
    if ("conflict".equals(status)) {
      throw new ConflictException(operation, name);
    }
    if (status == null || !known.contains(status)) {
      throw new UnexpectedStatusException(operation, status);
    }
    return status;
  }

  /** Loads one lazily read value. The first load's error repeats on every later call. */
  private @Nullable Object load(String kind, java.util.function.Supplier<@Nullable Object> read) {
    lock.lock();
    try {
      Loaded current = loaded.get(kind);
      if (current == null) {
        try {
          current = new Loaded(read.get(), null);
        } catch (RuntimeException error) {
          current = new Loaded(null, error);
        }
        loaded.put(kind, current);
      }
      if (current.error != null) {
        throw current.error;
      }
      return current.value;
    } finally {
      lock.unlock();
    }
  }

  /**
   * PostgreSQL accepts a checkpoint, wait, or child name of 1 to 200 characters. Checking it before
   * the tier check keeps an invalid name from running an operation or any statement.
   */
  private static void durableName(String name, String label) {
    if (name == null || !lengthFits(name)) {
      throw new IllegalArgumentException(
          label + " name must contain between 1 and " + MAX_NAME_LENGTH + " characters");
    }
  }

  private static void checkJoinName(String joinName) {
    durableName(joinName, "join");
    if (joinName.indexOf('\0') >= 0 || !StandardCharsets.UTF_8.newEncoder().canEncode(joinName)) {
      throw new IllegalArgumentException("join name must contain valid Unicode without NUL");
    }
  }

  private static void externalName(String name, String label) {
    if (name != null
        && lengthFits(name)
        && WHITESPACE.indexOf(name.charAt(0)) < 0
        && WHITESPACE.indexOf(name.charAt(name.length() - 1)) < 0) {
      return;
    }
    throw new IllegalArgumentException(
        label
            + " name must contain between 1 and "
            + MAX_NAME_LENGTH
            + " characters without surrounding whitespace");
  }

  private static boolean lengthFits(String name) {
    int length = name.codePointCount(0, name.length());
    return length >= 1 && length <= MAX_NAME_LENGTH;
  }

  private static @Nullable Long externalTimeout(@Nullable Duration timeout, String label) {
    return timeout == null
        ? null
        : Values.milliseconds(timeout, label + " timeout", 1, MAX_EXTERNAL_TIMEOUT_MS);
  }

  // ---------------------------------------------------------------------------------------------
  // Values

  /** A value as the core's JSON tree, through the worker's codec and the strict parser. */
  private @Nullable Object tree(@Nullable Object value, String label) {
    Object tree;
    try {
      tree = Json.parseExact(worker.codec().encode(value));
    } catch (IllegalArgumentException error) {
      throw new IllegalArgumentException(
          label + " is not a JSON value: " + error.getMessage(), error);
    }
    Worker.checkStorable(label, tree);
    return tree;
  }

  /** The JSON text that PostgreSQL stores for {@code value}. */
  private String storable(@Nullable Object value, String label) {
    return Json.write(tree(value, label));
  }

  // ADR 0103 fixes this signature: the type argument comes from the call site.
  @SuppressWarnings("TypeParameterUnusedInFormals")
  private <T extends @Nullable Object> T decode(@Nullable String text, Type type) {
    return worker.codec().decode(text == null ? "null" : text, type);
  }

  /** A {@code jsonb} column as JSON text. SQL {@code NULL} reads as the JSON value {@code null}. */
  private static String jsonText(Row row, String column) {
    String text = row.text(column);
    return text == null ? "null" : text;
  }

  /** JSON with the keys of every object sorted, so equal requests encode to equal text. */
  private static String sortedJson(@Nullable Object value) {
    return Json.write(sorted(value));
  }

  private static @Nullable Object sorted(@Nullable Object value) {
    if (value instanceof Map<?, ?> members) {
      Map<String, @Nullable Object> sorted = new TreeMap<>();
      for (Map.Entry<?, ?> member : members.entrySet()) {
        sorted.put(String.valueOf(member.getKey()), sorted(member.getValue()));
      }
      return sorted;
    }
    if (value instanceof List<?> items) {
      List<@Nullable Object> sorted = new ArrayList<>(items.size());
      for (Object item : items) {
        sorted.add(sorted(item));
      }
      return sorted;
    }
    return value;
  }

  private void log(
      System.Logger.Level level, String event, String body, Map<String, ?> attributes) {
    Map<String, @Nullable Object> merged = worker.taskAttributes(task);
    merged.putAll(attributes);
    merged.put("workhorse.worker.id", worker.workerId());
    worker.log(level, event, body, merged);
  }
}
