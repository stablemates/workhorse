-- workhorse-migration: {"kind":"additive"}

-- The task list search compared its text with each task, so a rare text read the full history. It
-- now selects queue names, task types, and a range of task IDs, which existing indexes answer. A
-- text in the middle or at the end of a task ID no longer matches. Both listings keep their suffix
-- (ADR 0109): the arguments and the result do not change, and no document or fixture stated that a
-- task search matches inside an ID. The change adds no routing field,
-- admission rule or durable record, so the fork preview accepts schema 147 (ADR 0145).

-- What a task list search selects. The search matches a queue name or a task type that contains the
-- text, and a task ID that is equal to the text or starts with it. The routing projection has one
-- index seek for each distinct name, so the names are matched here and the caller seeks only the
-- tasks of the names that match. The seeks have no count limit: a limit would hide tasks silently,
-- and the read time bound of the host ends a read that takes too long. id_from is null when the text
-- is not the start of a UUID.
CREATE OR REPLACE FUNCTION workhorse.dashboard_task_search_internal_v1(p_search text)
RETURNS TABLE (queue_names text[], task_types text[], id_from uuid, id_to uuid)
LANGUAGE plpgsql
STABLE
SET jit = off
AS $$
DECLARE
  v_filter text := '%' || replace(replace(replace(replace(
    p_search, '!', '!!'), '%', '!%'), '_', '!_'), '*', '%') || '%';
  v_id text := lower(rtrim(p_search, '*'));
BEGIN
  WITH RECURSIVE queue_scan AS (
    SELECT (SELECT min(query_row.queue_name) FROM workhorse.dashboard_task_query_v1 query_row) AS value
    UNION ALL
    SELECT (SELECT min(query_row.queue_name) FROM workhorse.dashboard_task_query_v1 query_row
             WHERE query_row.queue_name > queue_scan.value)
      FROM queue_scan WHERE queue_scan.value IS NOT NULL
  )
  SELECT COALESCE(array_agg(value), '{}') INTO queue_names
    FROM queue_scan WHERE value ILIKE v_filter ESCAPE '!';
  WITH RECURSIVE type_scan AS (
    SELECT (SELECT min(query_row.task_type) FROM workhorse.dashboard_task_query_v1 query_row) AS value
    UNION ALL
    SELECT (SELECT min(query_row.task_type) FROM workhorse.dashboard_task_query_v1 query_row
             WHERE query_row.task_type > type_scan.value)
      FROM type_scan WHERE type_scan.value IS NOT NULL
  )
  SELECT COALESCE(array_agg(value), '{}') INTO task_types
    FROM type_scan WHERE value ILIKE v_filter ESCAPE '!';
  -- A text that becomes a UUID when zeros complete it is the start of a UUID.
  IF v_id <> '' AND char_length(v_id) <= 36
     AND v_id || substr('00000000-0000-0000-0000-000000000000', char_length(v_id) + 1)
         ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    id_from := (v_id || substr('00000000-0000-0000-0000-000000000000', char_length(v_id) + 1))::uuid;
    id_to := (v_id || substr('ffffffff-ffff-ffff-ffff-ffffffffffff', char_length(v_id) + 1))::uuid;
  END IF;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_tasks_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET jit = off
AS $$
DECLARE
  v_scope text := '';
  v_scope_from text := 'FROM workhorse.dashboard_task_v1 j';
  v_search record;
  v_search_scope text := '';
  v_query text;
  v_result jsonb;
