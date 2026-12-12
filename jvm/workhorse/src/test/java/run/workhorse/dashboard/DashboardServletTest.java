package run.workhorse.dashboard;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.charset.StandardCharsets;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.logging.Handler;
import java.util.logging.LogRecord;
import java.util.logging.Logger;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.postgresql.util.PSQLException;
import org.postgresql.util.PSQLState;
import run.workhorse.ConnectionSource;
import run.workhorse.Queue;
import run.workhorse.internal.Json;
import run.workhorse.testing.ScratchDataSource;
import run.workhorse.testing.ScratchDatabase;

/** The dashboard filter in an embedded Tomcat: mounting, authorization, and procedure calls. */
@ExtendWith(ScratchDatabase.class)
class DashboardServletTest {
  private final ConnectionSource source = ConnectionSource.of(new ScratchDataSource(true));

  private Dashboard.Builder builder(DashboardAuthorizer authorize) {
    return Dashboard.builder(source, authorize).environment("servlet-test");
  }

  private Dashboard.Builder builder() {
    return builder(request -> DashboardAuthorization.principal("operator"));
  }

  @Test
  void mountsUnderAPathPrefixAndPassesOtherRequestsThrough() throws Exception {
    Dashboard dashboard = builder().path("/ops/workhorse/").build();
    assertEquals("/ops/workhorse", dashboard.basePath());
    try (TestServer server = new TestServer("/app", dashboard)) {
      TestServer.Response root = server.get("/app/ops/workhorse");
      assertEquals(302, root.status());
      assertEquals("/app/ops/workhorse/tasks", root.header("Location"));
      assertEquals(302, server.get("/app/ops/workhorse/").status());

      TestServer.Response shell = server.get("/app/ops/workhorse/tasks/abc");
      assertEquals(200, shell.status());
      assertTrue(shell.header("Content-Type").startsWith("text/html"));
      assertEquals("no-store", shell.header("Cache-Control"));
      assertTrue(shell.text().contains("\"basePath\":\"/app/ops/workhorse\""), shell.text());
      assertTrue(shell.text().contains("\"rpcUrl\":\"/app/ops/workhorse/rpc\""));

      TestServer.Response meta =
          server.post("/app/ops/workhorse/rpc/dashboard/meta", "{\"json\":null}");
      assertEquals(200, meta.status(), meta.text());
      assertEquals("{\"json\":{\"environment\":\"servlet-test\"}}", meta.text());

      for (String outside :
          List.of("/app/elsewhere", "/app/ops/workhorsex", "/app/workhorse", "/app/ops")) {
        TestServer.Response passed = server.get(outside);
        assertEquals(200, passed.status(), outside);
        assertEquals("host", passed.text(), outside);
      }
    }
  }

  @Test
  void servesABundledAssetWithAnImmutableCachePolicy() throws Exception {
    String asset =
        Bundle.files().keySet().stream()
            .filter(name -> name.startsWith("app/assets/") && name.endsWith(".js"))
            .findFirst()
            .orElseThrow();
    try (TestServer server = new TestServer("", builder().build())) {
      TestServer.Response response = server.get("/workhorse/" + asset.substring("app/".length()));
      assertEquals(200, response.status());
      assertEquals("public, max-age=31536000, immutable", response.header("Cache-Control"));
      assertTrue(response.header("Content-Type").startsWith("text/javascript"));
      assertEquals(404, server.get("/workhorse/assets/missing.js").status());
    }
  }

