package run.workhorse.examples.programs;

import com.zaxxer.hikari.HikariConfig;
import com.zaxxer.hikari.HikariDataSource;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import run.workhorse.Admin;
import run.workhorse.ConnectionSource;
import run.workhorse.EnqueueOptions;
import run.workhorse.Queue;
import run.workhorse.TaskDetail;
import run.workhorse.TaskState;
import run.workhorse.Worker;

/**
 * The JVM probe of the log format gate (ADR 0131, section 8, {@code scripts/log-format-gate.ts}).
 *
 * <p>The probe runs the gate scenario with no logger, so the worker writes its records to standard
 * output. The probe itself writes nothing to standard output. The gate reads the database URL from
 * {@code WORKHORSE_LOG_PROBE_DATABASE_URL}.
 *
 * <pre>
 * gradle -p jvm :examples:programs:logProbeClassPath
 * WORKHORSE_LOG_PROBE_DATABASE_URL=&lt;test database&gt; \
 *   java -cp "jvm/examples/programs/build/log-probe/*" run.workhorse.examples.programs.LogProbeProgram
 * </pre>
 */
public final class LogProbeProgram {
  static final String QUEUE = "log-probe";
  static final String WORKER_NAME = "log-probe-worker";
  // The worker reports this maximum as workhorse.worker.pool_max_size.
  static final int POOL_SIZE = 4;
  private static final Set<TaskState> FINAL_STATES =
      Set.of(TaskState.SUCCEEDED, TaskState.FAILED, TaskState.CANCELED);
  private static final Duration SETTLE_TIMEOUT = Duration.ofSeconds(30);

  private LogProbeProgram() {}

  public static void main(String[] arguments) throws InterruptedException {
    String url = System.getenv("WORKHORSE_LOG_PROBE_DATABASE_URL");
    if (url == null || url.isEmpty()) {
      throw new IllegalStateException("WORKHORSE_LOG_PROBE_DATABASE_URL is required");
    }
    HikariConfig config = new HikariConfig();
    config.setDataSource(DemoWorkerProgram.dataSource(url));
    config.setPoolName("workhorse-log-probe");
    config.setMaximumPoolSize(POOL_SIZE);
    try (HikariDataSource pool = new HikariDataSource(config)) {
      ConnectionSource connections = ConnectionSource.of(pool);
      Queue queue = new Queue(connections);
      UUID succeed =
          queue
              .enqueue("log-probe.succeed", Map.of(), EnqueueOptions.builder().queue(QUEUE).build())
              .taskId();
      UUID fail =
          queue
              .enqueue(
                  "log-probe.fail",
                  Map.of(),
                  EnqueueOptions.builder().queue(QUEUE).maxAttempts(1).build())
              .taskId();

      // The JVM worker reads the pool size only from poolMaxSize, not from the DataSource.
      Worker worker =
          Worker.builder(pool)
              .queues(QUEUE)
              .concurrency(1)
              .pollingOnly(true)
              .workerName(WORKER_NAME)
              .poolMaxSize(POOL_SIZE)
              .handle("log-probe.succeed", Map.class, (context, payload) -> Map.of())
              .handle(
                  "log-probe.fail",
                  Map.class,
                  (context, payload) -> {
                    throw new IllegalStateException("log probe failure");
                  })
              .build();

      // An Admin record is not a worker record, so these reads write nothing to standard output.
      Admin admin = new Admin(connections);
      worker.start();
      try {
        long deadline = System.nanoTime() + SETTLE_TIMEOUT.toNanos();
        while (!settled(admin, List.of(succeed, fail))) {
          if (System.nanoTime() - deadline > 0) {
            throw new IllegalStateException("the probe tasks did not reach a final state");
          }
          Thread.sleep(50);
        }
      } finally {
        worker.close();
      }
    }
  }

  private static boolean settled(Admin admin, List<UUID> tasks) {
    for (UUID task : tasks) {
      TaskState state = admin.getTask(task).map(TaskDetail::state).orElse(null);
      if (state == null || !FINAL_STATES.contains(state)) {
        return false;
      }
    }
    return true;
  }
}
