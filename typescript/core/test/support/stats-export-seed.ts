import type { Pool, QueryResultRow } from "pg";
import type { StatsExportDocument, StatsExportTableName } from "../../src/stats-export/index.js";

/** One export through the SQL function. A string input is the exact JSON text of the request. */
export async function statsExport(
  pool: Pool,
  input: object | string = {},
): Promise<StatsExportDocument> {
  const result = await pool.query<{ result: StatsExportDocument } & QueryResultRow>(
    "SELECT workhorse.dashboard_stats_export_v1($1::jsonb) AS result",
    [typeof input === "string" ? input : JSON.stringify(input)],
  );
  return result.rows[0]!.result;
}

/** The rows of one table as objects keyed by column name. */
export function rowsOf(
  document: StatsExportDocument,
  table: StatsExportTableName,
): Record<string, unknown>[] {
  const { columns, rows } = document.tables[table];
  return rows.map((row) =>
    Object.fromEntries(columns.map((column, index) => [column.name, row[index]])),
  );
}

/** The pair row of one (queue, task type), or undefined. */
export function pairOf(
  document: StatsExportDocument,
  queue: string,
  taskType: string | null,
): Record<string, unknown> | undefined {
  return rowsOf(document, "pairs").find(
    (pair) => pair.queue === queue && pair.taskType === taskType,
  );
}

/**
 * Put the three rollup watermarks at the current boundaries minus the given hours and days, and
 * reset the policies that the export reads.
 */
export async function resetStatsState(
  pool: Pool,
  options: { hoursBehind?: number; daysBehind?: number; retentionDays?: number | null } = {},
): Promise<void> {
  await pool.query(
    `UPDATE workhorse.task_stat_state
        SET rolled_up_through = date_bin('1 minute', clock_timestamp(), timestamp '2000-01-01' AT TIME ZONE 'UTC'),
            hourly_rolled_up_through = date_bin('1 hour', clock_timestamp(), timestamp '2000-01-01' AT TIME ZONE 'UTC')
              - make_interval(hours => $1::integer),
            daily_rolled_up_through = date_bin('1 day', clock_timestamp(), timestamp '2000-01-01' AT TIME ZONE 'UTC')
              - make_interval(days => $2::integer)
      WHERE singleton`,
    [options.hoursBehind ?? 0, options.daysBehind ?? 0],
  );
  await pool.query(
    `UPDATE workhorse.retention_policy
        SET statistics_retention_days = $1, operator_overrides = '{}', operator_audit = NULL
      WHERE singleton`,
    [options.retentionDays === undefined ? 30 : options.retentionDays],
  );
  await pool.query(
    `UPDATE workhorse.maintenance_policy
        SET statistics_rollup_interval_ms = 60000, operator_overrides = '{}', operator_audit = NULL
      WHERE singleton`,
  );
}

/** The hour watermark as the export reads it. */
export async function hourWatermark(pool: Pool): Promise<Date> {
  const result = await pool.query<{ hour: Date }>(
    "SELECT hourly_rolled_up_through AS hour FROM workhorse.task_stat_state WHERE singleton",
  );
  return result.rows[0]!.hour;
}

export interface BucketFields {
  enqueued?: number;
  taskSucceeded?: number;
  taskFailed?: number;
  attemptSucceeded?: number;
  attemptFailed?: number;
  attemptRetry?: number;
  attemptLeaseExpired?: number;
  attemptOther?: number;
  durationMs?: number;
  waitSketch?: Record<string, number>;
}

/** One hour bucket, `hoursBefore` hours before the hour watermark. */
export async function insertHourBucket(
  pool: Pool,
  hoursBefore: number,
  queue: string,
  taskType: string,
  fields: BucketFields = {},
  table: "task_stat_bucket_hour" | "task_stat_bucket_day" = "task_stat_bucket_hour",
): Promise<void> {
  const watermark =
    table === "task_stat_bucket_hour" ? "hourly_rolled_up_through" : "daily_rolled_up_through";
  const unit = table === "task_stat_bucket_hour" ? "hours" : "days";
  await pool.query(
    `INSERT INTO workhorse.${table}(
       bucket_start, queue_name, task_type, enqueued, task_succeeded, task_failed,
       attempt_succeeded, attempt_failed, attempt_retry, attempt_lease_expired, attempt_other,
       attempt_duration_ms, wait_sketch
     )
     SELECT state.${watermark} - make_interval(${unit} => $1::integer), $2, $3, $4, $5, $6, $7, $8, $9,
            $10, $11, $12, $13::jsonb
       FROM workhorse.task_stat_state state WHERE singleton`,
    [
      hoursBefore,
      queue,
      taskType,
      fields.enqueued ?? 0,
      fields.taskSucceeded ?? 0,
      fields.taskFailed ?? 0,
      fields.attemptSucceeded ?? 0,
      fields.attemptFailed ?? 0,
      fields.attemptRetry ?? 0,
      fields.attemptLeaseExpired ?? 0,
      fields.attemptOther ?? 0,
      fields.durationMs ?? 0,
      JSON.stringify(fields.waitSketch ?? {}),
    ],
  );
}

export interface TaskFields {
  queue: string;
  taskType: string;
  maxAttempts?: number;
  priority?: number;
  executionTimeoutMs?: number | null;
  budget?: string | null;
  key?: string | null;
  retryPolicy?: object | null;
  deadline?: boolean;
  /** Seconds before now. */
  ageSeconds?: number;
}

