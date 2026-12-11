package run.workhorse.dashboard;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.math.BigInteger;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicReference;
import org.jspecify.annotations.Nullable;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import run.workhorse.ConnectionSource;
import run.workhorse.internal.Json;
import run.workhorse.testing.ScratchDataSource;
import run.workhorse.testing.ScratchDatabase;

/**
 * The request checks of the reference router that the request schemas cannot state, and the other
 * answers of the host that must match the TypeScript host.
 */
@ExtendWith(ScratchDatabase.class)
class DashboardInputChecksTest {
  private static final String RPC = "/workhorse/rpc/dashboard/";
  private static final String AUDIT =
      "\"audit\":{\"actor\":\"a\",\"reason\":\"r\",\"requestId\":\"req-1\"}";

  private final ConnectionSource source = ConnectionSource.of(new ScratchDataSource(true));

  private TestServer server() throws Exception {
    return new TestServer(
        "",
        Dashboard.builder(source, request -> DashboardAuthorization.principal("operator")).build());
  }

  /** The body of a 400 answer. */
  private static String refusal(TestServer.Response response) {
    assertEquals(400, response.status(), response.text());
    return response.text();
  }

  @Test
  void namesPostInTheAllowHeaderOfA405Answer() throws Exception {
    try (TestServer server = server()) {
      TestServer.Response refused = server.get(RPC + "meta");
      assertEquals(405, refused.status());
      assertEquals("POST", refused.header("Allow"));
      assertTrue(refused.text().contains("\"code\":\"METHOD_NOT_SUPPORTED\""), refused.text());
    }
  }

  @Test
  void refusesAnEventRangeWithOneEndpointOrAnEndBeforeTheStart() throws Exception {
    try (TestServer server = server()) {
      String onlyStart =
          refusal(
              server.post(RPC + "events", "{\"json\":{\"rangeStart\":\"2026-01-01T00:00:00Z\"}}"));
      assertTrue(onlyStart.contains("\"path\":[\"rangeEnd\"]"), onlyStart);
      assertTrue(onlyStart.contains("rangeStart and rangeEnd must be supplied together"));

      String onlyEnd =
          refusal(
              server.post(RPC + "events", "{\"json\":{\"rangeEnd\":\"2026-01-01T00:00:00Z\"}}"));
      assertTrue(onlyEnd.contains("\"path\":[\"rangeStart\"]"), onlyEnd);

      // The fourth fraction digit is below the millisecond that JavaScript keeps, so the two
      // endpoints are equal.
      String equal =
          refusal(
              server.post(
                  RPC + "events",
                  "{\"json\":{\"rangeStart\":\"2026-01-01T00:00:00.1234Z\","
                      + "\"rangeEnd\":\"2026-01-01T00:00:00.1239Z\"}}"));
      assertTrue(equal.contains("rangeEnd must be later than rangeStart"), equal);

      TestServer.Response ordered =
          server.post(
              RPC + "events",
              "{\"json\":{\"rangeStart\":\"2026-01-01T00:00:00Z\","
                  + "\"rangeEnd\":\"2026-01-01T00:00:00.5Z\"}}");
      assertEquals(200, ordered.status(), ordered.text());
    }
  }

  @Test
  void refusesAPolicyDefinitionWithNoSetting() throws Exception {
    try (TestServer server = server()) {
      for (String procedure : List.of("overrideMaintenancePolicy", "overrideRetentionPolicy")) {
        for (String definition : List.of("{}", "{\"undeclared\":1}")) {
          String refused =
              refusal(
                  server.post(
                      RPC + procedure,
                      "{\"json\":{\"definition\":" + definition + "," + AUDIT + "}}"));
          assertTrue(refused.contains("At least one setting is required"), procedure + refused);
          assertTrue(refused.contains("\"path\":[\"definition\"]"), refused);
        }
      }
      String preview =
          refusal(server.post(RPC + "previewRetentionPolicy", "{\"json\":{\"definition\":{}}}"));
      assertTrue(preview.contains("At least one setting is required"), preview);
    }
  }

