/**
 * Workhorse for Java: a durable task queue whose state lives in PostgreSQL.
 *
 * <p>The module exports the public packages only. {@code run.workhorse.internal} stays private to
 * the SDK.
 */
@SuppressWarnings("module")
module run.workhorse {
  exports run.workhorse;
  exports run.workhorse.dashboard;
  exports run.workhorse.internal.coroutines to
      run.workhorse.kotlin;

  requires transitive java.sql;
  requires transitive org.jspecify;
  requires org.postgresql.jdbc;
  requires static transitive jakarta.servlet;
  requires static io.opentelemetry.api;
  requires static io.opentelemetry.context;
}
