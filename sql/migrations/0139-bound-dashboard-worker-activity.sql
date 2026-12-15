-- workhorse-migration: {"kind":"additive"}

CREATE OR REPLACE FUNCTION workhorse.dashboard_activity_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET jit = off
SET enable_sort = off
SET plan_cache_mode = force_custom_plan
AS $$
DECLARE
  v_captured_at timestamptz := clock_timestamp();
  v_period text := COALESCE(NULLIF(p_input->>'period', ''), '1h');
  v_group_by text := COALESCE(NULLIF(p_input->>'groupBy', ''), 'task');
  v_filter text := COALESCE(NULLIF(p_input->>'filter', ''), 'all');
  v_needs_worker boolean := v_group_by = 'worker' OR NULLIF(p_input->>'worker', '') IS NOT NULL;
  v_start timestamptz := v_captured_at - make_interval(secs => CASE v_period
    WHEN '15m' THEN 900 WHEN '1h' THEN 3600 WHEN '6h' THEN 21600
    WHEN '24h' THEN 86400 WHEN '7d' THEN 604800 END);
  v_tags text[] := ARRAY(
    SELECT jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(p_input->'tags') = 'array'
           THEN p_input->'tags' ELSE '[]'::jsonb END
    )
  );
  v_result jsonb;