  @Test
  void refusesARollupIntervalBetweenZeroAndOneSecond() throws Exception {
    try (TestServer server = server()) {
      for (long interval : List.of(1L, 999L)) {
        String refused =
            refusal(
                server.post(
                    RPC + "overrideMaintenancePolicy",
                    "{\"json\":{\"definition\":{\"statisticsRollupIntervalMs\":"
                        + interval
                        + "},"
                        + AUDIT
                        + "}}"));
        assertTrue(refused.contains("Use 0 to opt out or at least 1000"), refused);
        assertTrue(
            refused.contains("\"path\":[\"definition\",\"statisticsRollupIntervalMs\"]"), refused);
      }
    }
  }

  @Test
  void refusesARequiredStringOfWhiteSpaceOnly() throws Exception {
    try (TestServer server = server()) {
      for (String blank : List.of(" ", "\\t\\n", "\\u00a0", "\\u3000")) {
        refusal(
            server.post(
                RPC + "setQueuePaused",
                "{\"json\":{\"queue\":\"" + blank + "\",\"paused\":true," + AUDIT + "}}"));
        refusal(
            server.post(
                RPC + "setQueuePaused",
                "{\"json\":{\"queue\":\"q\",\"paused\":true,"
                    + "\"audit\":{\"actor\":\"a\",\"reason\":\""
                    + blank
                    + "\",\"requestId\":\"req-1\"}}}"));
        refusal(server.post(RPC + "tasks", "{\"json\":{\"queue\":\"" + blank + "\"}}"));
      }
    }
  }

  /**
   * {@code JSON.parse} in the TypeScript host reads a number past the double range as infinity. So
   * each host refuses it in each field, also in free JSON and in an undeclared field (ADR 0132).
   * The integer {@code 2^1024 - 2^970} is the midpoint between the largest double and {@code
   * 2^1024}, and it rounds to infinity.
   */
  @Test
  void refusesANumberPastTheDoubleRangeInEachField() throws Exception {
    BigInteger overflow = BigInteger.TWO.pow(1024).subtract(BigInteger.TWO.pow(970));
    String common =
        "\"id\":\"00000000-0000-0000-0000-000000000000\",\"name\":\"n\","
            + "\"idempotencyKey\":\"k\",\"audit\":{\"actor\":\"a\",\"reason\":\"r\","
            + "\"requestId\":\"q\"},";
    try (TestServer server = server()) {
      for (String request :
          List.of(
              RPC + "signalTask {" + common + "\"payload\":{\"count\":" + overflow + "}}",
              RPC
                  + "signalTask {"
                  + common
                  + "\"payload\":{\"list\":[1,{\"n\":-"
                  + overflow
                  + "}]}}",
              RPC + "completeHumanWait {" + common + "\"result\":" + overflow + "}",
              RPC + "tasks {\"queue\":\"q\",\"undeclared\":" + overflow + "}")) {
        int split = request.indexOf(' ');
        TestServer.Response answer =
            server.post(
                request.substring(0, split), "{\"json\":" + request.substring(split + 1) + "}");
        assertEquals(400, answer.status(), answer.text());
        assertTrue(
            answer.text().contains("request body has a number past the double range"),
            answer.text());
      }
      // The largest integer below the midpoint reads as the largest double. The request passes the
      // checks and reaches the procedure, which finds no task.
      TestServer.Response kept =
          server.post(
              RPC + "signalTask",
              "{\"json\":{"
                  + common
                  + "\"payload\":{\"count\":"
                  + overflow.subtract(BigInteger.ONE)
                  + "}}}");
      assertEquals(404, kept.status(), kept.text());
    }
  }

  /**
   * The host writes each double with the digits of {@code JSON.stringify}. {@code Double.toString}
   * writes {@code 4.9E-324}, and PostgreSQL would store another decimal than the other hosts.
   */
  @Test
  void writesEachDoubleWithTheDigitsOfJsonStringify() {
    Object input =
        Json.parse("{\"payload\":{\"m\":2.5e-324,\"n\":[1e-323,1.5e-323,0.1,1e23,-0.0,7]}}");

    assertEquals(
        "{\"payload\":{\"m\":5E-324,\"n\":[1E-323,1.5E-323,0.1,1.0E23,0.0,7]}}",
        Json.write(Validator.withScriptDigits(input)));
  }