  /** A host CORS policy with credentials would let a foreign page read these responses. */
  @Test
  void refusesAPageAnAssetOrAReadWhoseOriginNamesAnotherOrigin() throws Exception {
    String asset =
        Bundle.files().keySet().stream()
            .filter(name -> name.startsWith("app/assets/") && name.endsWith(".js"))
            .findFirst()
            .orElseThrow()
            .substring("app/".length());
    try (TestServer server = new TestServer("", builder().build())) {
      String host = "localhost:" + server.port;
      for (String origin : List.of("https://attacker.test", "null", "not a url", "")) {
        for (String path : List.of("/workhorse", "/workhorse/tasks", "/workhorse/" + asset)) {
          TestServer.Response response =
              server.request("GET", path, Map.of("Host", host, "Origin", origin), new byte[0]);
          assertEquals(403, response.status(), path + " " + origin);
          assertEquals("{\"error\":\"A same-origin request is required\"}", response.text());
        }
        TestServer.Response read =
            server.request(
                "POST",
                "/workhorse/rpc/dashboard/meta",
                Map.of("Host", host, "Origin", origin, "Content-Type", "application/json"),
                "{\"json\":null}".getBytes(StandardCharsets.UTF_8));
        assertEquals(403, read.status(), origin);
        assertEquals("{\"error\":\"A same-origin request is required\"}", read.text());
      }

      // Two Origin headers name no single origin, so a foreign second value cannot hide. The map
      // keys differ in case, so the request carries two header lines.
      Map<String, String> doubled =
          Map.of(
              "Host",
              host,
              "Origin",
              "http://" + host,
              "origin",
              "https://attacker.test",
              "Content-Type",
              "application/json");
      assertEquals(403, server.request("GET", "/workhorse/tasks", doubled, new byte[0]).status());
      for (String procedure : List.of("meta", "purgeQueue")) {
        TestServer.Response response =
            server.request(
                "POST",
                "/workhorse/rpc/dashboard/" + procedure,
                doubled,
                "{\"json\":null}".getBytes(StandardCharsets.UTF_8));
        assertEquals(403, response.status(), procedure);
      }

      // Letter case does not change an origin, but a path or a user does.
      Map<String, Integer> origins =
          Map.of(
              "http://" + host, 200,
              "http://" + host + "/", 403,
              "http://user@" + host, 403);
      for (Map.Entry<String, Integer> origin : origins.entrySet()) {
        Map<String, String> headers =
            Map.of("Host", host.toUpperCase(Locale.ROOT), "Origin", origin.getKey());
        assertEquals(
            origin.getValue(),
            server.request("GET", "/workhorse/tasks", headers, new byte[0]).status(),
            origin.getKey());
      }

      // A navigation sends no Origin, and a same-origin fetch names this origin.
      for (Map<String, String> headers :
          List.of(Map.of("Host", host), Map.of("Host", host, "Origin", "http://" + host))) {
        assertEquals(302, server.request("GET", "/workhorse", headers, new byte[0]).status());
        assertEquals(200, server.request("GET", "/workhorse/tasks", headers, new byte[0]).status());
        assertEquals(
            200, server.request("GET", "/workhorse/" + asset, headers, new byte[0]).status());
      }
      TestServer.Response meta = server.post("/workhorse/rpc/dashboard/meta", "{\"json\":null}");
      assertEquals(200, meta.status(), meta.text());
    }
  }

  @Test
  void refusesAHostOutsideAllowedHostsBeforeAuthorizing() throws Exception {
    AtomicInteger calls = new AtomicInteger();
    Dashboard dashboard =
        builder(
                request -> {
                  calls.incrementAndGet();
                  return DashboardAuthorization.allow();
                })
            .allowedHosts(List.of("Dashboard.test"))
            .build();
    try (TestServer server = new TestServer("", dashboard)) {
      TestServer.Response foreign =
          server.request("GET", "/workhorse/tasks", Map.of("Host", "evil.test"), new byte[0]);
      assertEquals(421, foreign.status());
      assertEquals("{\"error\":\"Misdirected Request\"}", foreign.text());
      assertEquals(0, calls.get());

      TestServer.Response allowed =
          server.request(
              "GET", "/workhorse/tasks", Map.of("Host", "DASHBOARD.test:80"), new byte[0]);
      assertEquals(200, allowed.status());
      assertEquals(1, calls.get());
    }
    for (String entry :
        List.of("user@dashboard.test", "dashboard.test/path", "dashboard.test:", "")) {
      assertThrows(
          IllegalArgumentException.class,
          () -> builder().allowedHosts(List.of(entry)).build(),
          entry);
    }
  }

