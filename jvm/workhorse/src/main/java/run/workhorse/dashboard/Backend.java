package run.workhorse.dashboard;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.locks.ReentrantLock;
import org.jspecify.annotations.Nullable;
import org.postgresql.core.BaseConnection;
import org.postgresql.core.TransactionState;
import run.workhorse.Admin;
import run.workhorse.AdminAudit;
import run.workhorse.BulkRedrivePage;
import run.workhorse.ConnectionSource;
import run.workhorse.DeadLetterCursor;
import run.workhorse.FastTierUnsupportedException;
import run.workhorse.Queue;
import run.workhorse.QueueHistory;
import run.workhorse.QueueTier;
import run.workhorse.RedriveFilter;
import run.workhorse.RedriveResult;
import run.workhorse.RedriveStatus;
import run.workhorse.WorkerPauseResult;
import run.workhorse.WorkhorseException;
import run.workhorse.internal.Json;
import run.workhorse.internal.Row;
import run.workhorse.internal.Sql;
import run.workhorse.internal.SqlCatalogue;
import run.workhorse.internal.telemetry.Telemetry;

/**
 * Answers each {@code dashboard/v1} procedure through {@link Admin}, {@link Queue}, and the
 * catalogue statement that owns it. Internal to the SDK; the counterpart of Ruby's {@code
 * Dashboard::Backend}.
 *
 * <p>Each procedure takes the validated input tree and the actor, and returns a JSON tree value.
 * Each statement runs on its own connection in autocommit. The backend opens no transaction.
 */
final class Backend {
  /**
   * How long one health document serves nearby reads. It matches the other hosts' queue health
   * readers, so every backend agrees on staleness.
   */
  private static final long QUEUE_HEALTH_TTL_NANOS = TimeUnit.SECONDS.toNanos(3);

