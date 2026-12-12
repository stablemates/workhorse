package run.workhorse;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import com.zaxxer.hikari.HikariDataSource;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.SQLException;
import java.time.Duration;
import java.util.List;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Timeout;
import org.junit.jupiter.api.extension.ExtendWith;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.postgresql.core.BaseConnection;
import org.postgresql.core.TransactionState;
import run.workhorse.testing.RecordingOpenTelemetry;
import run.workhorse.testing.ScratchDataSource;
import run.workhorse.testing.ScratchDatabase;

@ExtendWith(ScratchDatabase.class)
@Timeout(45)
class CheckpointPermitConnectionDatabaseTest {
  private final ConnectionSource source = ConnectionSource.of(new ScratchDataSource(true));
  private final Queue queue = new Queue(source);
  private final Admin admin = new Admin(source);
  private final String name = "permit-" + UUID.randomUUID();
  private final AtomicInteger operations = new AtomicInteger();

  private static final class Pool extends HikariDataSource {
    private static final ThreadLocal<Connection> NEXT = new ThreadLocal<>();

    Pool(boolean autoCommit) {
      setDataSource(new ScratchDataSource(true));
      setMaximumPoolSize(2);
      setMinimumIdle(0);
      setAutoCommit(autoCommit);
      setConnectionTimeout(5000);
    }

    @Override
    public Connection getConnection() throws SQLException {
      Connection special = NEXT.get();
      if (special == null) {
        return super.getConnection();
      }
      NEXT.remove();
      return special;
    }
  }

  private UUID run(Pool pool, RecordingOpenTelemetry recording, Handler<Object> handler) {
    queue.syncBudgets(
        "test",
        List.of(new BudgetDefinition("provider", null, RateLimit.every(Duration.ofDays(1)))));
    UUID id = queue.enqueue("charge", null, EnqueueOptions.builder().queue(name).build()).taskId();
    Worker worker =
        Worker.builder(pool)
            .queues(name)
            .pollingOnly(true)
            .disableRegistry(true)
            .telemetry(WorkhorseTelemetry.of(recording.sdk()))
            .handle("charge", Object.class, handler)
            .build();
    assertTrue(worker.runOnce());
    return id;
  }

  private static int charges() throws SQLException {
    try (var observer = ScratchDatabase.connect();
        var statement = observer.createStatement();
        var result =
            statement.executeQuery(
                "SELECT count(*) FROM workhorse.budget_bucket WHERE budget_name = 'provider' AND tokens = 0")) {
      result.next();
      return result.getInt(1);
    }
  }

  @ParameterizedTest
  @ValueSource(booleans = {true, false})
  void commitsBeforeCallbackAndRestoresAnIdleCheckout(boolean autoCommit) throws Exception {
    try (var pool = new Pool(autoCommit);
        var recording = new RecordingOpenTelemetry()) {
      UUID id =
          run(
              pool,
              recording,
              (context, payload) ->
                  context.checkpoint(
                      "send",
                      Integer.class,
                      null,
                      new CheckpointPermit("provider"),
                      () -> {
                        assertEquals(1, charges());
                        try (var borrowed = pool.getConnection()) {
                          assertEquals(autoCommit, borrowed.getAutoCommit());
                          assertEquals(TransactionState.IDLE, state(borrowed));
                          if (autoCommit) {
                            execute(borrowed, "ROLLBACK");
                          } else {
                            borrowed.rollback();
                          }
                        }
                        assertEquals(1, charges());
                        return operations.incrementAndGet();
                      }));
      assertEquals(1, operations.get());
      assertTrue(admin.getCheckpoint(id, "send").isPresent());
      assertEquals(1, recording.logs("workhorse.task.checkpoint_permit").size());
      assertEquals(1, recording.logs("workhorse.task.checkpoint_saved").size());
    }
  }

  private static TransactionState state(Connection connection) throws SQLException {
    return connection.unwrap(BaseConnection.class).getTransactionState();
  }

  private static void execute(Connection connection, String sql) throws SQLException {
    try (var statement = connection.createStatement()) {
      statement.execute(sql);
    }
  }