  @Test
  void restrictsControlsToVerifiedAdminsOnWritableHosts() throws Exception {
    assertThrows(IllegalArgumentException.class, () -> builder().adminActors(List.of(" \t")));
    for (Dashboard.Builder options :
        List.of(
            builder(request -> DashboardAuthorization.allow())
                .auditActor("operator")
                .adminActors(List.of("operator")),
            builder().adminActors(List.of("operator")).readOnly(true),
            builder().adminActors(List.of()))) {
      Dashboard app =
          options
              .procedures(
                  Map.of(
                      "custom",
                      (input, actor) -> {
                        throw new AssertionError();
                      }))
              .enqueueTest(
                  (input, actor) -> {
                    throw new AssertionError();
                  })
              .build();
      try (TestServer server = new TestServer("", app)) {
        assertTrue(server.get("/workhorse/tasks").text().contains("\"demoTools\":false"));
        TestServer.Response denied = server.post("/workhorse/rpc/dashboard/enqueueTest", "{");
        assertEquals(403, denied.status());
        assertTrue(denied.text().contains("This dashboard is read-only"));
        TestServer.Response unknown = server.post("/workhorse/rpc/dashboard/custom", "{");
        assertEquals(404, unknown.status());
        assertTrue(unknown.text().contains("Procedure not found"));
      }
    }
  }

  @Test
  void answers401OnADenyAndUsesTheAuditActorOnlyForABareAllow() throws Exception {
    try (TestServer denied =
        new TestServer("", builder(r -> DashboardAuthorization.deny()).build())) {
      TestServer.Response response = denied.get("/workhorse/tasks");
      assertEquals(401, response.status());
      assertEquals("{\"error\":\"Unauthorized\"}", response.text());
    }
    Dashboard allowed =
        builder(request -> DashboardAuthorization.allow()).auditActor("ops-bot").build();
    try (TestServer server = new TestServer("", allowed)) {
      assertTrue(server.get("/workhorse/tasks").text().contains("\"auditActor\":\"ops-bot\""));
    }
    try (TestServer server = new TestServer("", builder().auditActor("ops-bot").build())) {
      assertTrue(server.get("/workhorse/tasks").text().contains("\"auditActor\":\"operator\""));
    }
  }

  // SM-1458: as in Ruby and Python, the authorizer can give a complete response.
  @Test
  void sendsTheAuthorizersResponseAsIsAndDoesNoOtherWork() throws Exception {
    ConnectionSource unreachable =
        new ConnectionSource() {
          @Override
          public Connection acquire() throws SQLException {
            throw new SQLException("the dashboard must not reach the database");
          }

          @Override
          public void release(Connection connection, boolean transactional) {}
        };
    Dashboard redirecting =
        Dashboard.builder(
                unreachable,
                request ->
                    DashboardAuthorization.response(
                        302, Map.of("Location", "/login?next=/workhorse"), new byte[0]))
            .build();
    try (TestServer server = new TestServer("", redirecting)) {
      for (String path :
          List.of("/workhorse", "/workhorse/tasks", "/workhorse/rpc/dashboard/meta")) {
        TestServer.Response response = server.get(path);
        assertEquals(302, response.status(), path);
        assertEquals("/login?next=/workhorse", response.header("Location"), path);
      }
    }
    Dashboard forbidding =
        Dashboard.builder(
                unreachable,
                request ->
                    DashboardAuthorization.response(
                        403,
                        Map.of("Content-Type", "text/plain; charset=utf-8"),
                        "forbidden".getBytes(StandardCharsets.UTF_8)))
            .build();
    try (TestServer server = new TestServer("", forbidding)) {
      TestServer.Response response = server.get("/workhorse/tasks");
      assertEquals(403, response.status());
      assertTrue(response.header("Content-Type").startsWith("text/plain"));
      assertEquals("forbidden", response.text());
    }
  }

  // SM-1473: as in the other hosts, a driver error stays in the log and out of the 503 body.
  @Test
  void answers503WithAGenericBodyAndLogsAnUnexpectedCompatibilityFailure() throws Exception {
    ConnectionSource unreachable =
        new ConnectionSource() {
          @Override
          public Connection acquire() throws SQLException {
            throw new PSQLException(
                "Connection to db.example.invalid:5432 refused.",
                PSQLState.CONNECTION_UNABLE_TO_CONNECT);
          }

          @Override
          public void release(Connection connection, boolean transactional) {}
        };
    List<LogRecord> records = new CopyOnWriteArrayList<>();
    Handler capture =
        new Handler() {
          @Override
          public void publish(LogRecord logRecord) {
            records.add(logRecord);
          }

          @Override
          public void flush() {}

          @Override
          public void close() {}
        };
    Logger logger = Logger.getLogger(Dashboard.class.getName());
    boolean parentHandlers = logger.getUseParentHandlers();
    logger.setUseParentHandlers(false);
    logger.addHandler(capture);
    try (TestServer server =
        new TestServer(
            "",
            Dashboard.builder(unreachable, request -> DashboardAuthorization.principal("operator"))
                .build())) {
      for (String path : List.of("/workhorse/tasks", "/workhorse/rpc/dashboard/meta")) {
        TestServer.Response response =
            path.contains("/rpc/") ? server.post(path, "{\"json\":null}") : server.get(path);
        assertEquals(503, response.status(), path);
        assertEquals(
            "{\"error\":\"Unable to verify Workhorse schema compatibility because the database"
                + " query failed.\"}",
            response.text(),
            path);
        assertFalse(response.text().contains("db.example.invalid"), path);
        assertFalse(response.text().contains("5432"), path);
      }
    } finally {
      logger.removeHandler(capture);
      logger.setUseParentHandlers(parentHandlers);
    }
    assertTrue(
        records.stream()
            .anyMatch(
                logged ->
                    logged.getThrown() != null
                        && String.valueOf(logged.getThrown().getMessage())
                            .contains("db.example.invalid:5432")),
        "the driver error reaches the log");
  }