  /**
   * A declared number reads as its double. {@code JSON.stringify} writes an integral double as an
   * integer, and a SQL function can read the field as an integer, so the host sends a {@code Long}.
   */
  @Test
  void sendsADeclaredIntegralNumberAsAnInteger() {
    Object input = Json.parse("{\"page\":1.0,\"pageSize\":0.5e2,\"priority\":-0.0}");

    Validator.validate("tasks", input);
    Map<String, @Nullable Object> declared =
        Objects.requireNonNull(Json.object(Validator.declaredOnly("tasks", input)));
    assertEquals(1L, declared.get("page"));
    assertEquals(50L, declared.get("pageSize"));
    assertEquals(0L, declared.get("priority"));
    assertThrows(
        Validator.InputValidationException.class,
        () -> Validator.validate("tasks", Json.parse("{\"page\":1.5}")));
  }

  /** statsExport reads windowDays and pairLimit as doubles, as JSON.parse does. */
  @Test
  void readsTheTwoStatsExportNumbersAsDoubles() {
    Map<String, @Nullable Object> query =
        Backend.statsExportQuery(
            Objects.requireNonNull(
                Json.object(
                    Json.parse(
                        "{\"windowDays\":2,\"pairLimit\":-0.0,\"grain\":\"day\","
                            + "\"includeErrorMessages\":true}"))));
    assertEquals(
        "{\"windowDays\":2.0,\"pairLimit\":0.0,\"grain\":\"day\",\"includeErrorMessages\":true}",
        Json.write(query));
    DashboardRpcException refused =
        assertThrows(
            DashboardRpcException.class,
            () ->
                Backend.statsExportQuery(
                    Objects.requireNonNull(
                        Json.object(Json.parse("{\"windowDays\":1" + "0".repeat(309) + "}")))));
    assertEquals(400, refused.status());
    assertEquals("BAD_REQUEST", refused.code());
  }

  @Test
  void refusesARequestThatNestsDeeperThanTheBound() throws Exception {
    try (TestServer server = server()) {
      String deep = "[".repeat(300) + "]".repeat(300);
      String refused =
          refusal(
              server.post(
                  RPC + "signalTask",
                  "{\"json\":{\"id\":\"00000000-0000-0000-0000-000000000000\",\"name\":\"n\","
                      + "\"payload\":"
                      + deep
                      + ",\"idempotencyKey\":\"k\","
                      + AUDIT
                      + "}}"));
      assertTrue(refused.contains("nests deeper than 256 levels"), refused);
    }
  }

  /**
   * A payload at the depth bound passes the parse, the check, the key filter, and the write on a
   * small stack. The check and the filter stop at a free JSON schema, so the depth of the payload
   * adds no recursion to them.
   */
  @Test
  void checksADeepFreeJsonPayloadOnASmallStack() throws Exception {
    StringBuilder text =
        new StringBuilder("{\"json\":{\"id\":\"00000000-0000-0000-0000-000000000000\",");
    text.append("\"name\":\"n\",\"idempotencyKey\":\" \",");
    text.append("\"audit\":{\"actor\":\"a\",\"reason\":\"r\",\"requestId\":\"q\"},");
    text.append("\"payload\":");
    // The payload starts at depth 2, so 127 objects and 127 arrays reach depth 256.
    for (int level = 0; level < 127; level++) {
      text.append("{\"k").append(level).append("\":[1,\"s\",null,true,");
    }
    text.append("0");
    text.append("]}".repeat(127));
    text.append("}}");
    AtomicReference<@Nullable Throwable> failure = new AtomicReference<>();
    AtomicReference<@Nullable String> written = new AtomicReference<>();
    Thread small =
        new Thread(
            null,
            () -> {
              try {
                Map<String, @Nullable Object> envelope =
                    Json.object(Json.parse(text.toString(), 1000, 256));
                Object input = Objects.requireNonNull(envelope).get("json");
                Validator.validate("signalTask", input);
                Map<String, @Nullable Object> declared =
                    Json.object(Validator.declaredOnly("signalTask", input));
                Object payload = Objects.requireNonNull(declared).get("payload");
                // The filter keeps a free JSON payload as it is and does not walk it.
                assertSame(Objects.requireNonNull(Json.object(input)).get("payload"), payload);
                written.set(Json.write(payload));
              } catch (Throwable error) {
                failure.set(error);
              }
            },
            "small-stack",
            256 * 1024);
    small.start();
    small.join();

    assertNull(failure.get());
    String payload = Objects.requireNonNull(written.get());
    assertTrue(payload.startsWith("{\"k0\":[1,\"s\",null,true,{\"k1\""), payload);
    assertTrue(
        assertThrows(IllegalArgumentException.class, () -> Json.parse("[" + text + "]", 1000, 256))
            .getMessage()
            .contains("nests deeper than 256 levels"));
  }