BEGIN
  WITH windowed AS NOT MATERIALIZED (
    SELECT v_captured_at AS captured_at,
           v_filter AS filter,
           v_period AS period,
           v_group_by AS group_by,
           v_tags AS tags,
           NULLIF(p_input->>'queue', '') AS queue_filter,
           NULLIF(p_input->>'worker', '') AS worker_filter,
           CASE v_period
             WHEN '15m' THEN 30 WHEN '1h' THEN 120 WHEN '6h' THEN 600
             WHEN '24h' THEN 3600 WHEN '7d' THEN 21600
           END AS bucket_seconds
  ), full_outcomes AS NOT MATERIALIZED (
    SELECT outcome.task_id, outcome.state, outcome.current_attempt, outcome.updated_at,
           COALESCE(outcome.queue_name, (
             SELECT identity.queue_name FROM workhorse.dashboard_task_v1 identity
              WHERE identity.id = outcome.task_id
           )) AS queue_name,
           COALESCE(routing.task_type, (
             SELECT identity.task_type FROM workhorse.dashboard_task_v1 identity
              WHERE identity.id = outcome.task_id
           )) AS task_type
      FROM workhorse.task_outcome outcome
      LEFT JOIN workhorse.dashboard_task_query_v1 routing
        ON routing.task_id = outcome.task_id AND routing.created_at >= v_start
     WHERE outcome.updated_at >= v_start
       AND v_filter NOT IN ('blocked', 'waiting', 'scheduled', 'queued', 'running')
  ), candidate AS (
    SELECT runtime.task_id, runtime.state, runtime.current_attempt AS attempt,
           runtime.updated_at, runtime.wait_name, runtime.worker_id, runtime.queue_name,
           (SELECT identity.task_type FROM workhorse.dashboard_task_v1 identity
             WHERE identity.id = runtime.task_id) AS task_type
      FROM workhorse.dashboard_task_runtime_v1 runtime
     WHERE runtime.updated_at >= v_start
    UNION ALL
    SELECT fast.task_id, fast.state, fast.attempt, fast.finished_at, NULL::text,
           fast.worker_id, fast.queue_name, fast.task_type
      FROM workhorse.fast_task_outcome fast
     WHERE fast.finished_at >= v_start
    UNION ALL
    SELECT outcome.task_id, outcome.state, outcome.current_attempt, outcome.updated_at,
           NULL::text, NULL::text, outcome.queue_name, outcome.task_type
      FROM full_outcomes outcome
     WHERE NOT v_needs_worker
    UNION ALL
    (SELECT DISTINCT ON (outcome.updated_at, outcome.task_id)
            outcome.task_id, outcome.state, outcome.current_attempt, outcome.updated_at,
            NULL::text, history.worker_id, outcome.queue_name, NULL::text
       FROM full_outcomes outcome
       LEFT JOIN workhorse.attempt_history history
         ON history.occurred_at = outcome.updated_at AND history.occurred_at >= v_start
        AND history.task_id = outcome.task_id AND history.attempt = outcome.current_attempt
      WHERE v_needs_worker
      ORDER BY outcome.updated_at, outcome.task_id)
  ), filtered_tasks AS NOT MATERIALIZED (
    SELECT candidate.*
      FROM candidate
      CROSS JOIN windowed
     WHERE (windowed.queue_filter IS NULL OR candidate.queue_name = windowed.queue_filter)
       AND (cardinality(windowed.tags) = 0 OR EXISTS (
         SELECT 1 FROM workhorse.dashboard_task_v1 identity
          WHERE identity.id = candidate.task_id AND identity.tags && windowed.tags
       ))
       AND CASE windowed.filter
       WHEN 'blocked' THEN candidate.state = 'blocked'
       WHEN 'waiting' THEN candidate.state = 'scheduled' AND candidate.wait_name IS NOT NULL
         AND EXISTS (
           SELECT 1 FROM workhorse.dashboard_signal_wait_v1 signal_wait
            WHERE signal_wait.task_id = candidate.task_id
           UNION ALL
           SELECT 1 FROM workhorse.dashboard_human_wait_v1 human_wait
            WHERE human_wait.task_id = candidate.task_id
         )
       WHEN 'scheduled' THEN candidate.state = 'scheduled'
       WHEN 'retried' THEN candidate.attempt > 1
       WHEN 'queued' THEN candidate.state = 'ready'
       WHEN 'running' THEN candidate.state = 'active'
       WHEN 'completed' THEN candidate.state = 'succeeded'
       WHEN 'discarded' THEN candidate.state = 'failed'
       WHEN 'canceled' THEN candidate.state = 'canceled'
       ELSE true
     END
  ), worker_candidates AS NOT MATERIALIZED (
    SELECT filtered_tasks.*,
           CASE WHEN filtered_tasks.state IN ('succeeded', 'failed', 'canceled')
                THEN filtered_tasks.attempt ELSE filtered_tasks.attempt - 1 END AS last_attempt
      FROM filtered_tasks CROSS JOIN windowed
     WHERE windowed.group_by = 'worker' OR windowed.worker_filter IS NOT NULL
  ), worker_tasks AS NOT MATERIALIZED (
    SELECT candidate.task_id, candidate.updated_at, candidate.queue_name, candidate.state,
           COALESCE(candidate.worker_id,
             CASE WHEN candidate.wait_name IS NOT NULL THEN (
               SELECT permit.worker_id FROM workhorse.dashboard_checkpoint_permit_v1 permit
                WHERE permit.task_id = candidate.task_id
             ) END,
             CASE WHEN candidate.wait_name IS NOT NULL THEN (
               SELECT wait.worker_id FROM workhorse.dashboard_task_wait_v1 wait
                WHERE wait.task_id = candidate.task_id AND wait.wait_name = candidate.wait_name
             ) END,
             CASE WHEN candidate.last_attempt > 0 THEN (
               SELECT history.worker_id
                 FROM workhorse.dashboard_attempt_history_v1 history
                WHERE history.task_id = candidate.task_id AND history.attempt <= candidate.last_attempt
                ORDER BY history.attempt DESC LIMIT 1
             ) END, 'unassigned') AS worker_id
      FROM worker_candidates candidate
  ), grouped_activity AS (
    SELECT date_bin(make_interval(secs => windowed.bucket_seconds), filtered_tasks.updated_at,
                    timestamp '2000-01-01' AT TIME ZONE 'UTC') AS bucket_start,
           CASE windowed.group_by
             WHEN 'queue' THEN filtered_tasks.queue_name
             WHEN 'task' THEN filtered_tasks.task_type
             WHEN 'status' THEN filtered_tasks.state
           END AS group_key,
           count(*)::integer AS count
      FROM filtered_tasks CROSS JOIN windowed
     WHERE NOT v_needs_worker
     GROUP BY 1, 2
    UNION ALL
    SELECT date_bin(make_interval(secs => windowed.bucket_seconds), worker_tasks.updated_at,
                    timestamp '2000-01-01' AT TIME ZONE 'UTC') AS bucket_start,
           CASE windowed.group_by
             WHEN 'queue' THEN worker_tasks.queue_name
             WHEN 'task' THEN (
               SELECT identity.task_type FROM workhorse.dashboard_task_v1 identity
                WHERE identity.id = worker_tasks.task_id
             )
             WHEN 'status' THEN worker_tasks.state
             WHEN 'worker' THEN worker_tasks.worker_id
           END AS group_key,
           count(*)::integer AS count
      FROM worker_tasks CROSS JOIN windowed
     WHERE windowed.worker_filter IS NULL OR worker_tasks.worker_id = windowed.worker_filter
     GROUP BY 1, 2
  ), buckets AS (
    SELECT generate_series(
             date_bin(make_interval(secs => windowed.bucket_seconds),
                      v_start,
                      timestamp '2000-01-01' AT TIME ZONE 'UTC')
               + make_interval(secs => windowed.bucket_seconds),
             date_bin(make_interval(secs => windowed.bucket_seconds), windowed.captured_at,
                      timestamp '2000-01-01' AT TIME ZONE 'UTC'),
             make_interval(secs => windowed.bucket_seconds)
           ) AS bucket_start
      FROM windowed
  ), activity_groups AS (
    SELECT DISTINCT group_key FROM grouped_activity WHERE group_key IS NOT NULL
  ), activity_buckets AS (
    SELECT buckets.bucket_start,
           COALESCE(jsonb_object_agg(grouped_activity.group_key, grouped_activity.count)
                    FILTER (WHERE grouped_activity.group_key IS NOT NULL), '{}'::jsonb) AS counts
      FROM buckets
      LEFT JOIN grouped_activity ON grouped_activity.bucket_start = buckets.bucket_start
     GROUP BY buckets.bucket_start
  )
  SELECT jsonb_build_object(
    'capturedAt', workhorse.dashboard_iso_v1(windowed.captured_at),
    'filter', windowed.filter, 'period', windowed.period, 'groupBy', windowed.group_by,
    'bucketSeconds', windowed.bucket_seconds,
    'groups', COALESCE((
      SELECT jsonb_agg(group_key ORDER BY group_key) FROM activity_groups
    ), '[]'::jsonb),
    'buckets', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               'bucketStart', workhorse.dashboard_iso_v1(bucket_start), 'counts', counts)
               ORDER BY bucket_start)
        FROM activity_buckets
    ), '[]'::jsonb))
    INTO v_result
    FROM windowed;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.preview_checkpoint_fork_v1(
  p_source_task_id uuid, p_checkpoint_name text
) RETURNS TABLE (status text, input_fingerprint text, confirmation text)
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_source record;
  v_checkpoint record;
