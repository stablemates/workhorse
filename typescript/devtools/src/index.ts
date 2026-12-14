import { z } from "zod";
import { inspectionDatabase } from "./database.js";
import { pageCandidates } from "./page.js";
import type { InspectionProfile } from "./profile.js";

export type { InspectionProfile } from "./profile.js";

const cursor = z.strictObject({ id: z.uuid(), createdAt: z.iso.datetime({ precision: 6 }) });
type Cursor = z.infer<typeof cursor>;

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
     WHERE queue_name COLLATE "C" = ANY($1::text[]) AND task_id = $2::uuid
  ) ${metadata}`;

export function createTaskInspector(profile: InspectionProfile) {
  const database = inspectionDatabase(profile);
  return {
    async page(after?: Cursor, limit = 200) {
      const position = cursor.optional().safeParse(after);
      if (!Number.isInteger(limit) || limit < 1 || limit > 200 || !position.success) {
        throw new Error("Invalid DevTools page");
      }
      return database.read(async (client, queues) => {
        const { rows } = await client.query<TaskMetadata>(pageQuery, [
          queues,
          position.data?.createdAt,
          position.data?.id,
          limit + 1,
        ]);
        const last = rows[limit - 1];
        const next =
          rows.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null;
        return { tasks: rows.slice(0, limit), next };
      });
    },
    async task(id: string) {
      if (!z.uuid().safeParse(id).success) throw new Error("Invalid task ID");
      return database.read(async (client, queues) => {
        const result = await client.query<TaskMetadata>(taskQuery, [queues, id]);
        return result.rows[0] ?? null;
      });
    },
    close: database.close,
  };
}
