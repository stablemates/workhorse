-- workhorse-migration: {"kind":"additive"}

-- The queue, worker, and task type filters of the dashboard accept several values, and a filter menu
-- reads only the values that contain a text. Each function keeps its suffix (ADR 0109): the new input
-- keys are optional, and a request without them gets the same tasks, events, activity, and lists.
-- The change adds no routing field, admission rule or durable record, so the fork preview accepts
-- schema 148 (ADR 0145).

-- The values that one listing filter selects, or null when the request does not filter. A request
-- names one value in the first key, several in the second, or both, and a task passes when it has any
-- of them. The function is immutable, so the planner sees the array as a constant that an index can
-- seek. A blank value selects nothing and does not count as a value.
CREATE OR REPLACE FUNCTION workhorse.dashboard_filter_values_internal_v1(
  p_input jsonb, p_one text, p_many text
) RETURNS text[]
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT NULLIF(ARRAY(
    SELECT DISTINCT value.name FROM (
      SELECT p_input->>p_one AS name
      UNION ALL
      SELECT jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(p_input->p_many) = 'array' THEN p_input->p_many ELSE '[]'::jsonb END)
    ) value
     WHERE value.name <> ''
     ORDER BY value.name
  ), '{}'::text[]);
$$;

-- One menu of matching filter values: at most 50 values that contain the text, in name order. A menu
-- asks again for each text, so each source is bounded. The names of queues, task types, and full-tier
-- workers cost one index seek for each distinct value. The scan stops at 51 matches or after the
-- first 10,000 names. has_more is true when a scan can have missed a match. The fast
-- tier has no index on the worker, so the list reads its active tasks and its newest 10,000 outcomes.
-- The tag list reads the newest 10,000 tasks.
CREATE OR REPLACE FUNCTION workhorse.dashboard_facet_search_internal_v1(
  p_facet text, p_search text, p_configured_workers jsonb
) RETURNS TABLE (names text[], has_more boolean)
LANGUAGE plpgsql
STABLE
SET jit = off
AS $$
DECLARE
  v_search text := lower(btrim(p_search));
  v_scanned constant integer := 10000;
