package run.workhorse;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Proxy;
import java.sql.Connection;
import javax.sql.DataSource;
import org.jspecify.annotations.Nullable;

/**
 * A stand-in for a worker of an earlier release, whose claims name no task types. A worker of this
 * release does not claim a type without a handler (SM-2085), so a test of the release path of a
 * task without a handler gives the worker this data source.
 */
final class UnfilteredClaims {
  private static final String FILTERED = ", ?::text[])";
  private static final String UNFILTERED = ", CASE WHEN ?::text[] IS NULL THEN NULL::text[] END)";

  private UnfilteredClaims() {}

  /**
   * A data source whose {@code claim_many_v2} statements ignore the task types that the worker
   * binds, so each claim takes every type, as a claim before SM-2085 did. The statement keeps its
   * parameter count.
   */
  static DataSource withoutTaskTypeFilter(DataSource dataSource) {
    return (DataSource)
        Proxy.newProxyInstance(
            DataSource.class.getClassLoader(),
            new Class<?>[] {DataSource.class},
            (proxy, method, arguments) -> {
              @Nullable Object result = invoke(method, dataSource, arguments);
              if (!method.getName().equals("getConnection")) {
                return result;
              }
              Connection connection = (Connection) java.util.Objects.requireNonNull(result);
              return Proxy.newProxyInstance(
                  Connection.class.getClassLoader(),
                  new Class<?>[] {Connection.class},
                  (inner, call, values) -> {
                    if (call.getName().equals("prepareStatement")
                        && values != null
                        && String.valueOf(values[0]).contains("workhorse.claim_many_v2(")) {
                      values[0] = unfiltered(String.valueOf(values[0]));
                    }
                    return invoke(call, connection, values);
                  });
            });
  }

  private static String unfiltered(String sql) {
    if (!sql.endsWith(FILTERED)) {
      throw new IllegalStateException("the claim does not bind its task types last: " + sql);
    }
    return sql.substring(0, sql.length() - FILTERED.length()) + UNFILTERED;
  }

  private static @Nullable Object invoke(
      java.lang.reflect.Method method, Object target, @Nullable Object @Nullable [] arguments)
      throws Throwable {
    try {
      return method.invoke(target, arguments);
    } catch (InvocationTargetException error) {
      throw error.getCause();
    }
  }
}