BEGIN
  -- The search becomes the names and the ID range that it selects, so an index answers it. A search
  -- that selects nothing becomes a constant, and PostgreSQL then reads no task.
  SELECT NULL::text[] AS queue_names, NULL::text[] AS task_types, NULL::uuid AS id_from,
         NULL::uuid AS id_to INTO v_search;
  IF NULLIF(p_input->>'search', '') IS NOT NULL THEN
    SELECT * INTO v_search FROM workhorse.dashboard_task_search_internal_v1(p_input->>'search');
    v_search_scope := concat_ws(' OR ',
      CASE WHEN v_search.queue_names <> '{}' THEN 'query_row.queue_name = ANY($2)' END,
      CASE WHEN v_search.task_types <> '{}' THEN 'query_row.task_type = ANY($3)' END,
      CASE WHEN v_search.id_from IS NOT NULL
           THEN 'query_row.task_id BETWEEN $4 AND $5' END);
    v_search_scope := ' AND (' || COALESCE(NULLIF(v_search_scope, ''), 'false') || ')';
  END IF;
  IF cardinality(workhorse.dashboard_tag_filter_v1(p_input->'tags')) > 0 THEN
    v_scope := $scope$task_scope AS (
    SELECT j.id FROM workhorse.dashboard_task_v1 j
     WHERE j.tags && workhorse.dashboard_tag_filter_v1($1->'tags')
  ), $scope$;
  ELSIF NULLIF(p_input->>'queue', '') IS NOT NULL
     OR NULLIF(p_input->>'taskType', '') IS NOT NULL
     OR v_search_scope <> '' THEN
    v_scope := $scope$task_scope AS (
    SELECT query_row.task_id AS id FROM workhorse.dashboard_task_query_v1 query_row
     WHERE (NULLIF($1->>'queue', '') IS NULL
            OR query_row.queue_name = NULLIF($1->>'queue', ''))
       AND (NULLIF($1->>'taskType', '') IS NULL
            OR query_row.task_type = NULLIF($1->>'taskType', ''))__search_scope__
  ), $scope$;
    v_scope := replace(v_scope, '__search_scope__', v_search_scope);
  END IF;
  IF v_scope <> '' THEN
    v_scope_from := 'FROM task_scope
      JOIN workhorse.dashboard_task_v1 j ON j.id = task_scope.id';
  END IF;
  v_query := replace(replace($query$
  WITH parameters AS (
    SELECT COALESCE(NULLIF($1->>'filter', ''), 'all') AS filter,
           NULLIF($1->>'queue', '') AS queue_filter,
           NULLIF($1->>'worker', '') AS worker_filter,
           NULLIF($1->>'taskType', '') AS type_filter,
           NULLIF($1->>'priority', '')::integer AS priority_filter,
           workhorse.dashboard_tag_filter_v1($1->'tags') AS tag_filter,
           NULLIF($1->>'search', '') AS search,
           COALESCE(NULLIF($1->>'page', '')::integer, 1) AS page,
           COALESCE(NULLIF($1->>'pageSize', '')::integer, 50) AS page_size,
           COALESCE(NULLIF($1->>'sort', ''), 'updated') AS sort,
           COALESCE(NULLIF($1->>'count', ''), 'none') AS count_mode,
           COALESCE(($1->>'canCompleteHumanWait')::boolean, false)
             AS can_complete_human_wait
  ), __task_scope__task_rows AS (
    SELECT j.id, j.queue_name AS queue, j.task_type AS type, j.priority,
           COALESCE(r.state, o.state) AS state,
           COALESCE(r.current_attempt, o.current_attempt) AS attempt,
           j.tags, r.worker_id AS current_worker_id, r.wait_name,
           COALESCE(r.updated_at, o.updated_at, j.created_at) AS updated_at
      __scope_from__
      LEFT JOIN workhorse.dashboard_task_runtime_v1 r ON r.task_id = j.id
      LEFT JOIN workhorse.dashboard_task_outcome_v1 o ON o.task_id = j.id
  -- The statement names filtered two times in each request: in candidate_ids and in the
  -- exact-count branch of `total`, which the plan keeps also when the request asks for no count.
  -- Thus PostgreSQL materializes filtered for each request, and the limit of candidate_ids cannot
  -- reach the filter. A request with no tag, queue, task type, or search therefore reads each
  -- task. The SPA uses dashboard_tasks_cursor_v1, and the read time bound of each host ends a long
  -- read.
  ), filtered AS (
    SELECT task_rows.* FROM task_rows CROSS JOIN parameters
     WHERE CASE parameters.filter
       WHEN 'blocked' THEN task_rows.state = 'blocked'
       WHEN 'waiting' THEN EXISTS (
         SELECT 1 FROM workhorse.dashboard_signal_wait_v1 signal_wait
          WHERE signal_wait.task_id = task_rows.id
         UNION ALL
         SELECT 1 FROM workhorse.dashboard_human_wait_v1 human_wait
          WHERE human_wait.task_id = task_rows.id
       )
       WHEN 'scheduled' THEN task_rows.state = 'scheduled'
       WHEN 'retried' THEN task_rows.attempt > 1
       WHEN 'queued' THEN task_rows.state = 'ready'
       WHEN 'running' THEN task_rows.state = 'active'
       WHEN 'completed' THEN task_rows.state = 'succeeded'
       WHEN 'discarded' THEN task_rows.state = 'failed'
       WHEN 'canceled' THEN task_rows.state = 'canceled'
       ELSE true
     END
       AND (parameters.queue_filter IS NULL OR task_rows.queue = parameters.queue_filter)
       AND (parameters.worker_filter IS NULL OR COALESCE(
         task_rows.current_worker_id,
         CASE WHEN task_rows.wait_name IS NOT NULL THEN (
           SELECT permit.worker_id FROM workhorse.dashboard_checkpoint_permit_v1 permit
            WHERE permit.task_id = task_rows.id
         ) END,
         (
           SELECT wait.worker_id FROM workhorse.dashboard_task_wait_v1 wait
            WHERE wait.task_id = task_rows.id AND wait.wait_name = task_rows.wait_name
         ),
         (
           SELECT history.worker_id FROM workhorse.dashboard_attempt_history_v1 history
            WHERE history.task_id = task_rows.id
            ORDER BY history.attempt DESC LIMIT 1
         )
       ) = parameters.worker_filter)
       AND (parameters.type_filter IS NULL OR task_rows.type = parameters.type_filter)
       AND (parameters.priority_filter IS NULL OR task_rows.priority = parameters.priority_filter)
       AND (cardinality(parameters.tag_filter) = 0 OR task_rows.tags && parameters.tag_filter)
       AND (parameters.search IS NULL OR task_rows.queue = ANY($2) OR task_rows.type = ANY($3)
            OR task_rows.id BETWEEN $4 AND $5)
  -- Offset paging already reads every row up to the page, so counting those rows plus one costs
  -- nothing more and answers what a pager asks: the total when it is this small, and otherwise that
  -- one more page exists. The exact count over every matching task stays behind "count": "exact".
  ), candidate_ids AS MATERIALIZED (
    SELECT filtered.id, filtered.priority, filtered.updated_at, parameters.worker_filter
      FROM filtered CROSS JOIN parameters
     ORDER BY CASE WHEN parameters.sort = 'priority' THEN priority END DESC,
              updated_at DESC, id DESC
     LIMIT (SELECT page * page_size + 1 FROM parameters)
  ), page_ids AS MATERIALIZED (
    SELECT candidate_ids.* FROM candidate_ids CROSS JOIN parameters
     ORDER BY CASE WHEN parameters.sort = 'priority' THEN priority END DESC,
              updated_at DESC, id DESC
     LIMIT (SELECT page_size FROM parameters)
     OFFSET (SELECT (page - 1) * page_size FROM parameters)
  ), page AS MATERIALIZED (
    SELECT j.id, j.queue_name AS queue, j.task_type AS type, page_ids.priority,
           COALESCE(r.state, o.state) AS state,
           CASE WHEN r.state = 'blocked' THEN 'prerequisite_pending' END AS blocked_reason,
           COALESCE((
             SELECT jsonb_agg(dependency.prerequisite_task_id::text
                              ORDER BY dependency.prerequisite_task_id)
               FROM workhorse.dashboard_task_dependency_v1 dependency
              WHERE dependency.dependent_task_id = j.id AND dependency.released_at IS NULL
           ), '[]'::jsonb) AS prerequisite_task_ids,
           COALESCE(r.current_attempt, o.current_attempt) AS attempt,
           j.max_attempts, j.retry_policy, j.tags,
           COALESCE(r.run_at, o.run_at) AS run_at,
           r.worker_id AS current_worker_id,
           COALESCE(r.worker_id, permit.worker_id, durable_wait.worker_id, attempt_worker.worker_id) AS worker_id,
           o.finished_at, COALESCE(o.error, r.error) AS error, j.created_at,
           page_ids.updated_at,
           r.wait_name, r.cancel_requested_at, r.cancel_requested_by, r.cancel_reason,
           durable_wait.wake_at, durable_wait.mode AS wait_mode,
           signal_wait.deadline_at AS signal_wait_deadline_at,
           human_wait.token_name AS human_wait_name,
           human_wait.context AS human_wait_context,
           human_wait.deadline_at AS human_wait_deadline_at,
           COALESCE(jsonb_typeof(enqueued_event.details->'idempotency') = 'object', false) AS keyed,
           hints.feature_hints
      FROM page_ids
      JOIN workhorse.dashboard_task_v1 j ON j.id = page_ids.id
      LEFT JOIN workhorse.dashboard_task_runtime_v1 r ON r.task_id = j.id
      LEFT JOIN workhorse.dashboard_task_outcome_v1 o ON o.task_id = j.id
      LEFT JOIN workhorse.dashboard_checkpoint_permit_v1 permit ON permit.task_id = j.id
      LEFT JOIN workhorse.dashboard_task_wait_v1 durable_wait
        ON durable_wait.task_id = j.id AND durable_wait.wait_name = r.wait_name
      LEFT JOIN workhorse.dashboard_signal_wait_v1 signal_wait
        ON signal_wait.task_id = j.id AND signal_wait.signal_name = r.wait_name
      LEFT JOIN workhorse.dashboard_human_wait_v1 human_wait
        ON human_wait.task_id = j.id AND human_wait.token_name = r.wait_name
      LEFT JOIN LATERAL (
        SELECT event.details FROM workhorse.dashboard_task_event_v1 event
         WHERE event.task_id = j.id AND event.event_type = 'enqueued'
           AND event.occurred_at >= j.created_at
           AND event.occurred_at <= statement_timestamp()
         ORDER BY event.occurred_at, event.event_id LIMIT 1
      ) enqueued_event ON true
      CROSS JOIN LATERAL workhorse.dashboard_task_feature_hints_v1(
        j.id, CASE WHEN r.state = 'active' THEN j.created_at END,
        j.deadline_at, j.execution_timeout_ms, j.concurrency_key IS NOT NULL,
        j.budget_name, j.budget_cost, r.queue_name, enqueued_event.details) hints
      LEFT JOIN LATERAL (
        SELECT history.worker_id FROM workhorse.dashboard_attempt_history_v1 history
         WHERE history.task_id = j.id ORDER BY history.attempt DESC LIMIT 1
      ) attempt_worker ON page_ids.worker_filter IS NOT NULL
  )
  SELECT jsonb_build_object(
    'capturedAt', workhorse.dashboard_iso_v1(clock_timestamp()),
    'canCompleteHumanWait', parameters.can_complete_human_wait,
    'filter', parameters.filter,
    'queue', parameters.queue_filter,
    'worker', parameters.worker_filter,
    'taskType', parameters.type_filter,
    'priority', parameters.priority_filter,
    'sort', parameters.sort,
    'tags', to_jsonb(parameters.tag_filter),
    'search', parameters.search,
    'page', parameters.page,
    'pageSize', parameters.page_size,
    'count', parameters.count_mode,
    'hasMore', (SELECT count(*) FROM candidate_ids) > parameters.page * parameters.page_size,
    'total', CASE WHEN parameters.count_mode = 'exact' THEN (SELECT count(*) FROM filtered)
      ELSE (SELECT count(*) FROM candidate_ids) END,
    'tasks', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', id::text, 'queue', queue, 'type', type, 'priority', priority, 'state', state,
        'blockedReason', blocked_reason, 'prerequisiteTaskIds', prerequisite_task_ids,
        'attempt', attempt, 'maxAttempts', max_attempts, 'retryPolicy', retry_policy, 'tags', tags,
        'keyed', keyed, 'enqueueMode', feature_hints->>'enqueueMode',
        'featureHints', feature_hints,
        'cancellation', CASE WHEN cancel_requested_at IS NULL THEN NULL ELSE jsonb_build_object(
          'requestedAt', workhorse.dashboard_iso_v1(cancel_requested_at),
          'requestedBy', NULLIF(cancel_requested_by, ''),
          'reason', NULLIF(cancel_reason, '')) END,
        'runAt', workhorse.dashboard_iso_v1(run_at), 'workerId', current_worker_id,
        'lastWorkerId', worker_id, 'finishedAt', workhorse.dashboard_iso_v1(finished_at),
        'errorMessage', error->>'message', 'createdAt', workhorse.dashboard_iso_v1(created_at),
        'updatedAt', workhorse.dashboard_iso_v1(updated_at), 'durability', NULL,
        'waitName', wait_name, 'wakeAt', workhorse.dashboard_iso_v1(wake_at),
        'wait', CASE WHEN wait_name IS NOT NULL AND wake_at IS NOT NULL AND wait_mode IS NOT NULL
          THEN jsonb_build_object('name', wait_name,
                                  'wakeAt', workhorse.dashboard_iso_v1(wake_at),
                                  'mode', wait_mode) END,
        'signalWait', CASE WHEN wait_name IS NOT NULL AND signal_wait_deadline_at IS NOT NULL
          THEN jsonb_build_object('name', wait_name,
                                  'deadlineAt',
                                  workhorse.dashboard_iso_v1(signal_wait_deadline_at)) END,
        'humanWait', CASE WHEN human_wait_name IS NOT NULL AND human_wait_deadline_at IS NOT NULL
          THEN jsonb_build_object('name', human_wait_name,
                                  'quickAction',
                                  workhorse.dashboard_human_wait_quick_action_v1(human_wait_context),
                                  'deadlineAt',
                                  workhorse.dashboard_iso_v1(human_wait_deadline_at)) END
      ) ORDER BY CASE WHEN parameters.sort = 'priority' THEN priority END DESC,
                 updated_at DESC, id DESC)
        FROM page CROSS JOIN parameters
    ), '[]'::jsonb)
  ) FROM parameters;