BEGIN
  IF p_facet = 'queues' THEN
    WITH RECURSIVE name_scan AS (
      SELECT (SELECT min(query_row.queue_name) FROM workhorse.dashboard_task_query_v1 query_row) AS value,
             1 AS place
      UNION ALL
      SELECT (SELECT min(query_row.queue_name) FROM workhorse.dashboard_task_query_v1 query_row
               WHERE query_row.queue_name > name_scan.value), name_scan.place + 1
        FROM name_scan WHERE name_scan.value IS NOT NULL AND name_scan.place < v_scanned
    ), queue_values AS (
      (SELECT value FROM name_scan WHERE strpos(lower(value), v_search) > 0 LIMIT 51)
      UNION SELECT queue_name FROM workhorse.dashboard_queue_control_v1
    )
    SELECT array_agg(value ORDER BY value),
           CASE WHEN count(*) > 50 THEN true ELSE (SELECT max(place) = v_scanned FROM name_scan) END
      INTO names, has_more
      FROM (SELECT value FROM queue_values WHERE strpos(lower(value), v_search) > 0 ORDER BY value LIMIT 51) matched;
  ELSIF p_facet = 'taskTypes' THEN
    WITH RECURSIVE name_scan AS (
      SELECT (SELECT min(query_row.task_type) FROM workhorse.dashboard_task_query_v1 query_row) AS value,
             1 AS place
      UNION ALL
      SELECT (SELECT min(query_row.task_type) FROM workhorse.dashboard_task_query_v1 query_row
               WHERE query_row.task_type > name_scan.value), name_scan.place + 1
        FROM name_scan WHERE name_scan.value IS NOT NULL AND name_scan.place < v_scanned
    )
    SELECT array_agg(value ORDER BY value),
           CASE WHEN count(*) > 50 THEN true ELSE (SELECT max(place) = v_scanned FROM name_scan) END
      INTO names, has_more
      FROM (SELECT value FROM name_scan WHERE strpos(lower(value), v_search) > 0 LIMIT 51) matched;
  ELSIF p_facet = 'workers' THEN
    WITH RECURSIVE history_scan AS (
      SELECT (SELECT min(worker_id) FROM workhorse.attempt_history) AS value, 1 AS place
      UNION ALL
      SELECT (SELECT min(history.worker_id) FROM workhorse.attempt_history history
               WHERE history.worker_id > history_scan.value), history_scan.place + 1
        FROM history_scan WHERE history_scan.value IS NOT NULL AND history_scan.place < v_scanned
    ), worker_values AS (
      SELECT jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(p_configured_workers) = 'array'
                    THEN p_configured_workers ELSE '[]'::jsonb END) AS value
      UNION SELECT worker_id FROM workhorse.dashboard_worker_registry_v1
      UNION SELECT worker_id FROM workhorse.task_runtime WHERE state = 'active'
      UNION SELECT worker_id FROM workhorse.fast_task_runtime WHERE state = 'active'
      UNION SELECT newest.worker_id FROM (
        SELECT worker_id FROM workhorse.fast_task_outcome ORDER BY finished_at DESC LIMIT 10000
      ) newest
      UNION (SELECT value FROM history_scan WHERE strpos(lower(value), v_search) > 0 LIMIT 51)
    )
    SELECT array_agg(value ORDER BY value),
           CASE WHEN count(*) > 50 THEN true ELSE (SELECT max(place) = v_scanned FROM history_scan) END
      INTO names, has_more
      FROM (SELECT value FROM worker_values WHERE strpos(lower(value), v_search) > 0 ORDER BY value LIMIT 51) matched;
  ELSIF p_facet = 'tags' THEN
    SELECT array_agg(value ORDER BY value) INTO names
      FROM (
        SELECT DISTINCT tag.value FROM (
          SELECT tags FROM workhorse.dashboard_task_v1 ORDER BY created_at DESC, id DESC LIMIT 10000
        ) newest CROSS JOIN LATERAL unnest(newest.tags) AS tag(value)
         WHERE strpos(lower(tag.value), v_search) > 0
         ORDER BY tag.value LIMIT 51
      ) matched;
  END IF;
  has_more := COALESCE(has_more, false) OR COALESCE(cardinality(names), 0) > 50;
  names := COALESCE(names[1:50], '{}');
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
  v_name_scope text;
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
  -- One condition on the routing projection for the queues, the task types, and the search.
  v_name_scope := CASE WHEN workhorse.dashboard_filter_values_internal_v1(p_input, 'queue', 'queues') IS NULL THEN ''
      ELSE $scope$ AND query_row.queue_name = ANY(
        workhorse.dashboard_filter_values_internal_v1($1, 'queue', 'queues'))$scope$ END
    || CASE WHEN workhorse.dashboard_filter_values_internal_v1(p_input, 'taskType', 'taskTypes') IS NULL THEN ''
      ELSE $scope$ AND query_row.task_type = ANY(
        workhorse.dashboard_filter_values_internal_v1($1, 'taskType', 'taskTypes'))$scope$ END
    || v_search_scope;
  IF cardinality(workhorse.dashboard_tag_filter_v1(p_input->'tags')) > 0 THEN
    v_scope := $scope$task_scope AS (
    SELECT j.id FROM workhorse.dashboard_task_v1 j
     WHERE j.tags && workhorse.dashboard_tag_filter_v1($1->'tags')
  ), $scope$;
  ELSIF v_name_scope <> '' THEN
    v_scope := $scope$task_scope AS (
    SELECT query_row.task_id AS id FROM workhorse.dashboard_task_query_v1 query_row
     WHERE true__name_scope__
  ), $scope$;
    v_scope := replace(v_scope, '__name_scope__', v_name_scope);
  END IF;
  IF v_scope <> '' THEN
    v_scope_from := 'FROM task_scope
      JOIN workhorse.dashboard_task_v1 j ON j.id = task_scope.id';
  END IF;
  v_query := replace(replace($query$
  WITH parameters AS (
    SELECT COALESCE(NULLIF($1->>'filter', ''), 'all') AS filter,
           workhorse.dashboard_filter_values_internal_v1($1, 'queue', 'queues') AS queue_filter,
           workhorse.dashboard_filter_values_internal_v1($1, 'worker', 'workers') AS worker_filter,
           workhorse.dashboard_filter_values_internal_v1($1, 'taskType', 'taskTypes') AS type_filter,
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
       AND (parameters.queue_filter IS NULL OR task_rows.queue = ANY(parameters.queue_filter))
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
       ) = ANY(parameters.worker_filter))
       AND (parameters.type_filter IS NULL OR task_rows.type = ANY(parameters.type_filter))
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
    'queue', NULLIF($1->>'queue', ''),
    'queues', COALESCE(to_jsonb(parameters.queue_filter), '[]'::jsonb),
    'worker', NULLIF($1->>'worker', ''),
    'workers', COALESCE(to_jsonb(parameters.worker_filter), '[]'::jsonb),
    'taskType', NULLIF($1->>'taskType', ''),
    'taskTypes', COALESCE(to_jsonb(parameters.type_filter), '[]'::jsonb),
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
  v_worker boolean := workhorse.dashboard_filter_values_internal_v1(p_input, 'worker', 'workers') IS NOT NULL;
  v_window text := '';
  v_search record;
  v_search_scope text := '';
  v_name_scope text;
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
  -- One condition on the routing projection for the queues, the task types, and the search.
  v_name_scope := CASE WHEN workhorse.dashboard_filter_values_internal_v1(p_input, 'queue', 'queues') IS NULL THEN ''
      ELSE $scope$ AND query_row.queue_name = ANY(
        workhorse.dashboard_filter_values_internal_v1($1, 'queue', 'queues'))$scope$ END
    || CASE WHEN workhorse.dashboard_filter_values_internal_v1(p_input, 'taskType', 'taskTypes') IS NULL THEN ''
      ELSE $scope$ AND query_row.task_type = ANY(
        workhorse.dashboard_filter_values_internal_v1($1, 'taskType', 'taskTypes'))$scope$ END
    || v_search_scope;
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
           workhorse.dashboard_filter_values_internal_v1($1, 'queue', 'queues') AS queue_filter,
           workhorse.dashboard_filter_values_internal_v1($1, 'worker', 'workers') AS worker_filter,
           workhorse.dashboard_filter_values_internal_v1($1, 'taskType', 'taskTypes') AS type_filter,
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
       AND (parameters.queue_filter IS NULL OR task_rows.queue = ANY(parameters.queue_filter))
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
       ) = ANY(parameters.worker_filter))
       AND (parameters.type_filter IS NULL OR task_rows.type = ANY(parameters.type_filter))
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
    'queue', NULLIF($1->>'queue', ''),
    'queues', COALESCE(to_jsonb(parameters.queue_filter), '[]'::jsonb),
    'worker', NULLIF($1->>'worker', ''),
    'workers', COALESCE(to_jsonb(parameters.worker_filter), '[]'::jsonb),
    'taskType', NULLIF($1->>'taskType', ''),
    'taskTypes', COALESCE(to_jsonb(parameters.type_filter), '[]'::jsonb),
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
  -- The scope join reads each task that the names select before it orders them. That is best for a
  -- rare name and worst for a common one. If more than 2,000 tasks match, a probe reads the newest
  -- 2,000 tasks in update order. If they do not fill the page and more than 20,000 tasks match, it
  -- reads the newest 50,000. If one of these reads fills the page, the names stay filters on the
  -- ordering walk, which then stops early. The probe is the start of the page query, so it applies
  -- each filter that the page applies. The priority order keeps the scope join, because its walk
  -- reads each task.
  IF v_name_scope <> '' AND v_search_scope <> ' AND (false)' AND (v_worker OR NOT v_priority) THEN
    EXECUTE 'SELECT count(*) FROM (SELECT 1 FROM workhorse.dashboard_task_query_v1 query_row'
      || ' WHERE true' || v_name_scope || ' LIMIT 20001) matched'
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
    -- the tasks of the worker. A queue or a task type joins its tasks there, because a worker can have
    -- many tasks and none of them recent in that queue. A common search alone stays a filter.
    v_walk := v_worker AND v_matches > 2000 AND v_name_scope = v_search_scope;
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
  -- before the ordering walk reads a task, unless the probe chose the walk. Absent all three, no join enters the query and the walk
  -- stays on the update-time indexes, which already return the page in order.
  IF v_name_scope <> '' AND NOT v_walk THEN
    v_scope := $scope$      JOIN (
        SELECT query_row.task_id FROM workhorse.dashboard_task_query_v1 query_row
         WHERE true__name_scope__
      ) task_scope ON task_scope.task_id = __scope_task__$scope$;
    v_scope := replace(v_scope, '__name_scope__', v_name_scope);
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
    SELECT task_id FROM workhorse.dashboard_attempt_history_v1
     WHERE worker_id = ANY(workhorse.dashboard_filter_values_internal_v1($1, 'worker', 'workers'))
    UNION SELECT task_id FROM workhorse.dashboard_task_runtime_v1
     WHERE worker_id = ANY(workhorse.dashboard_filter_values_internal_v1($1, 'worker', 'workers'))
    UNION SELECT task_id FROM workhorse.dashboard_checkpoint_permit_v1
     WHERE worker_id = ANY(workhorse.dashboard_filter_values_internal_v1($1, 'worker', 'workers'))
    UNION SELECT task_id FROM workhorse.dashboard_task_wait_v1
     WHERE worker_id = ANY(workhorse.dashboard_filter_values_internal_v1($1, 'worker', 'workers'))
  ), $scope$ ELSE '' END);
  v_query := replace(v_query, '__window__', '');
  v_query := replace(v_query, '__runtime_scope__', replace(v_scope, '__scope_task__', 'r.task_id'));
  v_query := replace(v_query, '__outcome_scope__', replace(v_scope, '__scope_task__', 'o.task_id'));
  EXECUTE v_query INTO v_result USING p_input, v_page_size,
    v_search.queue_names, v_search.task_types, v_search.id_from, v_search.id_to;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_events_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET jit = off