  // As in TypeScript, a logger that throws must not change a reply. Each log of the host writes
  // through a handler that throws, and each reply stays the reply of a working logger.
  @Test
  void aThrowingLoggerChangesNoReply() throws Exception {
    ConnectionSource unreachable =
        new ConnectionSource() {
          @Override
          public Connection acquire() throws SQLException {
            throw new PSQLException(
                "Connection to db.example.invalid:5432 refused.",
                PSQLState.CONNECTION_UNABLE_TO_CONNECT);
          }

          @Override
          public void release(Connection connection, boolean transactional) {}
        };
    AtomicInteger calls = new AtomicInteger();
    Handler throwing =
        new Handler() {
          @Override
          public void publish(LogRecord logRecord) {
            calls.incrementAndGet();
            throw new IllegalStateException("the logger failed");
          }

          @Override
          public void flush() {}

          @Override
          public void close() {}
        };
    Logger logger = Logger.getLogger(Dashboard.class.getName());
    boolean parentHandlers = logger.getUseParentHandlers();
    logger.setUseParentHandlers(false);
    logger.addHandler(throwing);
    try {
      try (TestServer server =
          new TestServer(
              "",
              Dashboard.builder(
                      unreachable, request -> DashboardAuthorization.principal("operator"))
                  .build())) {
        TestServer.Response response = server.get("/workhorse/tasks");
        assertEquals(503, response.status());
        assertEquals(
            "{\"error\":\"Unable to verify Workhorse schema compatibility because the database"
                + " query failed.\"}",
            response.text());
      }
      Dashboard dashboard =
          builder()
              .procedures(
                  Map.of(
                      "taskCounts",
                      (input, actor) -> {
                        throw new IllegalStateException("secret detail");
                      },
                      "queues",
                      (input, actor) -> {
                        throw new IllegalArgumentException("application detail");
                      },
                      "humanWaits",
                      (input, actor) -> new Object()))
              .build();
      String internal =
          "{\"json\":{\"defined\":false,\"code\":\"INTERNAL_SERVER_ERROR\",\"status\":500,"
              + "\"message\":\"Internal server error\"}}";
      try (TestServer server = new TestServer("", dashboard)) {
        String rpc = "/workhorse/rpc/dashboard/";
        for (String procedure : List.of("taskCounts", "queues", "humanWaits")) {
          TestServer.Response response = server.post(rpc + procedure, "{}");
          assertEquals(500, response.status(), procedure);
          assertEquals(internal, response.text(), procedure);
        }
      }
    } finally {
      logger.removeHandler(throwing);
      logger.setUseParentHandlers(parentHandlers);
    }
    assertEquals(4, calls.get(), "each failure reached the logger");
  }

  @Test
  void keepsTheContentLengthOfTheAuthorizersResponse() throws Exception {
    Dashboard dashboard =
        builder(
                request ->
                    DashboardAuthorization.response(
                        401, Map.of("content-length", "12"), new byte[0]))
            .build();
    try (TestServer server = new TestServer("", dashboard)) {
      TestServer.Response head =
          server.request("HEAD", "/workhorse/tasks", Map.of("Host", "localhost"), new byte[0]);
      assertEquals(401, head.status());
      assertEquals("12", head.header("Content-Length"));
    }
    Dashboard plain =
        builder(
                request ->
                    DashboardAuthorization.response(
                        403, Map.of(), "no".getBytes(StandardCharsets.UTF_8)))
            .build();
    try (TestServer server = new TestServer("", plain)) {
      assertEquals("2", server.get("/workhorse/tasks").header("Content-Length"));
    }
  }

