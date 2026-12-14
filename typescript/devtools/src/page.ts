export const pageCandidates = `
  SELECT task_id, queue_name, task_type, created_at
    FROM unnest($1::text[]) AS scope(approved_queue)
   CROSS JOIN LATERAL (
     SELECT task_id, queue_name, task_type, created_at FROM workhorse.dashboard_task_query_v1
      WHERE queue_name = scope.approved_queue
        AND queue_name COLLATE "C" = scope.approved_queue
        AND ($2::timestamptz IS NULL OR (created_at, task_id) < ($2::timestamptz, $3::uuid))
      ORDER BY created_at DESC, task_id DESC LIMIT $4
   ) AS candidates
   ORDER BY created_at DESC, task_id DESC LIMIT $4`;