$query$, '__task_scope__', v_scope), '__scope_from__', v_scope_from);
  EXECUTE v_query INTO v_result USING p_input,
    v_search.queue_names, v_search.task_types, v_search.id_from, v_search.id_to;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_tasks_cursor_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET jit = off
AS $$
DECLARE
  v_page_size integer := COALESCE(NULLIF(p_input->>'pageSize', '')::integer, 50);
  v_backwards boolean := COALESCE(p_input->>'direction', 'next') = 'previous';
  v_priority boolean := COALESCE(p_input->>'sort', 'updated') = 'priority';
  v_order text;
  v_cursor text := 'true';
  v_comparison text;
  v_scope text := '';
  v_worker boolean := NULLIF(p_input->>'worker', '') IS NOT NULL;
  v_window text := '';
  v_search record;
  v_search_scope text := '';
  v_walk boolean := false;
  v_matches integer;
  v_probe_size integer;
  v_search_filter text := '';
  v_probe text;
  v_query text;
  v_result jsonb;
BEGIN
  -- Only fixed SQL fragments enter the query. Values stay in the bound JSON parameter.
  -- A custom plan can simplify absent filters and seek the terminal update-time index.
  -- The search becomes the names and the ID range that it selects, so an index answers it. A search
  -- that selects nothing becomes a constant, and PostgreSQL then reads no task.
  SELECT NULL::text[] AS queue_names, NULL::text[] AS task_types, NULL::uuid AS id_from,
         NULL::uuid AS id_to INTO v_search;
  IF NULLIF(p_input->>'search', '') IS NOT NULL THEN
    SELECT * INTO v_search FROM workhorse.dashboard_task_search_internal_v1(p_input->>'search');
    v_search_scope := concat_ws(' OR ',
      CASE WHEN v_search.queue_names <> '{}' THEN 'query_row.queue_name = ANY($3)' END,
      CASE WHEN v_search.task_types <> '{}' THEN 'query_row.task_type = ANY($4)' END,
      CASE WHEN v_search.id_from IS NOT NULL
           THEN 'query_row.task_id BETWEEN $5 AND $6' END);
    v_search_scope := ' AND (' || COALESCE(NULLIF(v_search_scope, ''), 'false') || ')';
  END IF;
  v_order := CASE WHEN v_priority THEN 'priority ' || CASE WHEN v_backwards THEN 'ASC, ' ELSE 'DESC, ' END ELSE '' END
    || CASE WHEN v_backwards THEN 'updated_at ASC, id ASC' ELSE 'updated_at DESC, id DESC' END;
  v_comparison := CASE WHEN v_backwards THEN ' > ' ELSE ' < ' END;
  IF p_input->'cursor' IS NOT NULL AND p_input->'cursor' <> 'null'::jsonb THEN
    v_cursor := CASE WHEN v_priority THEN '(priority, updated_at, id)' ELSE '(updated_at, id)' END
      || v_comparison || '(' || CASE WHEN v_priority THEN '($1->''cursor''->>''priority'')::integer, ' ELSE '' END
      || '($1->''cursor''->>''updatedAt'')::timestamptz, ($1->''cursor''->>''id'')::uuid)';
  END IF;
  v_query := replace(replace($query$
WITH parameters AS NOT MATERIALIZED (
    SELECT COALESCE($1->>'count', 'none') AS count_mode,
           COALESCE($1->>'direction', 'next') = 'previous' AS backwards,
           ($1->'cursor'->>'id')::uuid AS cursor_id,
           ($1->'cursor'->>'updatedAt')::timestamptz AS cursor_updated_at,
           ($1->'cursor'->>'priority')::integer AS cursor_priority,
           COALESCE(NULLIF($1->>'filter', ''), 'all') AS filter,
           NULLIF($1->>'queue', '') AS queue_filter,
           NULLIF($1->>'worker', '') AS worker_filter,
           NULLIF($1->>'taskType', '') AS type_filter,
           NULLIF($1->>'priority', '')::integer AS priority_filter,
           workhorse.dashboard_tag_filter_v1($1->'tags') AS tag_filter,
           NULLIF($1->>'search', '') AS search,
           COALESCE(NULLIF($1->>'page', '')::integer, 1) AS page,
           $2::integer AS page_size,
           COALESCE(NULLIF($1->>'sort', ''), 'updated') AS sort,
           COALESCE(($1->>'canCompleteHumanWait')::boolean, false)
             AS can_complete_human_wait
  ), __worker_scope__positions AS NOT MATERIALIZED (
    SELECT r.task_id, r.state, r.current_attempt, r.worker_id, r.wait_name, r.updated_at
      FROM workhorse.dashboard_task_runtime_v1 r
__runtime_scope__
    UNION ALL
    SELECT o.task_id, o.state, o.current_attempt, NULL::text, NULL::text, o.updated_at
      FROM workhorse.dashboard_task_outcome_v1 o
__outcome_scope__
__window__
  ), task_rows AS NOT MATERIALIZED (
    SELECT positions.task_id AS id, j.queue_name AS queue, j.task_type AS type, j.priority,
           positions.state, positions.current_attempt AS attempt, j.tags,
           positions.worker_id AS current_worker_id, positions.wait_name, positions.updated_at
      FROM positions
      JOIN workhorse.dashboard_task_v1 j ON j.id = positions.task_id
  ), filtered AS NOT MATERIALIZED (
    SELECT task_rows.* FROM task_rows CROSS JOIN parameters
     WHERE CASE parameters.filter
       WHEN 'blocked' THEN task_rows.state = 'blocked'
       WHEN 'waiting' THEN EXISTS (
         SELECT 1 FROM workhorse.dashboard_signal_wait_v1 signal_wait
          WHERE signal_wait.task_id = task_rows.id
         UNION ALL
         SELECT 1 FROM workhorse.dashboard_human_wait_v1 human_wait
          WHERE human_wait.task_id = task_rows.id
       )
       WHEN 'scheduled' THEN task_rows.state = 'scheduled'
       WHEN 'retried' THEN task_rows.attempt > 1
       WHEN 'queued' THEN task_rows.state = 'ready'
       WHEN 'running' THEN task_rows.state = 'active'
       WHEN 'completed' THEN task_rows.state = 'succeeded'
       WHEN 'discarded' THEN task_rows.state = 'failed'
       WHEN 'canceled' THEN task_rows.state = 'canceled'
       ELSE true
     END
       AND (parameters.queue_filter IS NULL OR task_rows.queue = parameters.queue_filter)
       AND (parameters.worker_filter IS NULL OR COALESCE(
         task_rows.current_worker_id,
         CASE WHEN task_rows.wait_name IS NOT NULL THEN (
           SELECT permit.worker_id FROM workhorse.dashboard_checkpoint_permit_v1 permit
            WHERE permit.task_id = task_rows.id
         ) END,
         (
           SELECT wait.worker_id FROM workhorse.dashboard_task_wait_v1 wait
            WHERE wait.task_id = task_rows.id AND wait.wait_name = task_rows.wait_name
         ),
         (
           SELECT history.worker_id FROM workhorse.dashboard_attempt_history_v1 history
            WHERE history.task_id = task_rows.id
            ORDER BY history.attempt DESC LIMIT 1
         )
       ) = parameters.worker_filter)
       AND (parameters.type_filter IS NULL OR task_rows.type = parameters.type_filter)
       AND (parameters.priority_filter IS NULL OR task_rows.priority = parameters.priority_filter)
       AND (cardinality(parameters.tag_filter) = 0 OR task_rows.tags && parameters.tag_filter)__search_filter__
  ), candidates AS MATERIALIZED (
    SELECT filtered.id, filtered.priority, filtered.updated_at, parameters.worker_filter
      FROM filtered CROSS JOIN parameters
     WHERE __cursor__
     ORDER BY __order__
     LIMIT $2 + 1
  ), page_ids AS MATERIALIZED (
    SELECT candidates.* FROM candidates CROSS JOIN parameters
     ORDER BY __order__
     LIMIT $2
  ), page AS MATERIALIZED (
    SELECT j.id, j.queue_name AS queue, j.task_type AS type, page_ids.priority,
           COALESCE(r.state, o.state) AS state,
           CASE WHEN r.state = 'blocked' THEN 'prerequisite_pending' END AS blocked_reason,
           COALESCE((
             SELECT jsonb_agg(dependency.prerequisite_task_id::text
                              ORDER BY dependency.prerequisite_task_id)
               FROM workhorse.dashboard_task_dependency_v1 dependency
              WHERE dependency.dependent_task_id = j.id AND dependency.released_at IS NULL
           ), '[]'::jsonb) AS prerequisite_task_ids,
           COALESCE(r.current_attempt, o.current_attempt) AS attempt,
           j.max_attempts, j.retry_policy, j.tags,
           COALESCE(r.run_at, o.run_at) AS run_at,
           r.worker_id AS current_worker_id,
           COALESCE(r.worker_id, permit.worker_id, durable_wait.worker_id, attempt_worker.worker_id) AS worker_id,
           o.finished_at, COALESCE(o.error, r.error) AS error, j.created_at,
           page_ids.updated_at,
           r.wait_name, r.cancel_requested_at, r.cancel_requested_by, r.cancel_reason,
           durable_wait.wake_at, durable_wait.mode AS wait_mode,
           signal_wait.deadline_at AS signal_wait_deadline_at,
           human_wait.token_name AS human_wait_name,
           human_wait.context AS human_wait_context,
           human_wait.deadline_at AS human_wait_deadline_at,
           COALESCE(jsonb_typeof(enqueued_event.details->'idempotency') = 'object', false) AS keyed,
           hints.feature_hints
      FROM page_ids
      JOIN workhorse.dashboard_task_v1 j ON j.id = page_ids.id
      LEFT JOIN workhorse.dashboard_task_runtime_v1 r ON r.task_id = j.id
      LEFT JOIN workhorse.dashboard_task_outcome_v1 o ON o.task_id = j.id
      LEFT JOIN workhorse.dashboard_checkpoint_permit_v1 permit ON permit.task_id = j.id
      LEFT JOIN workhorse.dashboard_task_wait_v1 durable_wait
        ON durable_wait.task_id = j.id AND durable_wait.wait_name = r.wait_name
      LEFT JOIN workhorse.dashboard_signal_wait_v1 signal_wait
        ON signal_wait.task_id = j.id AND signal_wait.signal_name = r.wait_name
      LEFT JOIN workhorse.dashboard_human_wait_v1 human_wait
        ON human_wait.task_id = j.id AND human_wait.token_name = r.wait_name
      LEFT JOIN LATERAL (
        SELECT event.details FROM workhorse.dashboard_task_event_v1 event
         WHERE event.task_id = j.id AND event.event_type = 'enqueued'
           AND event.occurred_at >= j.created_at
           AND event.occurred_at <= statement_timestamp()
         ORDER BY event.occurred_at, event.event_id LIMIT 1
      ) enqueued_event ON true
      CROSS JOIN LATERAL workhorse.dashboard_task_feature_hints_v1(
        j.id, CASE WHEN r.state = 'active' THEN j.created_at END,
        j.deadline_at, j.execution_timeout_ms, j.concurrency_key IS NOT NULL,
        j.budget_name, j.budget_cost, r.queue_name, enqueued_event.details) hints
      LEFT JOIN LATERAL (
        SELECT history.worker_id FROM workhorse.dashboard_attempt_history_v1 history
         WHERE history.task_id = j.id ORDER BY history.attempt DESC LIMIT 1
      ) attempt_worker ON page_ids.worker_filter IS NOT NULL
  )
  SELECT jsonb_build_object(
    'capturedAt', workhorse.dashboard_iso_v1(clock_timestamp()),
    'canCompleteHumanWait', parameters.can_complete_human_wait,
    'filter', parameters.filter,
    'queue', parameters.queue_filter,
    'worker', parameters.worker_filter,
    'taskType', parameters.type_filter,
    'priority', parameters.priority_filter,
    'sort', parameters.sort,
    'tags', to_jsonb(parameters.tag_filter),
    'search', parameters.search,
    'page', parameters.page,
    'pageSize', parameters.page_size,
    'count', parameters.count_mode,
    'total', CASE WHEN parameters.count_mode = 'exact' THEN (SELECT count(*) FROM filtered) END,
    'nextCursor', CASE WHEN (parameters.backwards AND parameters.cursor_id IS NOT NULL)
      OR (NOT parameters.backwards AND (SELECT count(*) FROM candidates) > parameters.page_size)
      THEN (SELECT jsonb_build_object('id', id::text, 'priority', priority,
        'updatedAt', to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
      FROM page_ids ORDER BY CASE WHEN parameters.sort = 'priority' THEN priority END ASC, updated_at ASC, id ASC LIMIT 1) END,
    'previousCursor', CASE WHEN (NOT parameters.backwards AND parameters.cursor_id IS NOT NULL)
      OR (parameters.backwards AND (SELECT count(*) FROM candidates) > parameters.page_size)
      THEN (SELECT jsonb_build_object('id', id::text, 'priority', priority,
        'updatedAt', to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
      FROM page_ids ORDER BY CASE WHEN parameters.sort = 'priority' THEN priority END DESC, updated_at DESC, id DESC LIMIT 1) END,
    'tasks', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'id', id::text, 'queue', queue, 'type', type, 'priority', priority, 'state', state,
        'blockedReason', blocked_reason, 'prerequisiteTaskIds', prerequisite_task_ids,
        'attempt', attempt, 'maxAttempts', max_attempts, 'retryPolicy', retry_policy, 'tags', tags,
        'keyed', keyed, 'enqueueMode', feature_hints->>'enqueueMode',
        'featureHints', feature_hints,
        'cancellation', CASE WHEN cancel_requested_at IS NULL THEN NULL ELSE jsonb_build_object(
          'requestedAt', workhorse.dashboard_iso_v1(cancel_requested_at),
          'requestedBy', NULLIF(cancel_requested_by, ''),
          'reason', NULLIF(cancel_reason, '')) END,
        'runAt', workhorse.dashboard_iso_v1(run_at), 'workerId', current_worker_id,
        'lastWorkerId', worker_id, 'finishedAt', workhorse.dashboard_iso_v1(finished_at),
        'errorMessage', error->>'message', 'createdAt', workhorse.dashboard_iso_v1(created_at),
        'updatedAt', workhorse.dashboard_iso_v1(updated_at), 'durability', NULL,
        'waitName', wait_name, 'wakeAt', workhorse.dashboard_iso_v1(wake_at),
        'wait', CASE WHEN wait_name IS NOT NULL AND wake_at IS NOT NULL AND wait_mode IS NOT NULL
          THEN jsonb_build_object('name', wait_name,
                                  'wakeAt', workhorse.dashboard_iso_v1(wake_at),
                                  'mode', wait_mode) END,
        'signalWait', CASE WHEN wait_name IS NOT NULL AND signal_wait_deadline_at IS NOT NULL
          THEN jsonb_build_object('name', wait_name,
                                  'deadlineAt',
                                  workhorse.dashboard_iso_v1(signal_wait_deadline_at)) END,
        'humanWait', CASE WHEN human_wait_name IS NOT NULL AND human_wait_deadline_at IS NOT NULL
          THEN jsonb_build_object('name', human_wait_name,
                                  'quickAction',
                                  workhorse.dashboard_human_wait_quick_action_v1(human_wait_context),
                                  'deadlineAt',
                                  workhorse.dashboard_iso_v1(human_wait_deadline_at)) END
      ) ORDER BY CASE WHEN parameters.sort = 'priority' THEN priority END DESC,
                 updated_at DESC, id DESC)
        FROM page CROSS JOIN parameters
    ), '[]'::jsonb)
  ) FROM parameters;