BEGIN
  IF p_source_task_id IS NULL OR p_checkpoint_name IS NULL
     OR char_length(p_checkpoint_name) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'source_task_id and a checkpoint name of 1 to 200 characters are required';
  END IF;
  SELECT task.queue_name, task.task_type, task.handler_version, task.budget_name, task.budget_cost,
         outcome.state, outcome.current_attempt,
         outcome.fence_token, task.fork_history_tracked, control.tier
    INTO v_source
    FROM workhorse.task task
    LEFT JOIN workhorse.task_outcome outcome ON outcome.task_id = task.id
    LEFT JOIN workhorse.queue_control control ON control.queue_name = task.queue_name
   WHERE task.id = p_source_task_id;
  IF NOT FOUND THEN
    status := 'not_found';
  ELSIF v_source.state IS DISTINCT FROM 'failed' THEN
    status := 'not_full_failed';
  ELSIF EXISTS (SELECT FROM workhorse.task_checkpoint_fork WHERE owner_task_id = p_source_task_id) THEN
    status := 'already_forked';
  ELSIF v_source.tier = 'fast' THEN
    status := 'fast_queue';
  ELSIF ARRAY(SELECT version FROM workhorse.schema_version) <> ARRAY[138] THEN
    status := 'unsupported_schema';
  ELSIF v_source.fork_history_tracked IS NOT TRUE OR v_source.current_attempt <> 1
     OR EXISTS (SELECT FROM workhorse.pending_child_cancellation WHERE child_task_id = p_source_task_id)
     OR EXISTS (SELECT FROM workhorse.task_child WHERE parent_task_id = p_source_task_id)
     OR EXISTS (SELECT FROM workhorse.task_child WHERE child_task_id = p_source_task_id)
     OR EXISTS (SELECT FROM workhorse.task_signal_inbox WHERE task_id = p_source_task_id)
     OR EXISTS (SELECT FROM workhorse.task_continuation WHERE task_id = p_source_task_id)
     OR EXISTS (SELECT FROM workhorse.task_fork_barrier WHERE task_id = p_source_task_id)
     OR EXISTS (SELECT FROM workhorse.task_permit_suspension WHERE task_id = p_source_task_id)
     OR octet_length(v_source.task_type) > 256 OR octet_length(v_source.queue_name) > 256
     OR EXISTS (SELECT FROM workhorse.task_wait WHERE task_id = p_source_task_id)
     OR EXISTS (SELECT FROM workhorse.task_signal_wait WHERE task_id = p_source_task_id)
     OR EXISTS (SELECT FROM workhorse.task_human_wait WHERE task_id = p_source_task_id)
     OR EXISTS (SELECT FROM workhorse.task_runtime WHERE task_id = p_source_task_id)
     OR EXISTS (SELECT FROM workhorse.task_checkpoint WHERE task_id = p_source_task_id OFFSET 1) THEN
    status := 'unsupported_history';
  ELSE
    SELECT checkpoint.input_fingerprint, checkpoint.worker_id INTO v_checkpoint
      FROM workhorse.task_checkpoint checkpoint
     WHERE checkpoint.task_id = p_source_task_id AND checkpoint.checkpoint_name = p_checkpoint_name COLLATE "C"
       AND checkpoint.attempt = 1 AND checkpoint.fence_token = v_source.fence_token
       AND checkpoint.input_fingerprint COLLATE "C" ~ '^[0-9a-f]{64}$';
    IF NOT FOUND OR NOT EXISTS (
      SELECT FROM workhorse.attempt_history history
       WHERE history.task_id = p_source_task_id AND history.attempt = 1
         AND history.fence_token = v_source.fence_token AND history.worker_id = v_checkpoint.worker_id COLLATE "C"
         AND history.outcome = 'failed'
    ) OR EXISTS (SELECT FROM workhorse.attempt_history WHERE task_id = p_source_task_id OFFSET 1) THEN
      status := 'unverified_checkpoint';
    ELSE
      PERFORM workhorse.check_budget_burst_internal_v1(v_source.budget_name, v_source.budget_cost);
      status := 'eligible';
      input_fingerprint := v_checkpoint.input_fingerprint;
      confirmation := workhorse.sha256_hex_v1(jsonb_build_array(
        p_source_task_id, p_checkpoint_name, input_fingerprint, 1, v_source.fence_token,
        v_checkpoint.worker_id, v_source.budget_name, v_source.budget_cost,
        v_source.queue_name, v_source.task_type, v_source.handler_version
      )::text);
    END IF;
  END IF;
  RETURN NEXT;
END;
$$;
