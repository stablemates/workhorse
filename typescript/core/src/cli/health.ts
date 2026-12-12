import { Queue } from "../index.js";
import { openDatabasePool } from "./database-pool.js";
import { DEGRADED_EXIT_CODE, type CliJsonPayloads } from "./surface.js";

const EMPTY_TASK_STATISTICS_QUERY = `SELECT 1
  FROM pg_catalog.pg_class
 WHERE oid = 'workhorse.task'::regclass AND reltuples = 0 AND relpages > 0`;

export interface HealthCommandOptions {
  readonly databaseUrl: string;
  readonly json: boolean;
}

export async function runHealthCommand(options: HealthCommandOptions): Promise<void> {
  const pool = openDatabasePool(options.databaseUrl);
  try {
    const health: CliJsonPayloads["health"] = await new Queue(pool).health();
    if (options.json) {
      process.stdout.write(`${JSON.stringify(health, null, 2)}\n`);
    } else {
      process.stdout.write(`Workhorse queue is ${health.status.level}.\n`);
      for (const reason of health.status.reasons) {
        process.stdout.write(
          `- ${reason.code}: observed ${reason.observed}, budget ${reason.budget}\n`,
        );
      }
    }
    // The degraded code is reserved for recoverable queue degradation. Usage errors use EX_USAGE,
    // so automation can distinguish an unhealthy queue from a malformed command.
    if (health.status.level !== "healthy") process.exitCode = DEGRADED_EXIT_CODE;

    const statistics = await pool.query(EMPTY_TASK_STATISTICS_QUERY).catch(() => null);
    if (statistics === null) {
      process.stderr.write("Warning: Could not check the planner statistics of workhorse.task.\n");
    } else if (statistics.rows.length > 0) {
      process.stderr.write(
        "Warning: PostgreSQL records pages but no rows for workhorse.task. A large enqueue can be slow. " +
          "If the table is empty, run VACUUM (ANALYZE) workhorse.task. " +
          "If it holds rows, run ANALYZE workhorse.task.\n",
      );
    }
  } finally {
    await pool.end();
  }
}