  enum Fault {
    LEAKED,
    FAILED,
    BOUND,
    OPAQUE,
    DURING
  }

  private UUID contaminate(Pool pool, Connection caller, Fault fault) throws SQLException {
    if (fault == Fault.LEAKED || fault == Fault.FAILED) {
      try (var borrower = pool.getConnection()) {
        execute(borrower, "BEGIN");
        UUID marker = queue.enqueue(borrower, "unrelated", null).taskId();
        if (fault == Fault.FAILED) {
          assertThrows(SQLException.class, () -> execute(borrower, "SELECT 1 / 0"));
        }
        assertTrue(borrower.getAutoCommit());
        assertEquals(
            fault == Fault.LEAKED ? TransactionState.OPEN : TransactionState.FAILED,
            state(borrower));
        return marker;
      }
    }
    Connection connection = fault == Fault.BOUND ? caller : pool.getConnection();
    Pool.NEXT.set(
        (Connection)
            Proxy.newProxyInstance(
                Connection.class.getClassLoader(),
                new Class<?>[] {Connection.class},
                (proxy, method, arguments) -> {
                  if (fault == Fault.BOUND && method.getName().equals("close")) {
                    return null;
                  }
                  if (fault == Fault.OPAQUE) {
                    if (method.getName().equals("isWrapperFor")) {
                      return false;
                    }
                    if (method.getName().equals("unwrap")) {
                      throw new SQLException("driver not exposed");
                    }
                  }
                  if (fault == Fault.DURING && method.getName().equals("prepareStatement")) {
                    execute(connection, "BEGIN");
                  }
                  try {
                    return method.invoke(connection, arguments);
                  } catch (InvocationTargetException error) {
                    throw error.getCause();
                  }
                }));
    return queue.enqueue(caller, "unrelated", null).taskId();
  }

  @ParameterizedTest
  @CsvSource({
    "BOUND,tier",
    "BOUND,decision",
    "BOUND,save",
    "LEAKED,decision",
    "LEAKED,save",
    "FAILED,decision",
    "OPAQUE,decision",
    "DURING,decision",
    "DURING,save"
  })
  void refusesUnconfirmedResults(Fault fault, String phase) throws Exception {
    boolean save = phase.equals("save");
    try (var pool = new Pool(true);
        var caller = ScratchDatabase.connect();
        var recording = new RecordingOpenTelemetry()) {
      caller.setAutoCommit(false);
      var marker = new AtomicReference<@Nullable UUID>();
      var refused = new AtomicReference<@Nullable DatabaseException>();
      UUID id =
          run(
              pool,
              recording,
              (context, payload) -> {
                if (!phase.equals("tier")) {
                  context.setProgress("ready");
                }
                if (!save) {
                  marker.set(contaminate(pool, caller, fault));
                }
                try {
                  return context.checkpoint(
                      "send",
                      Integer.class,
                      null,
                      new CheckpointPermit("provider"),
                      () -> {
                        if (save) {
                          marker.set(contaminate(pool, caller, fault));
                        }
                        return operations.incrementAndGet();
                      });
                } catch (DatabaseException error) {
                  refused.set(error);
                  throw error;
                } finally {
                  try (var reused = pool.getConnection()) {
                    assertEquals(TransactionState.IDLE, state(reused));
                  }
                }
              });
      assertNotNull(refused.get());
      assertEquals(save ? 1 : 0, operations.get());
      assertEquals(save ? 1 : 0, recording.logs("workhorse.task.checkpoint_permit").size());
      assertTrue(recording.logs("workhorse.task.checkpoint_saved").isEmpty());
      assertEquals(save ? 1 : 0, charges());
      assertTrue(admin.getCheckpoint(id, "send").isEmpty());
      assertEquals(TaskState.SCHEDULED, admin.getTask(id).orElseThrow().state());
      UUID unrelated = Objects.requireNonNull(marker.get());
      if (fault == Fault.BOUND) {
        assertFalse(caller.getAutoCommit());
        assertEquals(TransactionState.OPEN, state(caller));
        assertTrue(admin.getTask(caller, unrelated).isPresent());
        caller.rollback();
      }
      assertTrue(admin.getTask(unrelated).isEmpty());
    }
  }
}