  private static final List<String> MAINTENANCE_SETTINGS =
      List.of(
          "timezone",
          "partitionPreparationIntervalMs",
          "terminalCleanupIntervalMs",
          "historyRetentionLocalTime",
          "statisticsRollupIntervalMs",
          "statisticsGroupLimit",
          "statisticsRecomputeBuckets");
  private static final DateTimeFormatter ISO =
      DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT)
          .withZone(ZoneOffset.UTC);

  /** One built-in procedure. */
  @FunctionalInterface
  interface Procedure {
    @Nullable Object call(Map<String, ? extends @Nullable Object> input, String actor);
  }

  /** The SQLSTATE of a statement that PostgreSQL cancels for its {@code statement_timeout}. */
  private static final String QUERY_CANCELED = "57014";

  /**
   * Makes the transaction of one read read-only. It must be the first statement of the transaction.
   */
  private static final String READ_ONLY = "SET TRANSACTION READ ONLY";

  /**
   * Sets the read bound for the current transaction only. {@code SET LOCAL} cannot take a bind
   * parameter, and {@code set_config(..., true)} has the same scope.
   */
  private static final String STATEMENT_TIMEOUT = "SELECT set_config('statement_timeout', ?, true)";

  private final ConnectionSource connections;
  private final String statementTimeoutMs;
  private final Admin admin;
  private final Queue queue;
  private final String environment;
  private final List<String> configuredWorkers;
  private final Map<String, @Nullable Object> maintenanceLoops;
  private final boolean readOnly;
  private final boolean redactErrorStacks;
  private final Telemetry telemetry;
  private final ReentrantLock healthLock = new ReentrantLock();
  private long healthExpiresAt;
  private @Nullable Map<String, @Nullable Object> health;

  Backend(
      ConnectionSource connections,
      String environment,
      List<String> configuredWorkers,
      Map<String, @Nullable Object> maintenanceLoops,
      boolean readOnly,
      Duration statementTimeout,
      boolean redactErrorStacks) {
    this(
        connections,
        environment,
        configuredWorkers,
        maintenanceLoops,
        readOnly,
        statementTimeout,
        redactErrorStacks,
        Telemetry.global());
  }

  /**
   * The dashboard runs the cancel and delivery statements itself, so it writes the records of the
   * queue through {@code telemetry}. The admin client and the queue use the global telemetry.
   */
  Backend(
      ConnectionSource connections,
      String environment,
      List<String> configuredWorkers,
      Map<String, @Nullable Object> maintenanceLoops,
      boolean readOnly,
      Duration statementTimeout,
      boolean redactErrorStacks,
      Telemetry telemetry) {
    this.telemetry = telemetry;
    this.connections = connections;
    this.statementTimeoutMs = Long.toString(statementTimeout.toMillis());
    this.admin = new Admin(connections);
    this.queue = new Queue(connections);
    this.environment = environment;
    this.configuredWorkers = List.copyOf(configuredWorkers);
    this.maintenanceLoops = maintenanceLoops;
    this.readOnly = readOnly;
    this.redactErrorStacks = redactErrorStacks;
  }

  /**
   * The {@code statsExport} input with {@code windowDays} and {@code pairLimit} as the nearest
   * doubles, as {@code JSON.parse} reads them in the TypeScript host. The host already read each
   * request number as ADR 0132 states. These two fields have no range, so this step makes each one
   * an explicit double. A number past the double range is {@code BAD_REQUEST}, because {@code
   * JSON.parse} reads it as infinity.
   */
  static Map<String, @Nullable Object> statsExportQuery(
      Map<String, ? extends @Nullable Object> input) {
    Map<String, @Nullable Object> query = new LinkedHashMap<>(input);
    for (String field : List.of("windowDays", "pairLimit")) {
      if (!(query.get(field) instanceof Number number)) {
        continue;
      }
      double value = number.doubleValue();
      if (!Double.isFinite(value)) {
        throw new DashboardRpcException(
            400, "BAD_REQUEST", field + " must be inside the double range");
      }
      // JSON.stringify writes -0 as 0.
      query.put(field, value == 0 ? 0.0 : value);
    }
    return query;
  }

  /** Procedure name to its built-in answer. */
  Map<String, Procedure> procedures() {
    Map<String, Procedure> procedures = new LinkedHashMap<>();
    procedures.put("meta", (input, actor) -> orderedMap("environment", environment));
    procedures.put("taskCounts", (input, actor) -> result(SqlCatalogue.DASHBOARD_TASK_COUNTS_V1));
    procedures.put("tasks", (input, actor) -> tasks(input));
    procedures.put(
        "tasksCursor",
        (input, actor) ->
            result(
                SqlCatalogue.DASHBOARD_TASKS_CURSOR_V1,
                with(input, "canCompleteHumanWait", !readOnly)));
    procedures.put("activity", (input, actor) -> result(SqlCatalogue.DASHBOARD_ACTIVITY_V1, input));
    procedures.put(
        "taskFacets",
        (input, actor) -> {
          Map<String, @Nullable Object> query = orderedMap("configuredWorkers", configuredWorkers);
          // A filter menu names its list, and the procedure then reads only that list.
          if (input.get("facet") instanceof String facet) {
            query.put("facet", facet);
          }
          // With a search, the list holds only the values that contain the text.
          if (input.get("search") instanceof String search) {
            query.put("search", search);
          }
          return result(SqlCatalogue.DASHBOARD_TASK_FACETS_V1, query);
        });
    procedures.put("queues", (input, actor) -> queues());
    procedures.put(
        "cron",
        (input, actor) ->
            result(
                SqlCatalogue.DASHBOARD_CRON_V1, orderedMap("maintenanceLoops", maintenanceLoops)));
    procedures.put(
        "workers",
        (input, actor) ->
            result(
                SqlCatalogue.DASHBOARD_WORKERS_V1,
                orderedMap("configuredWorkers", configuredWorkers, "canManageWorkers", !readOnly)));
    procedures.put(
        "humanWaits",
        (input, actor) ->
            result(
                SqlCatalogue.DASHBOARD_HUMAN_WAITS_V1,
                orderedMap(
                    "canComplete", !readOnly, "canSignal", !readOnly, "health", queueHealth())));
    procedures.put(
        "events",
        (input, actor) -> result(SqlCatalogue.DASHBOARD_EVENTS_V1, withStackRedaction(input)));
    procedures.put(
        "eventDetail",
        (input, actor) ->
            found(
                result(SqlCatalogue.DASHBOARD_EVENT_DETAIL_V1, withStackRedaction(input)),
                "Event not found"));
    procedures.put("taskDetail", (input, actor) -> taskDetail(input));
    // Task detail withholds a large checkpoint value, payload, or result and reports its size, so
    // an operator opens that one value with these two procedures.
    procedures.put(
        "checkpointValue",
        (input, actor) ->
            found(
                result(SqlCatalogue.DASHBOARD_CHECKPOINT_VALUE_V1, input), "Checkpoint not found"));
    procedures.put(
        "taskValue",
        (input, actor) ->
            found(result(SqlCatalogue.DASHBOARD_TASK_VALUE_V1, input), "Task not found"));
    // The settings and system reads accept the shared health snapshot, as the TypeScript host
    // gives it, so a page that reads several procedures pays for one pass over live queue state.
    // The queues read has no input in the protocol contract, so it reads its own health.
    procedures.put(
        "settings",
        (input, actor) ->
            result(
                SqlCatalogue.DASHBOARD_SETTINGS_V1,
                orderedMap(
                    "writable", !readOnly, "settingsController", true, "health", queueHealth())));
    procedures.put(
        "system",
        (input, actor) ->
            result(SqlCatalogue.DASHBOARD_SYSTEM_V1, with(input, "health", queueHealth())));
    // The SQL function applies each default, truncates and clamps each number, and reports it.
    procedures.put(
        "statsExport",
        (input, actor) -> result(SqlCatalogue.DASHBOARD_STATS_EXPORT_V1, statsExportQuery(input)));
    // The function merges the definition into the current policy and caps each count.
    procedures.put(
        "previewRetentionPolicy",
        (input, actor) -> result(SqlCatalogue.DASHBOARD_RETENTION_PREVIEW_V1, input));
    procedures.put("setQueuePaused", this::setQueuePaused);
    procedures.put(
        "purgeQueue",
        (input, actor) ->
            orderedMap(
                "deletedCount", admin.purgeQueue(text(input, "queue"), audit(input, actor))));
    procedures.put("setQueueTier", this::setQueueTier);
    procedures.put("setQueueHistory", (input, actor) -> setQueueHistory(input));
    procedures.put("setWorkerPaused", this::setWorkerPaused);
    procedures.put("overrideMaintenancePolicy", this::overrideMaintenance);
    procedures.put(
        "revertMaintenancePolicy",
        (input, actor) -> revert(SqlCatalogue.REVERT_MAINTENANCE_POLICY_V2, input, actor));
    procedures.put("overrideRetentionPolicy", this::overrideRetention);
    procedures.put(
        "revertRetentionPolicy",
        (input, actor) -> revert(SqlCatalogue.REVERT_RETENTION_POLICY_V2, input, actor));
    procedures.put("runTaskNow", this::runTaskNow);
    procedures.put("cancelTask", this::cancelTask);
    procedures.put("signalTask", this::signalTask);
    procedures.put("completeHumanWait", this::completeHumanWait);
    procedures.put("redriveTask", this::redriveTask);
    procedures.put("redriveDeadLetters", (input, actor) -> redriveDeadLetters(input, actor, false));
    procedures.put(
        "previewRedriveDeadLetters", (input, actor) -> redriveDeadLetters(input, actor, true));
    // The task group procedures (ADR 0095) run the statements that generate-bindings.ts copies
    // from the TypeScript server, so every backend answers them with the same JSON.
    procedures.put("taskGroups", (input, actor) -> shared(V1.TASK_GROUPS, input));
    procedures.put(
        "taskGroupDetail",
        (input, actor) ->
            found(
                shared(V1.TASK_GROUP_DETAIL, with(input, "canCancel", !readOnly)),
                "Task group not found"));
    procedures.put("cancelTaskGroup", this::cancelTaskGroup);
    return procedures;
  }

  private @Nullable Object tasks(Map<String, ? extends @Nullable Object> input) {
    Map<String, @Nullable Object> query = new LinkedHashMap<>();
    query.put("filter", "all");
    query.put("queue", null);
    query.put("page", 1L);
    query.put("worker", null);
    query.put("taskType", null);
    query.put("priority", null);
    query.put("sort", "updated");
    query.put("tags", List.of());
    query.put("search", null);
    query.put("pageSize", 50L);
    query.put("count", "none");
    query.putAll(input);
    query.put("canCompleteHumanWait", !readOnly);
    return result(SqlCatalogue.DASHBOARD_TASKS_V1, query);
  }

  /**
   * Sets the {@code redactErrorStacks} key of a history read from the host option. The host has
   * already dropped each input key that the request schema does not declare, so a request cannot
   * set it.
   */
  private Map<String, @Nullable Object> withStackRedaction(
      Map<String, ? extends @Nullable Object> input) {
    return with(input, "redactErrorStacks", redactErrorStacks);
  }

  private Object taskDetail(Map<String, ? extends @Nullable Object> input) {
    Map<String, @Nullable Object> query = withStackRedaction(input);
    query.put("canSignal", !readOnly);
    query.put("canCompleteHumanWait", !readOnly);
    query.put("health", queueHealth());
    return found(result(SqlCatalogue.DASHBOARD_TASK_DETAIL_V1, query), "Task not found");
  }

  private Object setQueuePaused(Map<String, ? extends @Nullable Object> input, String actor) {
    boolean paused = bool(input, "paused");
    AdminAudit audit = audit(input, actor);
    if (paused) {
      admin.pauseQueue(text(input, "queue"), audit);
    } else {
      admin.resumeQueue(text(input, "queue"), audit);
    }
    return orderedMap("paused", paused);
  }

  /**
   * Moves one queue between the tiers. The guards stay in {@code set_queue_tier_v1}: a refused
   * switch answers a status that names the guard, and the queue keeps its tier.
   */
  private Object setQueueTier(Map<String, ? extends @Nullable Object> input, String actor) {
    QueueTier tier = QueueTier.valueOf(text(input, "tier").toUpperCase(Locale.ROOT));
    try {
      QueueTier result = admin.setQueueTier(text(input, "queue"), tier, audit(input, actor));
      return orderedMap("status", "set", "tier", lower(result));
    } catch (FastTierUnsupportedException error) {
      String status =
          switch (error.feature()) {
            case "tier change" -> "live_tasks";
            case "concurrency policies" -> "concurrency_policy";
            case "rate-limit policies" -> "rate_limit_policy";
            default -> throw error;
          };
      return orderedMap("status", status, "tier", null);
    }
  }

  /** Chooses the history a fast-tier queue records. An absent setting keeps its current value. */
  private Object setQueueHistory(Map<String, ? extends @Nullable Object> input) {
    QueueHistory history =
        admin.setQueueHistory(
            text(input, "queue"),
            optionalBool(input, "recordAttempts"),
            optionalBool(input, "recordClaims"));
    return orderedMap(
        "recordAttempts", history.recordAttempts(), "recordClaims", history.recordClaims());
  }

  private Object setWorkerPaused(Map<String, ? extends @Nullable Object> input, String actor) {
    Optional<WorkerPauseResult> result =
        admin.setWorkerPaused(text(input, "workerId"), bool(input, "paused"), audit(input, actor));
    return orderedMap(
        "paused",
        result.orElseThrow(() -> DashboardRpcException.notFound("Worker not found")).paused());
  }

  /**
   * Overrides maintenance settings with their audit. The actor is the authenticated actor, as for
   * queue control, and the reason and the request ID come from the audit of the request.
   */
  private @Nullable Object overrideMaintenance(
      Map<String, ? extends @Nullable Object> input, String actor) {
    Map<String, @Nullable Object> definition = object(input, "definition");
    AdminAudit audit = audit(input, actor);
    int count = MAINTENANCE_SETTINGS.size();
    @Nullable Object[] parameters = new @Nullable Object[count + 3];
    for (int index = 0; index < count; index++) {
      parameters[index] = textOf(definition.get(MAINTENANCE_SETTINGS.get(index)));
    }
    parameters[count] = audit.actor();
    parameters[count + 1] = audit.reason();
    parameters[count + 2] = audit.requestId();
    run(SqlCatalogue.OVERRIDE_MAINTENANCE_POLICY_V2, parameters);
    return null;
  }

  private @Nullable Object overrideRetention(
      Map<String, ? extends @Nullable Object> input, String actor) {
    Map<String, @Nullable Object> overrides = new LinkedHashMap<>();
    object(input, "definition").forEach((name, value) -> overrides.put(snake(name), value));
    AdminAudit audit = audit(input, actor);
    run(
        SqlCatalogue.OVERRIDE_RETENTION_POLICY_V2,
        Json.write(overrides),
        audit.actor(),
        audit.reason(),
        audit.requestId());
    return null;
  }

  private @Nullable Object revert(
      SqlCatalogue.Statement statement,
      Map<String, ? extends @Nullable Object> input,
      String actor) {
    List<String> settings = new ArrayList<>();
    for (Object name : list(input, "settings")) {
      settings.add(snake((String) name));
    }
    AdminAudit audit = audit(input, actor);
    run(statement, Sql.textArray(settings), audit.actor(), audit.reason(), audit.requestId());
    return null;
  }

  private Object runTaskNow(Map<String, ? extends @Nullable Object> input, String actor) {
    Map<String, @Nullable Object> audit = object(input, "audit");
    Row row =
        operation(
            SqlCatalogue.RUN_TASK_NOW_V1,
            text(input, "id"),
            actor,
            textOf(audit.get("reason")),
            textOf(audit.get("requestId")));
    return orderedMap(
        "status", row.text("status"),
        "id", text(input, "id"),
        "state", row.text("state"),
        "runAt", iso(row.instant("run_at")));
  }

  private Object cancelTask(Map<String, ? extends @Nullable Object> input, String actor) {
    Row row =
        operation(
            answer -> {
              String state = answer.text("state");
              // The queue counts and logs this result, so a dashboard action does too.
              telemetry.countCancellation(answer.requiredText("status"));
              processed(
                  "workhorse.task.cancellation_processed",
                  "Task cancellation processed",
                  text(input, "id"),
                  "workhorse.task.state",
                  state == null ? "not_found" : state,
                  "workhorse.operation.status",
                  answer.text("status"));
            },
            SqlCatalogue.CANCEL_V1,
            text(input, "id"),
            actor,
            textOf(object(input, "audit").get("reason")));
    Map<String, @Nullable Object> result = new LinkedHashMap<>();
    result.put("status", row.text("status"));
    result.put("taskId", text(input, "id"));
    result.put("state", row.text("state"));
    result.put("currentAttempt", row.longValue("current_attempt"));
    result.put("requestedAt", iso(row.instant("requested_at")));
    result.put("requestedBy", row.text("requested_by"));
    result.put("reason", row.text("reason"));
    result.put("finishedAt", iso(row.instant("finished_at")));
    return result;
  }

  private Object signalTask(Map<String, ? extends @Nullable Object> input, String actor) {
    Row row =
        operation(
            answer ->
                delivered(
                    answer,
                    "workhorse.task.signal_processed",
                    "Task signal processed",
                    text(input, "id"),
                    "workhorse.signal.name",
                    text(input, "name"),
                    "workhorse.signal.status"),
            SqlCatalogue.SEND_SIGNAL_V2,
            text(input, "id"),
            text(input, "name"),
            Json.write(input.get("payload")),
            text(input, "idempotencyKey"),
            actor);
    Map<String, @Nullable Object> result = new LinkedHashMap<>();
    result.put("status", row.text("status"));
    result.put("taskId", text(input, "id"));
    result.put("name", text(input, "name"));
    result.put("payload", row.jsonForWrite("payload"));
    result.put("deliveredAt", iso(row.instant("delivered_at")));
    result.put("deliveredBy", row.text("delivered_by"));
    return result;
  }

  private Object completeHumanWait(Map<String, ? extends @Nullable Object> input, String actor) {
    Row row =
        operation(
            answer ->
                delivered(
                    answer,
                    "workhorse.task.human_wait_processed",
                    "Human wait completion processed",
                    text(input, "id"),
                    "workhorse.human_wait.name",
                    text(input, "name"),
                    "workhorse.human_wait.status"),
            SqlCatalogue.COMPLETE_HUMAN_WAIT_V1,
            text(input, "id"),
            text(input, "name"),
            Json.write(input.get("result")),
            text(input, "idempotencyKey"),
            actor);
    Map<String, @Nullable Object> result = new LinkedHashMap<>();
    result.put("status", row.text("status"));
    result.put("taskId", text(input, "id"));
    result.put("name", text(input, "name"));
    result.put("result", row.jsonForWrite("result"));
    result.put("completedAt", iso(row.instant("completed_at")));
    result.put("completedBy", row.text("completed_by"));
    return result;
  }

  private Object redriveTask(Map<String, ? extends @Nullable Object> input, String actor) {
    RedriveResult result = admin.redrive(UUID.fromString(text(input, "id")), audit(input, actor));
    if (result.status() == RedriveStatus.NOT_FOUND) {
      throw DashboardRpcException.notFound("Task not found");
    }
    return redriveResult(result);
  }

  private Object redriveDeadLetters(
      Map<String, ? extends @Nullable Object> input, String actor, boolean dryRun) {
    Map<String, @Nullable Object> cursor = Json.object(input.get("cursor"));
    List<String> tags = new ArrayList<>();
    if (input.get("tags") instanceof List<?> values) {
      values.forEach(tag -> tags.add((String) tag));
    }
    RedriveFilter filter =
        RedriveFilter.builder()
            .dryRun(dryRun)
            .limit(input.get("limit") instanceof Long limit ? Math.toIntExact(limit) : 100)
            .cursor(
                cursor == null
                    ? null
                    : new DeadLetterCursor(
                        text(cursor, "finishedAt"), UUID.fromString(text(cursor, "taskId"))))
            .queue(textOf(input.get("queue")))
            .type(textOf(input.get("taskType")))
            .tags(tags)
            .build();
    BulkRedrivePage page = admin.redriveMany(filter, audit(input, actor));
    List<@Nullable Object> results = new ArrayList<>();
    page.results().forEach(result -> results.add(redriveResult(result)));
    DeadLetterCursor next = page.nextCursor();
    return orderedMap(
        "results",
        results,
        "nextCursor",
        next == null
            ? null
            : orderedMap("finishedAt", next.finishedAt(), "taskId", next.taskId().toString()));
  }

  /** Seals the group and cancels each member task that is not terminal. */
  private Object cancelTaskGroup(Map<String, ? extends @Nullable Object> input, String actor) {
    AdminAudit audit = audit(input, actor);
    Map<String, @Nullable Object> request = new LinkedHashMap<>();
    request.put("id", text(input, "id"));
    request.put("actor", audit.actor());
    request.put("reason", audit.reason());
    request.put("requestId", audit.requestId());
    return found(sharedMutation(V1.CANCEL_TASK_GROUP, request), "Task group not found");
  }

  // ---------------------------------------------------------------------------------------------
  // Statements

  /**
   * The parsed {@code result} column of a dashboard function, or {@code null} for SQL NULL.
   *
   * <p>Each procedure result goes to {@link Json#write(Object)} unread, so the backend parses a
   * stored value with {@link Json#parseForWrite(String)}. An integer with 131,072 digits then costs
   * no {@code BigInteger} parse (SM-1531).
   */
  private @Nullable Object result(SqlCatalogue.Statement statement) {
    return readOne(statement).jsonForWrite("result");
  }

  private @Nullable Object result(
      SqlCatalogue.Statement statement, Map<String, ? extends @Nullable Object> document) {
    return readOne(statement, Json.write(document)).jsonForWrite("result");
  }

  private Row readOne(SqlCatalogue.Statement statement, @Nullable Object... parameters) {
    List<Row> rows = withReadConnection(connection -> Sql.rows(connection, statement, parameters));
    if (rows.size() != 1) {
      throw new WorkhorseException(
          statement.name() + " returned " + rows.size() + " rows; expected one");
    }
    return rows.get(0);
  }

  /**
   * The parsed {@code result} column of a shared {@code dashboard/v1} read. The statement comes
   * from the contract, not the catalogue, so it runs on a prepared statement here.
   */
  private @Nullable Object shared(String sql, Map<String, ? extends @Nullable Object> document) {
    return withReadConnection(connection -> sharedResult(connection, sql, document));
  }

  /** {@link #shared} for a mutation. It runs in autocommit, with no read bound. */
  private @Nullable Object sharedMutation(
      String sql, Map<String, ? extends @Nullable Object> document) {
    return withConnection(connection -> sharedResult(connection, sql, document));
  }

  private static @Nullable Object sharedResult(
      Connection connection, String sql, Map<String, ? extends @Nullable Object> document)
      throws SQLException {
    try (PreparedStatement prepared = connection.prepareStatement(sql)) {
      prepared.setString(1, Json.write(document));
      try (ResultSet resultSet = prepared.executeQuery()) {
        if (!resultSet.next()) {
          throw new WorkhorseException("a dashboard/v1 statement returned no row");
        }
        String result = resultSet.getString("result");
        if (resultSet.next()) {
          throw new WorkhorseException("a dashboard/v1 statement returned many rows");
        }
        return result == null ? null : Json.parseForWrite(result);
      }
    }
  }

  private Row one(SqlCatalogue.Statement statement, @Nullable Object... parameters) {
    List<Row> rows = run(statement, parameters);
    if (rows.size() != 1) {
      throw new WorkhorseException(
          statement.name() + " returned " + rows.size() + " rows; expected one");
    }
    return rows.get(0);
  }

  private Row operation(SqlCatalogue.Statement statement, @Nullable Object... parameters) {
    return operation(row -> {}, statement, parameters);
  }

  /** Runs one task operation and gives its row to {@code logged} before a missing task throws. */
  private Row operation(
      java.util.function.Consumer<Row> logged,
      SqlCatalogue.Statement statement,
      @Nullable Object... parameters) {
    Row row = one(statement, parameters);
    logged.accept(row);
    if ("not_found".equals(row.text("status"))) {
      throw DashboardRpcException.notFound("Task not found");
    }
    return row;
  }

  /** Writes the record of a delivery that is not a conflict, as the queue does. */
  private void delivered(
      Row row,
      String event,
      String body,
      String taskId,
      String nameKey,
      String name,
      String statusKey) {
    if (!"conflict".equals(row.text("status"))) {
      processed(event, body, taskId, nameKey, name, statusKey, row.text("status"));
    }
  }

  /**
   * Writes one info record of the queue. The TypeScript dashboard calls the queue, which writes it,
   * so the Java dashboard writes the same record for the statement it runs itself.
   */
  private void processed(
      String event,
      String body,
      String taskId,
      String firstKey,
      String first,
      String secondKey,
      @Nullable String second) {
    Map<String, @Nullable Object> attributes = new LinkedHashMap<>();
    attributes.put("workhorse.task.id", taskId);
    attributes.put(firstKey, first);
    attributes.put(secondKey, second);
    telemetry.log(Telemetry.Severity.INFO, event, body, attributes);
  }

  private List<Row> run(SqlCatalogue.Statement statement, @Nullable Object... parameters) {
    return withConnection(connection -> Sql.rows(connection, statement, parameters));
  }

  /** Work on one connection. */
  @FunctionalInterface
  private interface ConnectionWork<T extends @Nullable Object> {
    T apply(Connection connection) throws SQLException;
  }

  private <T extends @Nullable Object> T withConnection(ConnectionWork<T> work) {
    Connection connection;
    try {
      connection = connections.acquire();
    } catch (SQLException error) {
      throw Sql.translate(error);
    }
    T result;
    try {
      result = work.apply(connection);
    } catch (SQLException error) {
      // The original failure reaches the caller, so a canceled read still answers TIMEOUT. A
      // release failure is suppressed into it.
      RuntimeException translated = Sql.translate(error);
      try {
        release(connection);
      } catch (RuntimeException | Error releaseError) {
        translated.addSuppressed(releaseError);
      }
      throw translated;
    } catch (RuntimeException | Error error) {
      // An Error, such as OutOfMemoryError, gives the connection back too (SM-1948).
      try {
        release(connection);
      } catch (RuntimeException | Error releaseError) {
        error.addSuppressed(releaseError);
      }
      throw error;
    }
    release(connection);
    return result;
  }

  /**
   * Work on one connection inside a read-only transaction with a transaction-local {@code
   * statement_timeout}.
   *
   * <p>PostgreSQL arms the statement timer when a statement starts, so the bound must be set before
   * the read and not inside it. The transaction always rolls back, which ends the setting, and the
   * connection goes back in autocommit. A read that PostgreSQL cancels answers the {@code TIMEOUT}
   * RPC error, as the TypeScript host does.
   *
   * <p>The host owns the transaction only when pgjdbc reports an idle connection in autocommit (see
   * {@link #ownable}). On each other connection a {@code BEGIN} can start no new transaction, and a
   * local setting would stay in the caller's transaction, so the read runs directly with no bound.
   */
  private <T extends @Nullable Object> T withReadConnection(ConnectionWork<T> work) {
    try {
      return withConnection(
          connection -> {
            if (!ownable(connection)) {
              return work.apply(connection);
            }
            connection.setAutoCommit(false);
            T result;
            try {
              try (var statement = connection.createStatement()) {
                statement.execute(READ_ONLY);
              }
              try (PreparedStatement bound = connection.prepareStatement(STATEMENT_TIMEOUT)) {
                bound.setString(1, statementTimeoutMs);
                bound.execute();
              }
              result = work.apply(connection);
            } catch (SQLException | RuntimeException | Error error) {
              // The original failure reaches the caller. A cleanup failure is suppressed into it
              // (SM-1948), and the connection still goes back through withConnection.
              cleanUp(error, connection::rollback);
              cleanUp(error, () -> connection.setAutoCommit(true));
              throw error;
            }
            // After a read that succeeded, each cleanup step still runs. The first cleanup failure
            // reaches the caller, and a later one is suppressed into it (SM-2015).
            Throwable kept = cleanUp(null, connection::rollback);
            kept = cleanUp(kept, () -> connection.setAutoCommit(true));
            if (kept != null) {
              throw rethrow(kept);
            }
            return result;
          });
    } catch (RuntimeException error) {
      // A caller transaction can carry a statement_timeout of its own, so its cancel answers
      // TIMEOUT too.
      if (canceled(error)) {
        throw readTimeout(error);
      }
      throw error;
    }
  }

  /**
   * Whether the host can own the transaction of a read on {@code connection}: the connection is in
   * autocommit, and pgjdbc reports no open transaction. A raw {@code BEGIN} opens a transaction in
   * autocommit too, and a connection that pgjdbc does not wrap cannot report its state, so each
   * other connection reads directly.
   */
  private static boolean ownable(Connection connection) throws SQLException {
    return connection.getAutoCommit()
        && connection.isWrapperFor(BaseConnection.class)
        && connection.unwrap(BaseConnection.class).getTransactionState() == TransactionState.IDLE;
  }

  /** One cleanup step of an owned read. */
  @FunctionalInterface
  private interface Cleanup {
    void run() throws SQLException;
  }

  /**
   * Runs {@code step} and returns the failure to keep. After a {@code failure}, a failure of the
   * step is suppressed into it, and {@code failure} stays the one to keep. Without one, the failure
   * of the step becomes the one to keep. The caller throws it after the last step, so each step
   * runs.
   */
  private static @Nullable Throwable cleanUp(@Nullable Throwable failure, Cleanup step) {
    try {
      step.run();
    } catch (SQLException | RuntimeException | Error cleanup) {
      if (failure == null) {
        return cleanup;
      }
      failure.addSuppressed(cleanup);
    }
    return failure;
  }

  /**
   * Throws {@code failure}, which a {@link Cleanup} step threw, with its own type. The return type
   * lets a caller write {@code throw rethrow(failure)}.
   */
  private static RuntimeException rethrow(Throwable failure) throws SQLException {
    if (failure instanceof SQLException sql) {
      throw sql;
    }
    if (failure instanceof RuntimeException runtime) {
      throw runtime;
    }
    if (failure instanceof Error error) {
      throw error;
    }
    throw new IllegalStateException("A cleanup step threw an unexpected throwable", failure);
  }

  private static boolean canceled(Throwable error) {
    for (Throwable cause = error; cause != null; cause = cause.getCause()) {
      if (cause instanceof SQLException sql && QUERY_CANCELED.equals(sql.getSQLState())) {
        return true;
      }
    }
    return false;
  }

  private static DashboardRpcException readTimeout(Throwable cause) {
    DashboardRpcException timeout =
        new DashboardRpcException(408, "TIMEOUT", "This read exceeded its time bound");
    timeout.initCause(cause);
    return timeout;
  }

  private void release(Connection connection) {
    try {
      connections.release(connection, false);
    } catch (SQLException error) {
      throw Sql.translate(error);
    }
  }

  /**
   * The {@code queue_health_v1} snapshot, shared for three seconds.
   *
   * <p>One dashboard page reads it from several procedures, and each accepts it as its {@code
   * health} input, so the page pays for one pass over live queue state. The lock serializes
   * concurrent misses, and a failed read is never cached.
   */
  private Map<String, @Nullable Object> queueHealth() {
    healthLock.lock();
    try {
      Map<String, @Nullable Object> cached = health;
      if (cached != null && healthExpiresAt - System.nanoTime() > 0) {
        return cached;
      }
      Map<String, @Nullable Object> snapshot =
          withReadConnection(connection -> queue.health(connection).snapshot());
      health = snapshot;
      healthExpiresAt = System.nanoTime() + QUEUE_HEALTH_TTL_NANOS;
      return snapshot;
    } finally {
      healthLock.unlock();
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Values

  private static Object found(@Nullable Object value, String message) {
    if (value == null) {
      throw DashboardRpcException.notFound(message);
    }
    return value;
  }

  private static AdminAudit audit(Map<String, ? extends @Nullable Object> input, String actor) {
    Map<String, @Nullable Object> audit = object(input, "audit");
    return new AdminAudit(actor, text(audit, "reason"), text(audit, "requestId"));
  }

  private static Map<String, @Nullable Object> redriveResult(RedriveResult result) {
    Map<String, @Nullable Object> document = new LinkedHashMap<>();
    document.put("status", result.status().name().toLowerCase(Locale.ROOT));
    document.put("sourceTaskId", result.sourceTaskId().toString());
    UUID target = result.targetTaskId();
    document.put("targetTaskId", target == null ? null : target.toString());
    document.put("sourceState", lower(result.sourceState()));
    document.put("targetState", lower(result.targetState()));
    document.put("requestedAt", iso(result.requestedAt()));
    return document;
  }

  private static @Nullable String lower(@Nullable Enum<?> value) {
    return value == null ? null : value.name().toLowerCase(Locale.ROOT);
  }

  private static @Nullable String iso(@Nullable Instant instant) {
    return instant == null ? null : ISO.format(instant);
  }

  /**
   * The queues page with its capability flags. This host provides every queue mutation, so writable
   * mode alone sets the flags.
   */
  private Map<String, @Nullable Object> queues() {
    Map<String, @Nullable Object> page = Json.object(result(SqlCatalogue.DASHBOARD_QUEUES_V1));
    if (page == null) {
      throw new WorkhorseException("dashboard_queues_v1 did not return an object");
    }
    Map<String, @Nullable Object> copy = new LinkedHashMap<>(page);
    copy.put("canPause", !readOnly);
    copy.put("canPurge", !readOnly);
    copy.put("canSetTier", !readOnly);
    copy.put("canSetHistory", !readOnly);
    return copy;
  }

  private static Map<String, @Nullable Object> with(
      Map<String, ? extends @Nullable Object> input, String name, Object value) {
    Map<String, @Nullable Object> copy = new LinkedHashMap<>(input);
    copy.put(name, value);
    return copy;
  }

  private static Map<String, @Nullable Object> object(
      Map<String, ? extends @Nullable Object> input, String name) {
    Map<String, @Nullable Object> value = Json.object(input.get(name));
    if (value == null) {
      throw new IllegalArgumentException(name + " must be an object");
    }
    return value;
  }

  private static List<?> list(Map<String, ? extends @Nullable Object> input, String name) {
    if (!(input.get(name) instanceof List<?> value)) {
      throw new IllegalArgumentException(name + " must be an array");
    }
    return value;
  }

  private static String text(Map<String, ? extends @Nullable Object> input, String name) {
    if (!(input.get(name) instanceof String value)) {
      throw new IllegalArgumentException(name + " must be a string");
    }
    return value;
  }

  private static boolean bool(Map<String, ? extends @Nullable Object> input, String name) {
    if (!(input.get(name) instanceof Boolean value)) {
      throw new IllegalArgumentException(name + " must be a boolean");
    }
    return value;
  }

  private static @Nullable Boolean optionalBool(
      Map<String, ? extends @Nullable Object> input, String name) {
    return input.get(name) == null ? null : bool(input, name);
  }

  /** The text form of a scalar input for a {@code text}-bound parameter, or {@code null}. */
  private static @Nullable String textOf(@Nullable Object value) {
    return value == null ? null : value instanceof String text ? text : Json.write(value);
  }

  private static String snake(String name) {
    StringBuilder out = new StringBuilder(name.length() + 8);
    for (int index = 0; index < name.length(); index++) {
      char character = name.charAt(index);
      if (character >= 'A' && character <= 'Z') {
        out.append('_').append(Character.toLowerCase(character));
      } else {
        out.append(character);
      }
    }
    return out.toString();
  }

  private static Map<String, @Nullable Object> orderedMap(@Nullable Object... entries) {
    Map<String, @Nullable Object> map = new LinkedHashMap<>();
    for (int index = 0; index < entries.length; index += 2) {
      map.put((String) Objects.requireNonNull(entries[index]), entries[index + 1]);
    }
    return map;
  }
}