/** One task row. Returns its id. */
export async function insertTask(pool: Pool, fields: TaskFields): Promise<string> {
  const result = await pool.query<{ id: string }>(
    `INSERT INTO workhorse.task(
       queue_name, task_type, payload, max_attempts, priority, execution_timeout_ms, budget_name,
       concurrency_key, retry_policy, deadline_at, created_at
     ) VALUES (
       $1, $2, '{}'::jsonb, $3, $4, $5, $6, $7,
       CASE WHEN $8::jsonb IS NULL THEN NULL ELSE workhorse.normalize_retry_policy_v1($8::jsonb) END,
       CASE WHEN $9 THEN clock_timestamp() + interval '1 day' END,
       clock_timestamp() - make_interval(secs => $10::double precision)
     ) RETURNING id`,
    [
      fields.queue,
      fields.taskType,
      fields.maxAttempts ?? 25,
      fields.priority ?? 0,
      fields.executionTimeoutMs ?? null,
      fields.budget ?? null,
      fields.key ?? null,
      fields.retryPolicy === undefined || fields.retryPolicy === null
        ? null
        : JSON.stringify(fields.retryPolicy),
      fields.deadline ?? false,
      fields.ageSeconds ?? 60,
    ],
  );
  return result.rows[0]!.id;
}

/** One full-tier live row in a state. */
export async function insertRuntime(
  pool: Pool,
  taskId: string,
  queue: string,
  state: "ready" | "scheduled" | "waiting" | "blocked" | "active",
  options: { budget?: string | null; expiresInSeconds?: number; readySecondsAgo?: number } = {},
): Promise<void> {
  const sql = {
    ready: `INSERT INTO workhorse.task_runtime(task_id, queue_name, state, run_at, ready_at, sequence, budget_name)
            VALUES ($1, $2, 'ready', clock_timestamp(), clock_timestamp() - make_interval(secs => $4::double precision),
                    nextval('workhorse.ready_sequence_seq'), $3)`,
    scheduled: `INSERT INTO workhorse.task_runtime(task_id, queue_name, state, run_at, budget_name)
                VALUES ($1, $2, 'scheduled', clock_timestamp() + interval '1 hour', $3)`,
    waiting: `INSERT INTO workhorse.task_runtime(task_id, queue_name, state, run_at, wait_name, attempt_started_at, budget_name)
              VALUES ($1, $2, 'scheduled', clock_timestamp() + interval '1 hour', 'approval', clock_timestamp(), $3)`,
    blocked: `INSERT INTO workhorse.task_runtime(task_id, queue_name, state, run_at, pending_prerequisites, budget_name)
              VALUES ($1, $2, 'blocked', clock_timestamp(), 1, $3)`,
    active: `INSERT INTO workhorse.task_runtime(
               task_id, queue_name, state, run_at, worker_id, acquired_at, heartbeat_at, expires_at,
               fence_token, attempt_started_at, budget_name
             ) VALUES ($1, $2, 'active', clock_timestamp(), 'worker-a', clock_timestamp(), clock_timestamp(),
                       clock_timestamp() + make_interval(secs => $4::double precision), 1, clock_timestamp(), $3)`,
  }[state];
  const parameter =
    state === "active" ? (options.expiresInSeconds ?? 60) : (options.readySecondsAgo ?? 5);
  await pool.query(
    sql,
    state === "ready" || state === "active"
      ? [taskId, queue, options.budget ?? null, parameter]
      : [taskId, queue, options.budget ?? null],
  );
}

/** One recorded attempt, `secondsAgo` seconds before now. */
export async function insertAttempt(
  pool: Pool,
  taskId: string,
  outcome: string,
  secondsAgo: number,
  error: object | null,
): Promise<void> {
  await pool.query(
    `INSERT INTO workhorse.attempt_history(
       task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at,
       error, occurred_at
     ) VALUES ($1, 1, 1, 'worker-a', $2, clock_timestamp() - make_interval(secs => $3::double precision),
               clock_timestamp() - make_interval(secs => $3::double precision),
               clock_timestamp() - make_interval(secs => $3::double precision), $4::jsonb,
               clock_timestamp() - make_interval(secs => $3::double precision))`,
    [taskId, outcome, secondsAgo, error === null ? null : JSON.stringify(error)],
  );
}

/** One live registered worker. */
export async function insertWorker(
  pool: Pool,
  workerId: string,
  queues: readonly string[],
  options: { concurrency?: number; secondsAgo?: number; paused?: boolean } = {},
): Promise<void> {
  await pool.query(
    `INSERT INTO workhorse.worker_registry(
       worker_id, instance_id, hostname, pid, queue_name, concurrency, lease_ms, heartbeat_ms,
       poll_ms, maintenance_interval_ms, maintenance_routine_poll_ms, registry_interval_ms,
       queue_names, last_heartbeat_at, paused
     ) VALUES ($1, gen_random_uuid(), 'host-secret.internal', 4242, ($2::text[])[1], $3, 30000, 10000, 1000,
               1000, 1000, 10000, $2::text[],
               clock_timestamp() - make_interval(secs => $4::double precision), $5)`,
    [workerId, queues, options.concurrency ?? 4, options.secondsAgo ?? 1, options.paused ?? false],
  );
}