  @Test
  void validatesAndCopiesAnAuthorizationResponse() {
    for (int status : new int[] {99, 600}) {
      assertThrows(
          IllegalArgumentException.class,
          () -> DashboardAuthorization.response(status, Map.of(), new byte[0]),
          Integer.toString(status));
    }
    byte[] body = {1, 2};
    DashboardAuthorization.Response response =
        (DashboardAuthorization.Response) DashboardAuthorization.response(401, Map.of(), body);
    body[0] = 9;
    assertEquals(1, response.body()[0]);
    response.body()[1] = 9;
    assertEquals(2, response.body()[1]);
  }

  @Test
  void escapesTheRuntimeConfigurationAndBrowserModules() throws Exception {
    Dashboard dashboard =
        builder(request -> DashboardAuthorization.principal("</script><b>&\u2028"))
            .browserModules(List.of("/x.js?a=1&b=\"2\""))
            .enqueueTest((input, actor) -> null)
            .build();
    try (TestServer server = new TestServer("", dashboard)) {
      String html = server.get("/workhorse/tasks").text();
      assertTrue(html.contains("\\u003c/script\\u003e\\u003cb\\u003e\\u0026\\u2028"), html);
      assertFalse(html.contains("</script><b>"));
      assertTrue(
          html.contains("<script type=\"module\" src=\"/x.js?a=1&amp;b=&quot;2&quot;\"></script>"));
      assertTrue(html.contains("\"demoTools\":true"));
    }
  }

  @Test
  void answersProcedureErrorsWithTheRpcEnvelope() throws Exception {
    Dashboard dashboard =
        builder()
            .procedures(
                Map.of(
                    "queues",
                    (input, actor) -> {
                      throw new DashboardRpcException(
                          409, "CONFLICT", "busy", Map.of("retry", true));
                    },
                    "taskCounts",
                    (input, actor) -> {
                      throw new IllegalStateException("secret detail");
                    },
                    "workers",
                    (input, actor) -> Map.of("actor", String.valueOf(actor)),
                    "humanWaits",
                    (input, actor) -> new Object()))
            .build();
    try (TestServer server = new TestServer("", dashboard)) {
      String rpc = "/workhorse/rpc/dashboard/";
      assertEquals(
          "{\"json\":{\"defined\":false,\"code\":\"CONFLICT\",\"status\":409,\"message\":\"busy\",\"data\":{\"retry\":true}}}",
          server.post(rpc + "queues", "{}").text());
      TestServer.Response failed = server.post(rpc + "taskCounts", "{}");
      assertEquals(500, failed.status());
      assertFalse(failed.text().contains("secret"));
      assertEquals(
          "{\"json\":{\"actor\":\"operator\"}}", server.post(rpc + "workers", "{}").text());

      TestServer.Response unencodable = server.post(rpc + "humanWaits", "{}");
      assertEquals(500, unencodable.status());
      assertTrue(unencodable.text().contains("\"Internal server error\""));

      for (String page : List.of("0", "-9223372036854775809")) {
        TestServer.Response small =
            server.post(rpc + "tasks", "{\"json\":{\"page\":" + page + "}}");
        assertEquals(400, small.status(), page);
        assertTrue(small.text().contains("\"code\":\"too_small\""), small.text());
      }

      assertEquals(405, server.get(rpc + "meta").status());
      assertEquals(404, server.post(rpc + "nothing", "{}").status());
      TestServer.Response optional = server.post(rpc + "enqueueTest", "{}");
      assertEquals(403, optional.status());
      assertTrue(
          optional
              .text()
              .contains(
                  "\"message\":\"This dashboard host does not provide the enqueueTest action\""),
          optional.text());
      assertEquals(400, server.post(rpc + "meta", "[1]").status());
      assertEquals(400, server.post(rpc + "meta", "{").status());
      assertEquals(400, server.post(rpc + "meta", "{\"json\":{}}").status());

      TestServer.Response large =
          server.request(
              "POST",
              rpc + "meta",
              Map.of("Host", "localhost:" + server.port(), "Content-Length", "3000000"),
              new byte[0]);
      assertEquals(413, large.status());
      assertEquals(
          "PAYLOAD_TOO_LARGE",
          Json.object(Json.object(Json.parse(large.text())).get("json")).get("code"));
    }
  }

