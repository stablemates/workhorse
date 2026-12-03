package run.workhorse.spring;

import static org.assertj.core.api.Assertions.assertThat;

import java.io.PrintWriter;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import java.sql.SQLException;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.logging.Logger;
import javax.sql.DataSource;
import org.junit.jupiter.api.Test;

/**
 * A connection that the pool closed during a call cannot turn autocommit off again. The release
 * still gives it back, so the pool discards it, and the failure of the call stays visible.
 */
class TransactionAwareConnectionSourceReleaseTest {
  // The proxy stands in for one connection object, so its equals is identity.
  @SuppressWarnings("ReferenceEquality")
  @Test
  void releasesAClosedConnectionWithoutAnAutocommitReset() throws SQLException {
    AtomicInteger closes = new AtomicInteger();
    boolean[] closed = {false};
    Connection connection =
        (Connection)
            Proxy.newProxyInstance(
                Connection.class.getClassLoader(),
                new Class<?>[] {Connection.class},
                (proxy, method, arguments) ->
                    switch (method.getName()) {
                      case "getAutoCommit" -> false;
                      case "setAutoCommit" -> {
                        if (closed[0]) {
                          throw new SQLException("This connection has been closed.", "08003");
                        }
                        yield null;
                      }
                      case "isClosed" -> closed[0];
                      case "close" -> {
                        closes.incrementAndGet();
                        yield null;
                      }
                      case "hashCode" -> System.identityHashCode(proxy);
                      case "equals" -> proxy == arguments[0];
                      default -> throw new UnsupportedOperationException(method.getName());
                    });
    TransactionAwareConnectionSource source =
        new TransactionAwareConnectionSource(new OneConnection(connection));

    Connection acquired = source.acquire();
    closed[0] = true;
    source.release(acquired, false);

    assertThat(closes.get()).isEqualTo(1);
  }

  /** A data source that gives one connection. */
  private record OneConnection(Connection connection) implements DataSource {
    @Override
    public Connection getConnection() {
      return connection;
    }

    @Override
    public Connection getConnection(String username, String password) {
      return connection;
    }

    @Override
    public PrintWriter getLogWriter() {
      throw new UnsupportedOperationException();
    }

    @Override
    public void setLogWriter(PrintWriter out) {
      throw new UnsupportedOperationException();
    }

    @Override
    public void setLoginTimeout(int seconds) {
      throw new UnsupportedOperationException();
    }

    @Override
    public int getLoginTimeout() {
      throw new UnsupportedOperationException();
    }

    @Override
    public Logger getParentLogger() {
      throw new UnsupportedOperationException();
    }

    @Override
    public <T> T unwrap(Class<T> type) throws SQLException {
      throw new SQLException("not a wrapper");
    }

    @Override
    public boolean isWrapperFor(Class<?> type) {
      return false;
    }
  }
}