  @Test
  void keepsOnlyTheDeclaredKeysOfAnAnyOfObject() {
    Map<String, @Nullable Object> input =
        Map.of(
            "cursor",
            Map.of(
                "id",
                "00000000-0000-0000-0000-000000000000",
                "updatedAt",
                "2026-01-01T00:00:00.000000Z",
                "priority",
                1L,
                "extra",
                "dropped"),
            "pageSize",
            25L);

    Validator.validate("tasksCursor", input);
    Map<String, @Nullable Object> declared =
        Json.object(Validator.declaredOnly("tasksCursor", input));

    assertTrue(declared != null);
    assertEquals(
        Map.of(
            "id", "00000000-0000-0000-0000-000000000000",
            "updatedAt", "2026-01-01T00:00:00.000000Z",
            "priority", 1L),
        declared.get("cursor"));
    assertEquals(25L, declared.get("pageSize"));
  }

  @Test
  void givesTheSharedHealthSnapshotToTheSettingsAndSystemReads() throws Exception {
    Map<String, String> inputs = new ConcurrentHashMap<>();
    ConnectionSource recorded =
        new ConnectionSource() {
          @Override
          public Connection acquire() throws SQLException {
            return recording(source.acquire(), inputs);
          }

          @Override
          public void release(Connection connection, boolean transactional) throws SQLException {
            source.release(unwrapped(connection), transactional);
          }
        };
    Backend backend =
        new Backend(recorded, "test", List.of(), Map.of(), false, Duration.ofSeconds(15), false);

    backend.procedures().get("settings").call(Map.of(), "operator");
    backend.procedures().get("system").call(Map.of("window", "1h"), "operator");

    String settings = inputs.get("dashboard_settings_v1");
    String system = inputs.get("dashboard_system_v1");
    assertTrue(settings != null && settings.contains("\"health\":{"), "settings: " + settings);
    assertTrue(system != null && system.contains("\"health\":{"), "system: " + system);
    assertTrue(system.contains("\"window\":\"1h\""), system);
  }

  private static final Map<Connection, Connection> PHYSICAL = new ConcurrentHashMap<>();

  private static Connection unwrapped(Connection connection) {
    Connection physical = PHYSICAL.remove(connection);
    return physical == null ? connection : physical;
  }

  /** A connection that records the JSON input of each dashboard function it prepares. */
  private static Connection recording(Connection physical, Map<String, String> inputs) {
    Connection proxy =
        (Connection)
            Proxy.newProxyInstance(
                Connection.class.getClassLoader(),
                new Class<?>[] {Connection.class},
                (self, method, arguments) -> {
                  Object result = invoke(method, physical, arguments);
                  if (method.getName().equals("prepareStatement")
                      && String.valueOf(arguments[0]).contains("workhorse.dashboard_")) {
                    String sql = String.valueOf(arguments[0]);
                    String name =
                        sql.substring(
                            sql.indexOf("workhorse.") + "workhorse.".length(), sql.indexOf('('));
                    return statement((PreparedStatement) result, name, inputs);
                  }
                  return result;
                });
    PHYSICAL.put(proxy, physical);
    return proxy;
  }

  private static PreparedStatement statement(
      PreparedStatement statement, String name, Map<String, String> inputs) {
    return (PreparedStatement)
        Proxy.newProxyInstance(
            PreparedStatement.class.getClassLoader(),
            new Class<?>[] {PreparedStatement.class},
            (self, method, arguments) -> {
              if (method.getName().startsWith("set") && arguments.length >= 2) {
                inputs.put(name, String.valueOf(arguments[1]));
              }
              return invoke(method, statement, arguments);
            });
  }

  private static Object invoke(Method method, Object target, Object @Nullable [] arguments)
      throws Throwable {
    try {
      return method.invoke(target, arguments);
    } catch (InvocationTargetException error) {
      throw error.getCause();
    }
  }
}