  // A built-in procedure keeps the message of an IllegalArgumentException only when a class of
  // Workhorse threw it. This test class is in the run.workhorse package, so it stands in for one.
  @Test
  void answersADriverIllegalArgumentExceptionInABuiltInProcedureWith500() throws Exception {
    AtomicInteger acquired = new AtomicInteger();
    for (boolean library : List.of(true, false)) {
      acquired.set(0);
      ConnectionSource failing =
          new ConnectionSource() {
            @Override
            public Connection acquire() throws SQLException {
              // The first connection serves the schema compatibility check.
              if (acquired.getAndIncrement() == 0) {
                return source.acquire();
              }
              if (library) {
                UUID.fromString("driver-marker db.internal:" + acquired.get());
              }
              throw new IllegalArgumentException("workhorse refusal");
            }

            @Override
            public void release(Connection connection, boolean transactional) throws SQLException {
              source.release(connection, transactional);
            }
          };
      Dashboard dashboard =
          Dashboard.builder(failing, request -> DashboardAuthorization.principal("operator"))
              .build();
      try (TestServer server = new TestServer("", dashboard)) {
        TestServer.Response response = server.post("/workhorse/rpc/dashboard/queues", "{}");
        if (library) {
          assertEquals(500, response.status(), response.text());
          assertFalse(response.text().contains("driver-marker"), response.text());
        } else {
          assertEquals(400, response.status(), response.text());
          assertTrue(response.text().contains("\"message\":\"workhorse refusal\""));
        }
      }
    }
  }

  // An application exception gets the fixed 500 answer, also an IllegalArgumentException, which
  // is the type of the host's own input errors. The text of the exception stays in the log.
  @Test
  void answersAnApplicationIllegalArgumentExceptionWith500AndNoDetail() throws Exception {
    String marker = "application-marker db.internal:5432";
    Dashboard dashboard =
        builder()
            .procedures(
                Map.of(
                    "queues",
                    (input, actor) -> {
                      throw new IllegalArgumentException(marker);
                    }))
            .build();
    List<LogRecord> records = new CopyOnWriteArrayList<>();
    Handler capture =
        new Handler() {
          @Override
          public void publish(LogRecord logRecord) {
            records.add(logRecord);
          }

          @Override
          public void flush() {}

          @Override
          public void close() {}
        };
    Logger logger = Logger.getLogger(Dashboard.class.getName());
    boolean parentHandlers = logger.getUseParentHandlers();
    logger.setUseParentHandlers(false);
    logger.addHandler(capture);
    String rpc = "/workhorse/rpc/dashboard/";
    try (TestServer server = new TestServer("", dashboard)) {
      TestServer.Response failed = server.post(rpc + "queues", "{}");
      assertEquals(500, failed.status());
      assertEquals(
          "{\"json\":{\"defined\":false,\"code\":\"INTERNAL_SERVER_ERROR\",\"status\":500,"
              + "\"message\":\"Internal server error\"}}",
          failed.text());

      // The host's own parser and validator keep their 400 answer and message.
      TestServer.Response malformed = server.post(rpc + "meta", "{");
      assertEquals(400, malformed.status());
      assertTrue(malformed.text().contains("\"code\":\"BAD_REQUEST\""), malformed.text());
      assertFalse(malformed.text().contains("\"message\":\"\""), malformed.text());
      TestServer.Response invalid = server.post(rpc + "tasks", "{\"json\":{\"page\":0}}");
      assertEquals(400, invalid.status());
      assertTrue(invalid.text().contains("\"message\":\"Input validation failed\""));
    } finally {
      logger.removeHandler(capture);
      logger.setUseParentHandlers(parentHandlers);
    }
    assertTrue(
        records.stream()
            .anyMatch(
                logged ->
                    logged.getThrown() != null
                        && logged.getThrown().getCause() != null
                        && marker.equals(logged.getThrown().getCause().getMessage())),
        "the application exception reaches the log");
  }

