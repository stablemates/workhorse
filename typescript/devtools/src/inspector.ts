import type { PoolClient } from "pg";
import { z } from "zod";
import { inspectionDatabase } from "./database.js";
import { pageCandidates } from "./page.js";
import type { InspectionProfile } from "./profile.js";

const cursor = z.strictObject({ id: z.uuid(), createdAt: z.iso.datetime({ precision: 6 }) });
export type Cursor = z.infer<typeof cursor>;

export interface TaskMetadata extends Cursor {
  queue: string;
  type: string;
  state: string;
  attempt: number;
  updatedAt: string;
  finishedAt: string | null;
  queueTier: "full" | "fast";
  recordAttempts: boolean;
  recordClaims: boolean;
}

interface ClosedAttempt {
  attempt: number;
  outcome: string;
  claimedAt: string;
  startedAt: string;
  finishedAt: string;
}

const timestamp = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;
const metadata = `
  SELECT page.task_id AS id, page.queue_name AS queue, page.task_type AS type,
         to_char(page.created_at, ${timestamp}) AS "createdAt",
         state.state, state.current_attempt AS attempt,
         to_char(state.updated_at, ${timestamp}) AS "updatedAt",
         to_char(state.finished_at, ${timestamp}) AS "finishedAt",
         COALESCE(control.tier, 'full') AS "queueTier",
         COALESCE(control.record_attempts, false) AS "recordAttempts",
         COALESCE(control.record_claims, false) AS "recordClaims"
    FROM page
    JOIN LATERAL (
      SELECT state, current_attempt, updated_at, NULL::timestamptz AS finished_at
        FROM workhorse.dashboard_task_runtime_v1 WHERE task_id = page.task_id
      UNION ALL
      SELECT state, current_attempt, updated_at, finished_at
        FROM workhorse.dashboard_task_outcome_v1 WHERE task_id = page.task_id
    ) state ON true
    LEFT JOIN workhorse.dashboard_queue_control_v1 control ON control.queue_name = page.queue_name
   ORDER BY page.created_at DESC, page.task_id DESC`;

const pageQuery = `WITH page AS MATERIALIZED (${pageCandidates}) ${metadata}`;

const taskQuery = `
  WITH page AS MATERIALIZED (
    SELECT task_id, queue_name, task_type, created_at FROM workhorse.dashboard_task_query_v1
     WHERE queue_name COLLATE "C" = ANY($1::text[]) AND task_id = ANY($2::uuid[])
  ) ${metadata}`;

async function page(client: PoolClient, queues: string[], position?: Cursor, limit = 200) {
  const { rows } = await client.query<TaskMetadata>(pageQuery, [
    queues,
    position?.createdAt,
    position?.id,
    limit + 1,
  ]);
  const last = rows[limit - 1];
  const next = rows.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null;
  return { tasks: rows.slice(0, limit), next };
}

export function inspectionReader(profile: InspectionProfile) {
  const database = inspectionDatabase(profile);
  return {
    check: () => database.read(async () => undefined),
    visible(ids: string[]) {
      return database.read(async (client, queues) => {
        if (!ids.length) return new Set<string>();
        const result = await client.query<{ task_id: string }>(
          `SELECT task_id FROM workhorse.dashboard_task_query_v1
            WHERE queue_name COLLATE "C" = ANY($1::text[]) AND task_id = ANY($2::uuid[])`,
          [queues, ids],
        );
        return new Set(result.rows.map((row) => row.task_id));
      });
    },
    async page(after?: Cursor, limit = 200) {
      const position = cursor.optional().safeParse(after);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !position.success) {
        throw new Error("Invalid DevTools page");
      }
      return database.read((client, queues) => page(client, queues, position.data, limit));
    },
    sample(after: Cursor | undefined, watched: string[]) {
      return database.read(async (client, queues) => {
        const head = await page(client, queues);
        const older = after && head.next ? await page(client, queues, after) : null;
        const revisited = watched.length
          ? (await client.query<TaskMetadata>(taskQuery, [queues, watched])).rows
          : [];
        return { head, older, revisited };
      });
    },
    async task(id: string) {
      if (!z.uuid().safeParse(id).success) throw new Error("Invalid task ID");
      return database.read(async (client, queues) => {
        const result = await client.query<TaskMetadata>(taskQuery, [queues, [id]]);
        return result.rows[0] ?? null;
      });
    },
    async attempts(id: string) {
      if (!z.uuid().safeParse(id).success) throw new Error("Invalid task ID");
      return database.read(async (client, queues) => {
        const visible = await client.query<{ taskId: string; readAt: string }>(
          `SELECT task_id AS "taskId", to_char(transaction_timestamp(), ${timestamp}) AS "readAt"
             FROM workhorse.dashboard_task_query_v1
            WHERE queue_name COLLATE "C" = ANY($1::text[]) AND task_id = $2`,
          [queues, id],
        );
        const task = visible.rows[0];
        if (!task) return null;
        const limit = 50;
        const { rows } = await client.query<ClosedAttempt>(
          `SELECT attempt, outcome, to_char(claimed_at, ${timestamp}) AS "claimedAt",
                  to_char(started_at, ${timestamp}) AS "startedAt",
                  to_char(finished_at, ${timestamp}) AS "finishedAt"
             FROM workhorse.attempt_history WHERE task_id = $1
            ORDER BY occurred_at DESC, attempt_id DESC LIMIT $2`,
          [id, limit + 1],
        );
        return { ...task, attempts: rows.slice(0, limit), truncated: rows.length > limit };
      });
    },
    close: database.close,
  };
}

export function createTaskInspector(profile: InspectionProfile) {
  const { check, page: readPage, task, attempts, close } = inspectionReader(profile);
  return { check, page: readPage, task, attempts, close };
}