$query$, '__cursor__', v_cursor), '__order__', v_order);
  -- The scope join reads each task that the search selects before it orders them. That is best for a
  -- rare name and worst for a common one. If more than 2,000 tasks match, a probe reads the newest
  -- 2,000 tasks in update order. If they do not fill the page and more than 20,000 tasks match, it
  -- reads the newest 50,000. If one of these reads fills the page, the search stays a filter on the
  -- ordering walk, which then stops early. The probe is the start of the page query, so it applies
  -- each filter that the page applies. The priority order keeps the scope join, because its walk
  -- reads each task. A queue or task-type filter keeps its own scope join.
  IF v_search_scope NOT IN ('', ' AND (false)') AND (v_worker OR NOT v_priority)
     AND NULLIF(p_input->>'queue', '') IS NULL AND NULLIF(p_input->>'taskType', '') IS NULL THEN
    EXECUTE 'SELECT count(*) FROM (SELECT 1 FROM workhorse.dashboard_task_query_v1 query_row'
      || ' WHERE true' || v_search_scope || ' LIMIT 20001) matched'
      INTO v_matches USING p_input, v_page_size,
        v_search.queue_names, v_search.task_types, v_search.id_from, v_search.id_to;
    v_search_filter := replace(replace(replace(v_search_scope,
      'query_row.queue_name', 'task_rows.queue'), 'query_row.task_type', 'task_rows.type'),
      'query_row.task_id', 'task_rows.id');
    v_probe := split_part(v_query, '  ), candidates AS', 1) || $probe$
  ) SELECT count(*) > $2 FROM (SELECT 1 FROM filtered LIMIT $2 + 1) matched$probe$;
    v_probe := replace(v_probe, '      FROM positions
', replace(replace(replace($probe$      FROM (
        SELECT * FROM (SELECT every.*, every.task_id AS id FROM positions every) ordered
         WHERE __cursor__ AND __state__
         ORDER BY __order__ LIMIT $7
      ) positions