  @Test
  void refusesALongNumberInTheRequestBodyQuickly() throws Exception {
    try (TestServer server = new TestServer("", builder().build())) {
      String tasks = "/workhorse/rpc/dashboard/tasks";
      String limit = "1".repeat(1000);
      TestServer.Response accepted = server.post(tasks, "{\"json\":{\"page\":" + limit + "}}");
      assertFalse(accepted.text().contains("a number longer than"), accepted.text());

      TestServer.Response refused = server.post(tasks, "{\"json\":{\"page\":" + limit + "1}}");
      assertEquals(400, refused.status());
      assertTrue(refused.text().contains("a number longer than 1000 characters"), refused.text());

      // A body of about 2 MB with one integer. Without the limit, its parse takes many seconds.
      String body = "{\"json\":{\"page\":" + "9".repeat(2_000_000) + "}}";
      long started = System.nanoTime();
      TestServer.Response large = server.post(tasks, body);
      long elapsed = Duration.ofNanos(System.nanoTime() - started).toMillis();
      assertEquals(400, large.status());
      assertEquals(
          "BAD_REQUEST",
          Json.object(Json.object(Json.parse(large.text())).get("json")).get("code"));
      assertTrue(elapsed < 2000, "the dashboard answered after " + elapsed + " ms");
    }
  }

  @Test
  void answersAnUnprovidedActionAsReadOnlyOnAReadOnlyDashboard() throws Exception {
    try (TestServer server = new TestServer("", builder().readOnly(true).build())) {
      TestServer.Response response = server.post("/workhorse/rpc/dashboard/enqueueTest", "{}");
      assertEquals(403, response.status());
      assertTrue(
          response.text().contains("\"message\":\"This dashboard is read-only\""), response.text());
    }
  }

  @Test
  void readsTheEmptyBodyAsAnEmptyEnvelope() throws Exception {
    try (TestServer server = new TestServer("", builder().build())) {
      TestServer.Response response =
          server.request(
              "POST",
              "/workhorse/rpc/dashboard/meta",
              Map.of("Host", "localhost:" + server.port()),
              "".getBytes(StandardCharsets.UTF_8));
      assertEquals(200, response.status(), response.text());
    }
  }

  // SM-1531: a stored value without a payload contract can hold integers of 131,072 digits, the
  // most that PostgreSQL stores. Seven of them fit under the payload limit of 1 MiB. The dashboard
  // writes them back without a BigInteger parse.
  @Test
  void readsAStoredValueWithLongIntegersWithoutParsingThem() throws Exception {
    UUID id = new Queue(source).enqueue("dashboard.long-integers", Map.of()).taskId();
    StringBuilder stored = new StringBuilder("[");
    for (int index = 0; index < 7; index++) {
      String digits = String.valueOf(index + 1).repeat(Json.MAX_NUMBER_LENGTH);
      stored.append(index == 0 ? "" : ",").append(index % 2 == 0 ? "" : "-").append(digits);
    }
    String payload = stored.append("]").toString();
    Connection connection = source.acquire();
    try (PreparedStatement update =
        connection.prepareStatement("UPDATE workhorse.task SET payload = ?::jsonb WHERE id = ?")) {
      update.setString(1, payload);
      update.setObject(2, id);
      assertEquals(1, update.executeUpdate());
    } finally {
      source.release(connection, false);
    }

    // The old read parsed each integer into a BigInteger. Its time is the reference, so the bound
    // holds on a slow or busy host too.
    long started = System.nanoTime();
    String expected = Json.write(Json.parse(payload));
    long parsed = System.nanoTime() - started;

    String body = "{\"json\":{\"id\":\"" + id + "\",\"kind\":\"payload\"}}";
    try (TestServer server = new TestServer("", builder().build())) {
      long fastest = Long.MAX_VALUE;
      for (int attempt = 0; attempt < 3; attempt++) {
        started = System.nanoTime();
        TestServer.Response response = server.post("/workhorse/rpc/dashboard/taskValue", body);
        fastest = Math.min(fastest, System.nanoTime() - started);
        assertEquals(200, response.status());
        var value = Json.object(Json.object(Json.parseForWrite(response.text())).get("json"));
        assertEquals(expected, Json.write(value.get("value")));
      }
      assertTrue(
          fastest * 4 < parsed,
          "the dashboard read took "
              + Duration.ofNanos(fastest).toMillis()
              + " ms, and the BigInteger parse alone took "
              + Duration.ofNanos(parsed).toMillis()
              + " ms");
    }
  }
}