AS $$
DECLARE
  v_from timestamptz := NULLIF(p_input->>'rangeStart', '')::timestamptz;
  v_to timestamptz := NULLIF(p_input->>'rangeEnd', '')::timestamptz;
  v_captured_at timestamptz := clock_timestamp();
BEGIN
  IF (v_from IS NULL) <> (v_to IS NULL) THEN
    RAISE EXCEPTION 'rangeStart and rangeEnd must be supplied together' USING ERRCODE = '22023';
  END IF;
  IF v_from IS NOT NULL AND v_from >= v_to THEN
    RAISE EXCEPTION 'rangeEnd must be later than rangeStart' USING ERRCODE = '22023';
  END IF;

  IF v_from IS NULL THEN
    v_to := v_captured_at;
    v_from := v_captured_at - make_interval(secs => CASE
      COALESCE(NULLIF(p_input->>'window', ''), '1h')
      WHEN '15m' THEN 900 WHEN '1h' THEN 3600 WHEN '6h' THEN 21600
      WHEN '24h' THEN 86400
    END);
  END IF;

  RETURN (
    WITH parameters AS (
      SELECT v_captured_at AS captured_at, v_from AS range_start, v_to AS range_end,
             COALESCE(NULLIF(p_input->>'window', ''), '1h') AS window,
             round(extract(epoch FROM v_to - v_from)) AS window_seconds,
             COALESCE(NULLIF(p_input->>'page', '')::integer, 1) AS page,
             COALESCE(NULLIF(p_input->>'pageSize', '')::integer, 50) AS page_size,
             COALESCE(NULLIF(p_input->>'count', ''), 'none') AS count_mode,
             COALESCE(NULLIF(p_input->>'kind', ''), 'all') AS kind,
             workhorse.dashboard_filter_values_internal_v1(p_input, 'queue', 'queues') AS queue_filter,
             workhorse.dashboard_filter_values_internal_v1(p_input, 'taskType', 'taskTypes') AS type_filter,
             workhorse.dashboard_filter_values_internal_v1(p_input, 'worker', 'workers') AS worker_filter,
             NULLIF(trim(p_input->>'search'), '') AS search_filter,
             CASE WHEN jsonb_typeof(p_input->'types') = 'array'
                  THEN ARRAY(SELECT jsonb_array_elements_text(p_input->'types'))
                  ELSE ARRAY[]::text[] END AS event_types,
             NULLIF(p_input->>'taskId', '')::uuid AS task_id,
             COALESCE((p_input->>'redactErrorStacks')::boolean, false) AS redact_error_stacks
    ), event_records AS NOT MATERIALIZED (
      SELECT event.*, COALESCE(event.details->>'worker_id', (
        SELECT history.worker_id FROM workhorse.dashboard_attempt_history_v1 history
         WHERE history.task_id = event.task_id AND history.attempt = event.attempt
         ORDER BY history.occurred_at DESC, history.attempt_id DESC LIMIT 1
      )) AS resolved_worker_id
        FROM workhorse.dashboard_task_event_v1 event
    ), event_feed AS (
      SELECT 'event'::text AS kind, event.event_id AS record_id, event.task_id,
             event.occurred_at, event.attempt, event.event_type AS type, event.details,
             event.resolved_worker_id AS worker_id, NULL::bigint AS fence_token,
             NULL::timestamptz AS started_at, NULL::timestamptz AS finished_at,
             NULL::jsonb AS error, 1 AS kind_rank
        FROM event_records event CROSS JOIN parameters
       WHERE parameters.kind <> 'attempt'
         AND event.occurred_at >= parameters.range_start
         AND event.occurred_at < parameters.range_end
         AND (parameters.task_id IS NULL OR event.task_id = parameters.task_id)
         AND (parameters.worker_filter IS NULL OR event.resolved_worker_id = ANY(parameters.worker_filter))
         AND (parameters.search_filter IS NULL
           OR strpos(lower(concat_ws(' ', event.task_id::text, event.event_type, event.resolved_worker_id, workhorse.dashboard_details_without_stack_v1(event.details, parameters.redact_error_stacks)::text)), lower(parameters.search_filter)) > 0
           OR EXISTS (SELECT 1 FROM workhorse.dashboard_task_v1 task WHERE task.id = event.task_id
             AND strpos(lower(concat_ws(' ', task.queue_name, task.task_type)), lower(parameters.search_filter)) > 0))
         AND (cardinality(parameters.event_types) = 0
              OR event.event_type = ANY (parameters.event_types))
         AND ((parameters.queue_filter IS NULL AND parameters.type_filter IS NULL) OR EXISTS (
           SELECT 1 FROM workhorse.dashboard_task_v1 task WHERE task.id = event.task_id
             AND (parameters.queue_filter IS NULL OR task.queue_name = ANY(parameters.queue_filter))
             AND (parameters.type_filter IS NULL OR task.task_type = ANY(parameters.type_filter))
         ))
       ORDER BY event.occurred_at DESC, event.event_id DESC
       LIMIT (SELECT page * page_size + 1 FROM parameters)
    ), attempt_feed AS (
      SELECT 'attempt'::text AS kind, history.attempt_id AS record_id, history.task_id,
             history.occurred_at, history.attempt, history.outcome AS type,
             NULL::jsonb AS details, history.worker_id, history.fence_token,
             history.started_at, history.finished_at, history.error, 0 AS kind_rank
        FROM workhorse.dashboard_attempt_history_v1 history CROSS JOIN parameters
       WHERE parameters.kind <> 'event'
         AND history.occurred_at >= parameters.range_start
         AND history.occurred_at < parameters.range_end
         AND (parameters.task_id IS NULL OR history.task_id = parameters.task_id)
         AND (parameters.worker_filter IS NULL OR history.worker_id = ANY(parameters.worker_filter))
         AND (parameters.search_filter IS NULL
           OR strpos(lower(concat_ws(' ', history.task_id::text, history.outcome, history.worker_id, history.error->>'message')), lower(parameters.search_filter)) > 0
           OR EXISTS (SELECT 1 FROM workhorse.dashboard_task_v1 task WHERE task.id = history.task_id
             AND strpos(lower(concat_ws(' ', task.queue_name, task.task_type)), lower(parameters.search_filter)) > 0))
         AND (cardinality(parameters.event_types) = 0
              OR history.outcome = ANY (parameters.event_types))
         AND ((parameters.queue_filter IS NULL AND parameters.type_filter IS NULL) OR EXISTS (
           SELECT 1 FROM workhorse.dashboard_task_v1 task WHERE task.id = history.task_id
             AND (parameters.queue_filter IS NULL OR task.queue_name = ANY(parameters.queue_filter))
             AND (parameters.type_filter IS NULL OR task.task_type = ANY(parameters.type_filter))
         ))
       ORDER BY history.occurred_at DESC, history.attempt_id DESC
       LIMIT (SELECT page * page_size + 1 FROM parameters)
    ), merged AS MATERIALIZED (
      SELECT * FROM event_feed UNION ALL SELECT * FROM attempt_feed
    -- Offset paging already merges every row up to the page, so counting those rows plus one costs
    -- nothing more and answers what a pager asks: the total when it is this small, and otherwise
    -- that one more page exists. The exact count over the window stays behind "count": "exact".
    ), candidates AS MATERIALIZED (
      SELECT merged.* FROM merged
       ORDER BY occurred_at DESC, kind_rank DESC, record_id DESC
       LIMIT (SELECT page * page_size + 1 FROM parameters)
    ), event_page AS MATERIALIZED (
      SELECT candidates.* FROM candidates
       ORDER BY occurred_at DESC, kind_rank DESC, record_id DESC
       LIMIT (SELECT page_size FROM parameters)
      OFFSET (SELECT (page - 1) * page_size FROM parameters)
    -- The exact count filters both source tables a second time. A one-time filter on the request's
    -- count mode keeps that second pass out of the plan for every request that did not ask for it.
    ), total AS (
      SELECT count(*) AS count FROM (
        SELECT event.event_id
          FROM event_records event CROSS JOIN parameters
         WHERE parameters.kind <> 'attempt'
           AND event.occurred_at >= parameters.range_start
           AND event.occurred_at < parameters.range_end
           AND (parameters.task_id IS NULL OR event.task_id = parameters.task_id)
           AND (parameters.worker_filter IS NULL OR event.resolved_worker_id = ANY(parameters.worker_filter))
           AND (parameters.search_filter IS NULL
             OR strpos(lower(concat_ws(' ', event.task_id::text, event.event_type, event.resolved_worker_id, workhorse.dashboard_details_without_stack_v1(event.details, parameters.redact_error_stacks)::text)), lower(parameters.search_filter)) > 0
             OR EXISTS (SELECT 1 FROM workhorse.dashboard_task_v1 task WHERE task.id = event.task_id
               AND strpos(lower(concat_ws(' ', task.queue_name, task.task_type)), lower(parameters.search_filter)) > 0))
           AND (cardinality(parameters.event_types) = 0
                OR event.event_type = ANY (parameters.event_types))
           AND ((parameters.queue_filter IS NULL AND parameters.type_filter IS NULL) OR EXISTS (
             SELECT 1 FROM workhorse.dashboard_task_v1 task WHERE task.id = event.task_id
               AND (parameters.queue_filter IS NULL OR task.queue_name = ANY(parameters.queue_filter))
               AND (parameters.type_filter IS NULL OR task.task_type = ANY(parameters.type_filter))
           ))
        UNION ALL
        SELECT history.attempt_id
          FROM workhorse.dashboard_attempt_history_v1 history CROSS JOIN parameters
         WHERE parameters.kind <> 'event'
           AND history.occurred_at >= parameters.range_start
           AND history.occurred_at < parameters.range_end
           AND (parameters.task_id IS NULL OR history.task_id = parameters.task_id)
           AND (parameters.worker_filter IS NULL OR history.worker_id = ANY(parameters.worker_filter))
           AND (parameters.search_filter IS NULL
             OR strpos(lower(concat_ws(' ', history.task_id::text, history.outcome, history.worker_id, history.error->>'message')), lower(parameters.search_filter)) > 0
             OR EXISTS (SELECT 1 FROM workhorse.dashboard_task_v1 task WHERE task.id = history.task_id
               AND strpos(lower(concat_ws(' ', task.queue_name, task.task_type)), lower(parameters.search_filter)) > 0))
           AND (cardinality(parameters.event_types) = 0
                OR history.outcome = ANY (parameters.event_types))
           AND ((parameters.queue_filter IS NULL AND parameters.type_filter IS NULL) OR EXISTS (
             SELECT 1 FROM workhorse.dashboard_task_v1 task WHERE task.id = history.task_id
               AND (parameters.queue_filter IS NULL OR task.queue_name = ANY(parameters.queue_filter))
               AND (parameters.type_filter IS NULL OR task.task_type = ANY(parameters.type_filter))
           ))
      ) records
       WHERE (SELECT count_mode FROM parameters) = 'exact'
    )
    SELECT jsonb_build_object(
      'capturedAt', workhorse.dashboard_iso_v1(parameters.captured_at),
      'window', parameters.window, 'windowSeconds', parameters.window_seconds,
      'rangeStart', workhorse.dashboard_iso_v1(parameters.range_start),
      'rangeEnd', workhorse.dashboard_iso_v1(parameters.range_end),
      'page', parameters.page, 'pageSize', parameters.page_size,
      'queues', COALESCE(to_jsonb(parameters.queue_filter), '[]'::jsonb),
      'workers', COALESCE(to_jsonb(parameters.worker_filter), '[]'::jsonb),
      'taskTypes', COALESCE(to_jsonb(parameters.type_filter), '[]'::jsonb),
      'count', parameters.count_mode,
      'hasMore', (SELECT count(*) FROM candidates) > parameters.page * parameters.page_size,
      'total', CASE WHEN parameters.count_mode = 'exact' THEN (SELECT count FROM total)
        ELSE (SELECT count(*) FROM candidates) END,
      'retention', jsonb_build_object(
        'taskEventDays', retention.task_event_retention_days,
        'attemptHistoryDays', retention.attempt_history_retention_days),
      'events', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'id', event_page.kind || ':' || event_page.record_id::text,
          'kind', event_page.kind, 'recordId', event_page.record_id::text,
          'taskId', event_page.task_id::text, 'queue', task.queue_name,
          'taskType', task.task_type,
          'occurredAt', workhorse.dashboard_iso_v1(event_page.occurred_at),
          'attempt', event_page.attempt, 'type', event_page.type,
          'details', workhorse.dashboard_details_without_stack_v1(
            event_page.details, parameters.redact_error_stacks),
          'workerId', event_page.worker_id,
          'fenceToken', event_page.fence_token::text,
          'durationMs', CASE WHEN event_page.started_at IS NULL
                                  OR event_page.finished_at IS NULL THEN NULL
                             ELSE round(extract(epoch FROM event_page.finished_at
                                                          - event_page.started_at) * 1000) END,
          'errorMessage', event_page.error->>'message')
          ORDER BY event_page.occurred_at DESC, event_page.kind_rank DESC,
                   event_page.record_id DESC)
          FROM event_page
          LEFT JOIN workhorse.dashboard_task_v1 task ON task.id = event_page.task_id
      ), '[]'::jsonb))
      FROM parameters CROSS JOIN workhorse.dashboard_retention_policy_v1 retention
     WHERE retention.singleton
  );