$probe$, '__cursor__', v_cursor), '__order__', v_order), '__state__',
      CASE p_input->>'filter'
        WHEN 'completed' THEN 'state = ''succeeded''' WHEN 'discarded' THEN 'state = ''failed'''
        WHEN 'canceled' THEN 'state = ''canceled''' WHEN 'queued' THEN 'state = ''ready'''
        WHEN 'running' THEN 'state = ''active''' WHEN 'blocked' THEN 'state = ''blocked'''
        WHEN 'scheduled' THEN 'state = ''scheduled''' WHEN 'retried' THEN 'current_attempt > 1'
        WHEN 'waiting' THEN 'state = ''scheduled'' AND wait_name IS NOT NULL'
        ELSE 'true' END));
    v_probe := replace(replace(replace(replace(replace(v_probe,
      '__runtime_scope__', ''), '__outcome_scope__', ''), '__worker_scope__', ''), '__window__', ''),
      '__search_filter__', v_search_filter);
    -- A worker filter has its own bounded reads below. They start from the newest tasks and then from
    -- the tasks of the worker, so only a rare name also joins its tasks.
    v_walk := v_worker AND v_matches > 2000;
    -- If fewer than 2,000 tasks remain after the cursor, the walk is short even when it does not fill
    -- the page, for example on the way back to the first page. The count ignores the filters: a rare
    -- state must not look like a short walk.
    IF v_matches > 2000 AND v_cursor <> 'true' AND NOT v_worker THEN
      EXECUTE replace(replace($probe$
        SELECT count(*) < 2000 FROM (
          SELECT 1 FROM (
            SELECT task_id AS id, updated_at FROM workhorse.dashboard_task_runtime_v1
            UNION ALL
            SELECT task_id, updated_at FROM workhorse.dashboard_task_outcome_v1
          ) positions
           WHERE __cursor__ ORDER BY __order__ LIMIT 2000
        ) remaining$probe$, '__cursor__', v_cursor), '__order__', v_order)
        INTO v_walk USING p_input;
    END IF;
    FOREACH v_probe_size IN ARRAY ARRAY[2000, 50000] LOOP
      EXIT WHEN v_walk OR v_worker;
      EXIT WHEN v_matches <= CASE v_probe_size WHEN 2000 THEN 2000 ELSE 20000 END;
      EXECUTE v_probe INTO v_walk USING p_input, v_page_size,
        v_search.queue_names, v_search.task_types, v_search.id_from, v_search.id_to, v_probe_size;
    END LOOP;
  END IF;
  -- A queue filter, a task-type filter, or a search joins the routing projection so its index prunes
  -- before the ordering walk reads a task. Absent all three, no join enters the query and the walk
  -- stays on the update-time indexes, which already return the page in order.
  IF NULLIF(p_input->>'queue', '') IS NOT NULL OR NULLIF(p_input->>'taskType', '') IS NOT NULL
     OR (v_search_scope <> '' AND NOT v_walk) THEN
    v_scope := $scope$      JOIN (
        SELECT query_row.task_id FROM workhorse.dashboard_task_query_v1 query_row
         WHERE (NULLIF($1->>'queue', '') IS NULL
                OR query_row.queue_name = NULLIF($1->>'queue', ''))
           AND (NULLIF($1->>'taskType', '') IS NULL
                OR query_row.task_type = NULLIF($1->>'taskType', ''))__search_scope__
      ) task_scope ON task_scope.task_id = __scope_task__$scope$;
    v_scope := replace(v_scope, '__search_scope__', v_search_scope);
  END IF;
  v_query := replace(v_query, '__search_filter__', CASE WHEN v_walk THEN v_search_filter ELSE '' END);
  -- The last worker of a task needs a history lookup for each task. A worker with no recent task
  -- would thus read all retained tasks. First, filter only the newest tasks of the selection. This
  -- fills the page of a worker that runs now, and the update-time indexes give the tasks in order.
  IF v_worker AND NOT v_priority AND COALESCE(p_input->>'count', 'none') <> 'exact' THEN
    v_window := v_scope;
    IF v_cursor <> 'true' THEN
      v_window := v_window || $window$
     WHERE (__scope_alias__.updated_at, __scope_task__)$window$ || v_comparison
        || $window$(($1->'cursor'->>'updatedAt')::timestamptz, ($1->'cursor'->>'id')::uuid)$window$;
    END IF;
    EXECUTE replace(replace(replace(replace(v_query,
        '__worker_scope__', ''),
        '__runtime_scope__',
          replace(replace(v_window, '__scope_task__', 'r.task_id'), '__scope_alias__', 'r')),
        '__outcome_scope__',
          replace(replace(v_window, '__scope_task__', 'o.task_id'), '__scope_alias__', 'o')),
        '__window__',
          CASE WHEN v_backwards THEN 'ORDER BY updated_at ASC, task_id ASC LIMIT 5000'
               ELSE 'ORDER BY updated_at DESC, task_id DESC LIMIT 5000' END)
      INTO v_result USING p_input, v_page_size,
        v_search.queue_names, v_search.task_types, v_search.id_from, v_search.id_to;
    -- A cursor in the read direction proves that the window filled the page. If there is none, the
    -- window can have missed a task, so the read below starts from the worker.
    IF v_result->>(CASE WHEN v_backwards THEN 'previousCursor' ELSE 'nextCursor' END) IS NOT NULL THEN
      RETURN v_result;
    END IF;
  END IF;
  -- Each task that the worker owns, or that it had in an attempt that history retains. The filter
  -- of the listing then removes a task whose last worker is a different one. attempt_history has an
  -- index on worker_id. The fast tier has none, so the views read the fast-tier rows. The statement
  -- uses only dashboard views, so a role that reads only these views needs no new privilege.
  IF v_worker THEN
    v_scope := v_scope || $scope$
      JOIN worker_scope ON worker_scope.task_id = __scope_task__$scope$;
  END IF;
  v_query := replace(v_query, '__worker_scope__', CASE WHEN v_worker THEN $scope$worker_scope AS MATERIALIZED (
    SELECT task_id FROM workhorse.dashboard_attempt_history_v1 WHERE worker_id = $1->>'worker'
    UNION SELECT task_id FROM workhorse.dashboard_task_runtime_v1 WHERE worker_id = $1->>'worker'
    UNION SELECT task_id FROM workhorse.dashboard_checkpoint_permit_v1
           WHERE worker_id = $1->>'worker'
    UNION SELECT task_id FROM workhorse.dashboard_task_wait_v1 WHERE worker_id = $1->>'worker'
  ), $scope$ ELSE '' END);
  v_query := replace(v_query, '__window__', '');
  v_query := replace(v_query, '__runtime_scope__', replace(v_scope, '__scope_task__', 'r.task_id'));
  v_query := replace(v_query, '__outcome_scope__', replace(v_scope, '__scope_task__', 'o.task_id'));
  EXECUTE v_query INTO v_result USING p_input, v_page_size,
    v_search.queue_names, v_search.task_types, v_search.id_from, v_search.id_to;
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
  ELSIF ARRAY(SELECT version FROM workhorse.schema_version) <> ARRAY[147] THEN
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
