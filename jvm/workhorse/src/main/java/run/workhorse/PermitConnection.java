package run.workhorse;

import java.sql.Connection;
import java.sql.SQLException;
import org.postgresql.core.BaseConnection;
import org.postgresql.core.TransactionState;

/**
 * Checks a permit statement before the worker changes mode and before it accepts the result. A
 * transaction with autocommit off can belong to the caller. Leave it to the data source. In
 * autocommit a raw BEGIN can survive a pool checkout, so discard an unsafe session.
 */
record PermitConnection(Connection connection, BaseConnection driver, boolean restore)
    implements AutoCloseable {
  static PermitConnection open(Connection connection) throws SQLException {
    boolean autoCommit = connection.getAutoCommit();
    boolean canDiscard = autoCommit;
    try {
      if (!connection.isWrapperFor(BaseConnection.class)) {
        throw new SQLException("Checkpoint permits require a pgjdbc connection");
      }
      BaseConnection driver = connection.unwrap(BaseConnection.class);
      if (driver == null || driver.getTransactionState() != TransactionState.IDLE) {
        throw new SQLException("Checkpoint permits require an idle PostgreSQL connection");
      }
      if (!autoCommit) {
        canDiscard = true;
        connection.setAutoCommit(true);
      }
      PermitConnection permit = new PermitConnection(connection, driver, !autoCommit);
      permit.check();
      return permit;
    } catch (SQLException | RuntimeException | Error error) {
      if (canDiscard) {
        discard(connection, error);
      }
      throw error;
    }
  }

  private void check() throws SQLException {
    if (!connection.getAutoCommit()
        || !driver.getAutoCommit()
        || driver.getTransactionState() != TransactionState.IDLE) {
      throw new SQLException("Checkpoint permits require PostgreSQL autocommit");
    }
  }

  @Override
  public void close() throws SQLException {
    try {
      check();
      if (restore) {
        connection.setAutoCommit(false);
      }
    } catch (SQLException | RuntimeException | Error error) {
      discard(connection, error);
      throw error;
    }
  }

  private static void discard(Connection connection, Throwable error) {
    try {
      connection.abort(Runnable::run);
    } catch (SQLException | RuntimeException failure) {
      error.addSuppressed(failure);
    }
  }
}