END;
$$;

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
  v_needs_worker boolean := v_group_by = 'worker'
    OR workhorse.dashboard_filter_values_internal_v1(p_input, 'worker', 'workers') IS NOT NULL;
  v_start timestamptz := v_captured_at - make_interval(secs => CASE v_period
    WHEN '15m' THEN 900 WHEN '1h' THEN 3600 WHEN '6h' THEN 21600
    WHEN '24h' THEN 86400 WHEN '7d' THEN 604800 END);
  v_tags text[] := ARRAY(
    SELECT jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(p_input->'tags') = 'array'
           THEN p_input->'tags' ELSE '[]'::jsonb END
    )
  );
  v_queues text[] := workhorse.dashboard_filter_values_internal_v1(p_input, 'queue', 'queues');
  v_workers text[] := workhorse.dashboard_filter_values_internal_v1(p_input, 'worker', 'workers');
  v_result jsonb;
BEGIN
  WITH windowed AS NOT MATERIALIZED (
    SELECT v_captured_at AS captured_at,
           v_filter AS filter,
           v_period AS period,
           v_group_by AS group_by,
           v_tags AS tags,
           v_queues AS queue_filter,
           v_workers AS worker_filter,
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
     WHERE (windowed.queue_filter IS NULL OR candidate.queue_name = ANY(windowed.queue_filter))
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
     WHERE windowed.worker_filter IS NULL OR worker_tasks.worker_id = ANY(windowed.worker_filter)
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

CREATE OR REPLACE FUNCTION workhorse.dashboard_task_facets_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET jit = off
AS $$
DECLARE
  v_facet text := NULLIF(p_input->>'facet', '');
  v_queues jsonb := '[]'::jsonb;
  v_workers jsonb := '[]'::jsonb;
  v_task_types jsonb := '[]'::jsonb;
  v_tags jsonb := '[]'::jsonb;
  v_matches jsonb;
BEGIN
  -- A menu that sends a text gets the matching values only. A request without a text keeps the
  -- complete lists.
  IF jsonb_typeof(p_input->'search') = 'string' THEN
    SELECT jsonb_object_agg(facet.name, to_jsonb(matched.names))
           || jsonb_build_object('hasMore', bool_or(matched.has_more))
      INTO v_matches
      FROM unnest(ARRAY['queues', 'workers', 'taskTypes', 'tags']) AS facet(name)
      -- A null name reads nothing. A join condition is not enough: PostgreSQL checks it after the call.
      CROSS JOIN LATERAL workhorse.dashboard_facet_search_internal_v1(
        CASE WHEN v_facet IS NULL OR v_facet = facet.name THEN facet.name END,
        p_input->>'search', p_input->'configuredWorkers'
      ) matched;
    RETURN v_matches;
  END IF;

  IF v_facet IS NULL OR v_facet = 'queues' THEN
    WITH RECURSIVE queue_scan AS (
      SELECT (SELECT min(queue_name) FROM workhorse.dashboard_task_query_v1) AS value
      UNION ALL
      SELECT (SELECT min(query_row.queue_name) FROM workhorse.dashboard_task_query_v1 query_row
               WHERE query_row.queue_name > queue_scan.value)
        FROM queue_scan WHERE queue_scan.value IS NOT NULL
    ), queue_values AS (
      (SELECT value FROM queue_scan WHERE value IS NOT NULL LIMIT 1000)
      UNION SELECT queue_name FROM workhorse.dashboard_queue_control_v1
    )
    SELECT COALESCE(jsonb_agg(value ORDER BY value), '[]'::jsonb) INTO v_queues
      FROM queue_values WHERE value IS NOT NULL;
  END IF;

  IF v_facet IS NULL OR v_facet = 'workers' THEN
    -- attempt_history has an index on worker_id in each partition, so the scan costs one index
    -- seek for each distinct worker. The fast tier keeps no such index, and a seek for each worker
    -- through dashboard_attempt_history_v1 read each fast-tier row once for each worker. The fast
    -- tier is thus read once: the worker of each runtime and outcome row, and the worker of each
    -- earlier attempt that its errors record. The list keeps each worker that the view gave.
    WITH RECURSIVE configured_workers AS (
      SELECT jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(p_input->'configuredWorkers') = 'array'
                    THEN p_input->'configuredWorkers' END
             ) AS worker
    ), history_worker_scan AS (
      SELECT (SELECT min(worker_id) FROM workhorse.attempt_history) AS value
      UNION ALL
      SELECT (SELECT min(history.worker_id) FROM workhorse.attempt_history history
               WHERE history.worker_id > history_worker_scan.value)
        FROM history_worker_scan WHERE history_worker_scan.value IS NOT NULL
    ), fast_rows AS MATERIALIZED (
      SELECT worker_id, errors FROM workhorse.fast_task_runtime
      UNION ALL
      SELECT worker_id, errors FROM workhorse.fast_task_outcome
    ), worker_values AS (
      SELECT worker AS value FROM configured_workers
      UNION SELECT worker_id FROM workhorse.dashboard_worker_registry_v1
      UNION SELECT worker_id FROM workhorse.task_runtime WHERE worker_id IS NOT NULL
      UNION (SELECT value FROM history_worker_scan WHERE value IS NOT NULL LIMIT 1000)
      UNION SELECT worker_id FROM fast_rows WHERE worker_id IS NOT NULL
      UNION SELECT entry->>'worker_id'
              FROM fast_rows CROSS JOIN LATERAL jsonb_array_elements(fast_rows.errors) AS entry
             WHERE fast_rows.errors <> '[]'::jsonb AND jsonb_typeof(entry) = 'object'
    )
    SELECT COALESCE(jsonb_agg(value ORDER BY value), '[]'::jsonb) INTO v_workers
      FROM worker_values WHERE value IS NOT NULL;
  END IF;

  IF v_facet IS NULL OR v_facet = 'taskTypes' THEN
    WITH RECURSIVE type_scan AS (
      SELECT (SELECT min(task_type) FROM workhorse.dashboard_task_query_v1) AS value
      UNION ALL
      SELECT (SELECT min(query_row.task_type) FROM workhorse.dashboard_task_query_v1 query_row
               WHERE query_row.task_type > type_scan.value)
        FROM type_scan WHERE type_scan.value IS NOT NULL
    )
    SELECT COALESCE(jsonb_agg(value ORDER BY value), '[]'::jsonb) INTO v_task_types
      FROM (SELECT value FROM type_scan WHERE value IS NOT NULL LIMIT 1000) type_values;
  END IF;

  IF v_facet IS NULL OR v_facet = 'tags' THEN
    WITH tag_tasks AS MATERIALIZED (
      SELECT tags FROM workhorse.dashboard_task_v1
       ORDER BY created_at DESC, id DESC
       LIMIT 10000
    ), tag_values AS (
      SELECT DISTINCT tag.value
        FROM tag_tasks
        CROSS JOIN LATERAL unnest(tag_tasks.tags) AS tag(value)
       LIMIT 1000
    )
    SELECT COALESCE(jsonb_agg(value ORDER BY value), '[]'::jsonb) INTO v_tags FROM tag_values;
  END IF;

  RETURN jsonb_build_object(
    'queues', v_queues, 'workers', v_workers, 'taskTypes', v_task_types, 'tags', v_tags);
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
  ELSIF ARRAY(SELECT version FROM workhorse.schema_version) <> ARRAY[148] THEN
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
