package run.workhorse.internal;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;
import org.junit.jupiter.api.Test;
import org.postgresql.PGConnection;

/**
 * A listener connection whose {@code UNLISTEN} fails still listens, so it must not go back to the
 * pool. A pool proxy can answer {@code unwrap(Connection.class)} with itself, as Apache DBCP does,
 * and its {@code close} keeps the physical connection. Thus the listener closes the PgJDBC
 * connection under the proxy.
 */
class ListenerUnlistenTest {
  @Test
  void closesThePhysicalConnectionUnderAPoolProxyWhenUnlistenFails() {
    List<String> physicalCalls = new CopyOnWriteArrayList<>();
    Object physical =
        Proxy.newProxyInstance(
            ListenerUnlistenTest.class.getClassLoader(),
            new Class<?>[] {Connection.class, PGConnection.class},
            (proxy, method, arguments) -> {
              physicalCalls.add(method.getName());
              return method.getName().equals("isClosed") ? false : null;
            });
    List<String> proxyCalls = new CopyOnWriteArrayList<>();
    Connection pooled =
        (Connection)
            Proxy.newProxyInstance(
                Connection.class.getClassLoader(),
                new Class<?>[] {Connection.class},
                (proxy, method, arguments) -> {
                  proxyCalls.add(method.getName());
                  return switch (method.getName()) {
                    case "isClosed" -> false;
                    case "createStatement" -> throw new SQLException("I/O error", "08006");
                    case "isWrapperFor" -> true;
                    // The receiver implements Connection, so it answers with itself.
                    case "unwrap" -> arguments[0] == PGConnection.class ? physical : proxy;
                    // A pool proxy gives the connection back on close, and keeps it open.
                    default -> null;
                  };
                });

    Listener.unlisten(pooled, false);

    assertEquals(List.of("close"), physicalCalls, "the physical connection was closed");
    assertTrue(proxyCalls.contains("abort"), "the proxy was aborted: " + proxyCalls);
  }

  @Test
  void keepsAConnectionWhoseUnlistenSucceeds() {
    List<String> calls = new CopyOnWriteArrayList<>();
    Object statement =
        Proxy.newProxyInstance(
            java.sql.Statement.class.getClassLoader(),
            new Class<?>[] {java.sql.Statement.class},
            (proxy, method, arguments) -> method.getName().equals("execute") ? false : null);
    Connection pooled =
        (Connection)
            Proxy.newProxyInstance(
                Connection.class.getClassLoader(),
                new Class<?>[] {Connection.class},
                (proxy, method, arguments) -> {
                  calls.add(method.getName());
                  return switch (method.getName()) {
                    case "isClosed" -> false;
                    case "createStatement" -> statement;
                    default -> null;
                  };
                });

    Listener.unlisten(pooled, true);

    assertEquals(List.of("isClosed", "createStatement", "setAutoCommit"), calls);
  }
}
