-- workhorse-migration: {"kind":"additive"}

-- ADR 0109. Task pages and detail add optional hints. Existing fields and signatures stay the same.

CREATE OR REPLACE FUNCTION workhorse.dashboard_initial_enqueue_v1(
  p_task_id uuid, p_created_at timestamptz
) RETURNS jsonb
LANGUAGE sql
STABLE
SET enable_sort = off
AS $$
  SELECT early.details FROM (
    SELECT event.event_type, event.details FROM workhorse.task_event event
     WHERE event.task_id = p_task_id AND event.occurred_at >= p_created_at
       AND event.occurred_at <= statement_timestamp()
     ORDER BY event.occurred_at, event.event_id LIMIT 10
  ) early WHERE early.event_type = 'enqueued' LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_task_live_hints_v1(
  p_task_id uuid, p_batch_since timestamptz, p_live_queue text, p_has_key boolean, p_budget_name text
) RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET plan_cache_mode = force_generic_plan
SET enable_sort = off
AS $$
DECLARE
  v_has_batch boolean;
BEGIN
  IF p_batch_since IS NOT NULL THEN
    SELECT true INTO v_has_batch FROM (
      SELECT event.event_type FROM workhorse.task_event event
       WHERE event.task_id = p_task_id AND event.occurred_at >= p_batch_since
         AND event.occurred_at <= statement_timestamp()
       ORDER BY event.occurred_at DESC, event.event_id DESC LIMIT 10
    ) recent WHERE recent.event_type = 'batch_dispatched' LIMIT 1;
  END IF;
  RETURN (
    SELECT jsonb_build_object(
      'hasBatch', v_has_batch,
      'queuePaused', NULLIF(control.paused, false),
      'queueMaxActive', concurrency.max_active,
      'queueMaxActivePerKey', CASE WHEN p_has_key THEN concurrency.max_active_per_key END,
      'queueRateLimit', rate.rate_limit, 'queueRateIntervalMs', rate.rate_interval_ms,
      'queueBurst', rate.rate_burst,
      'keyRateLimit', CASE WHEN p_has_key THEN rate.per_key_limit END,
      'keyRateIntervalMs', CASE WHEN p_has_key THEN rate.per_key_interval_ms END,
      'keyBurst', CASE WHEN p_has_key THEN rate.per_key_burst END,
      'budgetMaxActive', budget.max_active, 'budgetRateLimit', budget.rate_limit,
      'budgetRateIntervalMs', budget.rate_interval_ms, 'budgetBurst', budget.rate_burst,
      'cooldownUntil', CASE WHEN bucket.tokens = 0 AND bucket.refilled_at > statement_timestamp()
        THEN workhorse.dashboard_iso_v1(bucket.refilled_at) END,
      'permitName', permit.checkpoint_name, 'permitBudget', permit.budget_name,
      'permitCost', permit.cost, 'permitWakeAt', workhorse.dashboard_iso_v1(permit.wake_at)
    )
      FROM (SELECT p_live_queue AS queue_name) live
      LEFT JOIN workhorse.dashboard_concurrency_policy_v1 concurrency USING (queue_name)
      LEFT JOIN workhorse.rate_limit_policy rate USING (queue_name)
      LEFT JOIN workhorse.dashboard_queue_control_v1 control USING (queue_name)
      LEFT JOIN workhorse.budget budget ON budget.budget_name = p_budget_name
      LEFT JOIN workhorse.budget_bucket bucket
        ON budget.rate_limit IS NOT NULL AND bucket.budget_name = budget.budget_name
      LEFT JOIN workhorse.dashboard_checkpoint_permit_v1 permit ON permit.task_id = p_task_id
  );
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_task_feature_hints_v1(
  p_task_id uuid, p_batch_since timestamptz, p_deadline_at timestamptz,
  p_execution_timeout_ms bigint, p_has_key boolean, p_budget_name text,
  p_budget_cost integer, p_live_queue text, p_enqueued_details jsonb
) RETURNS TABLE (feature_hints jsonb)
LANGUAGE sql
STABLE
AS $$
  WITH accepted_mode AS MATERIALIZED (
    SELECT CASE
      WHEN (p_enqueued_details->>'tier' = 'fast'
            AND jsonb_typeof(p_enqueued_details->'idempotency') = 'object')
        OR (p_enqueued_details IS NULL AND (
          EXISTS (SELECT 1 FROM workhorse.fast_task_runtime WHERE task_id = p_task_id)
          OR EXISTS (SELECT 1 FROM workhorse.fast_task_outcome WHERE task_id = p_task_id)
        )) THEN (
          SELECT retained.coalescing_mode FROM workhorse.enqueue_idempotency retained
           WHERE retained.task_id = p_task_id LIMIT 1
        )
      WHEN jsonb_typeof(p_enqueued_details->'debounce') = 'object' THEN 'debounce'
      WHEN jsonb_typeof(p_enqueued_details->'throttle') = 'object' THEN 'throttle'
      WHEN jsonb_typeof(p_enqueued_details->'idempotency') = 'object' THEN 'idempotency'
    END AS mode
  )
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'deadlineAt', workhorse.dashboard_iso_v1(p_deadline_at),
    'executionTimeoutMs', p_execution_timeout_ms,
    'hasConcurrencyKey', NULLIF(p_has_key, false),
    'budgetName', p_budget_name,
    'budgetCost', CASE WHEN p_budget_name IS NOT NULL THEN COALESCE(p_budget_cost, 1) END,
    'groupId', (SELECT member.group_id FROM workhorse.task_group_member member
                 WHERE member.task_id = p_task_id),
    'hasChildren', (SELECT true FROM workhorse.dashboard_task_child_v1 child
                     WHERE child.parent_task_id = p_task_id LIMIT 1),
    'isChild', (SELECT true FROM workhorse.dashboard_task_child_v1 child
                 WHERE child.child_task_id = p_task_id),
    'hasCheckpoints', (SELECT true FROM workhorse.dashboard_task_checkpoint_v1 checkpoint
                        WHERE checkpoint.task_id = p_task_id LIMIT 1),
    'hasDependencies', (SELECT true FROM workhorse.dashboard_task_dependency_v1 dependency
                         WHERE dependency.dependent_task_id = p_task_id LIMIT 1),
    'enqueueMode', accepted.mode,
    'enqueueWindowMs', CASE WHEN jsonb_typeof(accepted.window_ms) = 'number' THEN accepted.window_ms END,
    'debounceSchedule', CASE WHEN accepted.mode = 'debounce'
      AND p_enqueued_details #>> '{debounce,schedule}' IN ('reset', 'preserve')
      THEN p_enqueued_details #>> '{debounce,schedule}' END
  ) || COALESCE((
    SELECT jsonb_build_object('scheduleName', occurrence.schedule_name,
                              'scheduleNamespace', occurrence.namespace)
      FROM workhorse.schedule_occurrence occurrence WHERE occurrence.task_id = p_task_id
  ), '{}'::jsonb) || CASE WHEN p_live_queue IS NULL THEN '{}'::jsonb ELSE
    workhorse.dashboard_task_live_hints_v1(p_task_id, p_batch_since, p_live_queue, p_has_key, p_budget_name)
  END)
    FROM (
      SELECT mode, CASE mode
        WHEN 'debounce' THEN p_enqueued_details #> '{debounce,window_ms}'
        WHEN 'throttle' THEN p_enqueued_details #> '{throttle,window_ms}'
        WHEN 'idempotency' THEN p_enqueued_details #> '{idempotency,ttl_ms}'
      END AS window_ms
        FROM accepted_mode
    ) accepted;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_tasks_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET jit = off
AS $$
DECLARE
  v_scope text := '';
  v_scope_from text := 'FROM workhorse.dashboard_task_v1 j';
  v_query text;
  v_result jsonb;
BEGIN
  IF cardinality(workhorse.dashboard_tag_filter_v1(p_input->'tags')) > 0 THEN
    v_scope := $scope$task_scope AS (
    SELECT j.id FROM workhorse.dashboard_task_v1 j
     WHERE j.tags && workhorse.dashboard_tag_filter_v1($1->'tags')
  ), $scope$;
  ELSIF NULLIF(p_input->>'queue', '') IS NOT NULL
     OR NULLIF(p_input->>'taskType', '') IS NOT NULL THEN
    v_scope := $scope$task_scope AS (
    SELECT query_row.task_id AS id FROM workhorse.dashboard_task_query_v1 query_row
     WHERE (NULLIF($1->>'queue', '') IS NULL
            OR query_row.queue_name = NULLIF($1->>'queue', ''))
       AND (NULLIF($1->>'taskType', '') IS NULL
            OR query_row.task_type = NULLIF($1->>'taskType', ''))
  ), $scope$;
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
           CASE WHEN NULLIF($1->>'search', '') IS NULL THEN NULL ELSE
             '%' || replace(replace(replace(replace(
               $1->>'search', '!', '!!'), '%', '!%'), '_', '!_'), '*', '%') || '%'
           END AS search_filter,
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
  -- reach the filter. A request with no tag, queue, or task type therefore reads each task. The
  -- SPA uses dashboard_tasks_cursor_v1, and the read time bound of each host ends a long read.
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
       AND (parameters.search_filter IS NULL
            OR task_rows.type ILIKE parameters.search_filter ESCAPE '!'
            OR task_rows.queue ILIKE parameters.search_filter ESCAPE '!'
            OR task_rows.id::text ILIKE parameters.search_filter ESCAPE '!')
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
  EXECUTE v_query INTO v_result USING p_input;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_task_detail_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE sql
SET jit = off
AS $$
  WITH parameters AS (
    SELECT (p_input->>'id')::uuid AS task_id,
           COALESCE((p_input->>'canSignal')::boolean, false) AS can_signal,
           COALESCE((p_input->>'redactErrorStacks')::boolean, false) AS redact
  ), task AS (
    SELECT j.id, j.queue_name AS queue, j.task_type AS type, j.priority, j.payload,
           j.max_attempts, j.retry_policy, j.deadline_at, j.execution_timeout_ms,
           j.concurrency_key, j.created_at, j.tags,
           j.budget_name, COALESCE(j.budget_cost, 1) AS budget_cost,
           runtime.state AS runtime_state, runtime.current_attempt AS runtime_attempt,
           runtime.run_at, runtime.ready_at, runtime.worker_id,
           runtime.fence_token::text AS fence_token, runtime.acquired_at,
           runtime.heartbeat_at, runtime.expires_at, runtime.wait_name,
           runtime.attempt_started_at, runtime.attempt_timeout_at,
           runtime.cancel_requested_at, runtime.cancel_requested_by, runtime.cancel_reason,
           runtime.error AS runtime_error,
           outcome.state AS outcome_state, outcome.current_attempt AS outcome_attempt,
           outcome.finished_at, workhorse.dashboard_task_result_v1(j.id) AS result,
           outcome.error AS outcome_error,
           progress.progress_value, progress.revision::text AS progress_revision,
           progress.attempt AS progress_attempt,
           progress.fence_token::text AS progress_fence_token,
           progress.worker_id AS progress_worker_id,
           progress.created_at AS progress_created_at,
           progress.updated_at AS progress_updated_at,
           signal_wait.deadline_at AS signal_wait_deadline_at,
           CASE WHEN permit.task_id IS NOT NULL THEN jsonb_build_object('checkpointPermit',
             jsonb_build_object('name', permit.checkpoint_name, 'budget', permit.budget_name,
               'cost', permit.cost, 'denialCount', permit.denial_count,
               'wakeAt', workhorse.dashboard_iso_v1(permit.wake_at))) ELSE '{}'::jsonb END AS permit_detail
      FROM parameters
      JOIN workhorse.dashboard_task_v1 j ON j.id = parameters.task_id
      LEFT JOIN workhorse.dashboard_task_runtime_v1 runtime ON runtime.task_id = j.id
      LEFT JOIN workhorse.dashboard_checkpoint_permit_v1 permit ON permit.task_id = j.id
      LEFT JOIN workhorse.dashboard_task_outcome_v1 outcome ON outcome.task_id = j.id
      LEFT JOIN workhorse.dashboard_task_progress_v1 progress ON progress.task_id = j.id
      LEFT JOIN workhorse.dashboard_signal_wait_v1 signal_wait
        ON signal_wait.task_id = j.id AND signal_wait.signal_name = runtime.wait_name
     LIMIT 1
  ), current_budget AS (
    SELECT jsonb_build_object(
      'defined', budget.budget_name IS NOT NULL,
      'rateLimit', budget.rate_limit, 'rateIntervalMs', budget.rate_interval_ms,
      'burst', budget.rate_burst, 'availableTokens', floor(balance.tokens),
      'cooldownUntil', CASE WHEN bucket.tokens = 0 AND bucket.refilled_at > observed.now
        THEN workhorse.dashboard_iso_v1(bucket.refilled_at) END,
      'tokensReadyAt', CASE WHEN balance.tokens < task.budget_cost
          AND task.budget_cost <= budget.rate_burst THEN
        workhorse.dashboard_iso_v1(GREATEST(observed.now, bucket.refilled_at) + make_interval(
          secs => ceil((task.budget_cost - balance.tokens) * budget.rate_interval_ms
                       / budget.rate_limit)::double precision / 1000
        )) END,
      'maxActive', budget.max_active,
      'atCapacity', workhorse.dashboard_budget_at_capacity_v1(
        budget.budget_name, budget.max_active, observed.now)
    ) AS value
      FROM task CROSS JOIN (SELECT clock_timestamp() AS now) observed
      LEFT JOIN workhorse.budget budget ON budget.budget_name = task.budget_name
      LEFT JOIN workhorse.budget_bucket bucket
        ON budget.rate_limit IS NOT NULL AND bucket.budget_name = budget.budget_name
      CROSS JOIN LATERAL (
        SELECT CASE WHEN budget.rate_limit IS NOT NULL THEN LEAST(
          budget.rate_burst::numeric,
          bucket.tokens + GREATEST(0::numeric, extract(epoch FROM observed.now - bucket.refilled_at)
            * 1000) * budget.rate_limit / budget.rate_interval_ms
        ) END AS tokens
      ) balance
     WHERE task.budget_name IS NOT NULL AND task.runtime_state = 'ready'
  ), task_values AS (
    -- The payload and the result are measured once here, because both the outcome and the document
    -- below decide on the same two sizes and re-measuring a megabyte twice is the cost this bound
    -- exists to avoid. A task with neither measures zero, which reads as present and empty.
    SELECT COALESCE(octet_length(task.payload::text), 0) AS payload_bytes,
           COALESCE(octet_length(task.result::text), 0) AS result_bytes,
           workhorse.dashboard_inline_value_bytes_v1() AS inline_bytes
      FROM task
  ), identity AS (
    SELECT jsonb_build_object(
      'id', task.id::text, 'queue', task.queue, 'type', task.type, 'priority', task.priority,
      'state', COALESCE(task.outcome_state, task.runtime_state, 'unknown'),
      'createdAt', workhorse.dashboard_iso_v1(task.created_at),
      'retryPolicy', task.retry_policy, 'maxAttempts', task.max_attempts,
      'deadlineAt', workhorse.dashboard_iso_v1(task.deadline_at),
      'executionTimeoutMs', task.execution_timeout_ms,
      'concurrencyKey', task.concurrency_key,
      'prerequisiteTaskId', CASE WHEN count(dependency.*) = 1
        THEN (array_agg(dependency.prerequisite_task_id))[1]::text END,
      'prerequisiteTaskIds', COALESCE(jsonb_agg(dependency.prerequisite_task_id::text
        ORDER BY dependency.prerequisite_task_id)
        FILTER (WHERE dependency.prerequisite_task_id IS NOT NULL), '[]'::jsonb),
      'dependencyPolicy', CASE WHEN count(dependency.*) > 0 THEN jsonb_build_object(
        'onSuccess', min(dependency.on_success),
        'onFailure', min(dependency.on_failure),
        'onCancellation', min(dependency.on_cancellation)) END,
      'dependencyReleasedAt', CASE WHEN bool_and(dependency.released_at IS NOT NULL)
        THEN workhorse.dashboard_iso_v1(max(dependency.released_at)) END,
      'blockedReason', CASE WHEN task.runtime_state = 'blocked' AND count(dependency.*) > 0
        THEN 'prerequisite_pending' END
    ) AS value
      FROM task
      LEFT JOIN workhorse.dashboard_task_dependency_v1 dependency
        ON dependency.dependent_task_id = task.id
     GROUP BY task.id, task.queue, task.type, task.priority, task.outcome_state, task.runtime_state,
              task.created_at, task.retry_policy, task.max_attempts, task.deadline_at,
              task.execution_timeout_ms, task.concurrency_key
  ), dependency_lineage AS (
    SELECT jsonb_build_object(
      'records', COALESCE(jsonb_agg(jsonb_build_object(
        'dependentTaskId', dependent_task_id::text,
        'prerequisiteTaskId', prerequisite_task_id::text,
        'onSuccess', on_success, 'onFailure', on_failure,
        'onCancellation', on_cancellation,
        'createdAt', workhorse.dashboard_iso_v1(created_at),
        'releasedAt', workhorse.dashboard_iso_v1(released_at), 'resolution', resolution
      ) ORDER BY dependent_task_id, prerequisite_task_id) FILTER (WHERE ordinal <= 100),
        '[]'::jsonb),
      'truncated', count(*) > 100
    ) AS value
      FROM (
        SELECT dependency.*, row_number() OVER (
          ORDER BY dependent_task_id, prerequisite_task_id) AS ordinal
          FROM parameters
          JOIN workhorse.dashboard_task_dependency_v1 dependency
            ON dependency.dependent_task_id = parameters.task_id
            OR dependency.prerequisite_task_id = parameters.task_id
         ORDER BY dependent_task_id, prerequisite_task_id LIMIT 101
      ) bounded
  ), child_lineage AS (
    SELECT jsonb_build_object(
      'records', COALESCE(jsonb_agg(jsonb_build_object(
        'parentTaskId', parent_task_id::text, 'childTaskId', child_task_id::text,
        'name', child_name, 'type', child_type,
        'createdAt', workhorse.dashboard_iso_v1(created_at),
        'joinedAt', workhorse.dashboard_iso_v1(joined_at),
        'outcomeState', outcome_state,
        'error', workhorse.dashboard_error_without_stack_v1(outcome_error, redact)
      ) ORDER BY created_at, parent_task_id, child_task_id) FILTER (WHERE ordinal <= 101),
        '[]'::jsonb),
      'truncated', count(*) > 101
    ) AS value
      FROM (
        SELECT edge.*, child.task_type AS child_type, outcome.state AS outcome_state,
               outcome.error AS outcome_error, parameters.redact,
               row_number() OVER (ORDER BY edge.created_at, edge.parent_task_id,
                                            edge.child_task_id) AS ordinal
          FROM parameters
          JOIN workhorse.dashboard_task_child_v1 edge
            ON edge.parent_task_id = parameters.task_id OR edge.child_task_id = parameters.task_id
          JOIN workhorse.dashboard_task_v1 child ON child.id = edge.child_task_id
          LEFT JOIN workhorse.dashboard_task_outcome_v1 outcome ON outcome.task_id = edge.child_task_id
         ORDER BY edge.created_at, edge.parent_task_id, edge.child_task_id LIMIT 102
      ) bounded
  ), redrive_lineage AS (
    SELECT jsonb_build_object(
      'records', COALESCE(jsonb_agg(jsonb_build_object(
        'sourceTaskId', source_task_id::text, 'targetTaskId', target_task_id::text,
        'requestedBy', requested_by, 'reason', reason,
        'requestIdPreview', request_id_preview, 'requestIdDigest', request_id_digest,
        'requestIdLength', request_id_length, 'sourceState', source_state,
        'targetInitialState', target_initial_state,
        'requestedAt', workhorse.dashboard_iso_v1(requested_at)
      ) ORDER BY ordinal) FILTER (WHERE ordinal <= 100), '[]'::jsonb),
      'truncated', count(*) > 100
    ) AS value
      FROM (
        SELECT lineage.*
          FROM parameters
          CROSS JOIN LATERAL workhorse.redrive_lineage_v1(parameters.task_id, 101)
            WITH ORDINALITY AS lineage(
              source_task_id, target_task_id, requested_by, reason, request_id_preview,
              request_id_digest, request_id_length, source_state, target_initial_state,
              requested_at, ordinal
            )
      ) bounded
  ), concurrency_policy AS (
    SELECT CASE WHEN policy.queue_name IS NULL THEN NULL ELSE jsonb_build_object(
      'namespace', policy.namespace, 'maxActive', policy.max_active,
      'utilizationKnown', measured.value IS NOT NULL,
      'active', COALESCE((measured.value->>'active')::integer, 0),
      'available', COALESCE(GREATEST(0, policy.max_active -
        (measured.value->>'active')::integer), 0),
      'blockedReady', COALESCE((measured.value->>'blocked_ready')::integer, 0),
      'maxActivePerKey', policy.max_active_per_key,
      'saturatedKeys', COALESCE((measured.value->>'saturated_keys')::integer, 0),
      'highestKeyActive', COALESCE((measured.value->>'highest_key_active')::integer, 0)
    ) END AS value
      FROM task
      LEFT JOIN workhorse.dashboard_concurrency_policy_v1 policy
        ON policy.queue_name = task.queue
      LEFT JOIN LATERAL (
        SELECT item AS value
          FROM jsonb_array_elements(CASE WHEN task.runtime_state IS NULL THEN '[]'::jsonb
            ELSE COALESCE(p_input->'health', workhorse.queue_health_v1())->'concurrency_policies'
            END) item
         WHERE item->>'queue_name' = task.queue
      ) measured ON true
  ), signal_wait AS (
    SELECT CASE WHEN wait_name IS NOT NULL AND signal_wait_deadline_at IS NOT NULL
      THEN jsonb_build_object('name', wait_name, 'deadlineAt',
        workhorse.dashboard_iso_v1(signal_wait_deadline_at)) END AS value FROM task
  ), progress AS (
    SELECT CASE WHEN progress_revision IS NOT NULL THEN jsonb_build_object(
      'value', progress_value, 'revision', progress_revision, 'attempt', progress_attempt,
      'fenceToken', progress_fence_token, 'workerId', progress_worker_id,
      'createdAt', workhorse.dashboard_iso_v1(progress_created_at),
      'updatedAt', workhorse.dashboard_iso_v1(progress_updated_at)) END AS value FROM task
  ), current_state AS (
    SELECT jsonb_build_object(
      'runtime', CASE WHEN runtime_state IS NOT NULL THEN jsonb_build_object(
        'state', runtime_state, 'attempt', runtime_attempt,
        'runAt', workhorse.dashboard_iso_v1(run_at),
        'readyAt', workhorse.dashboard_iso_v1(ready_at), 'workerId', worker_id,
        'fenceToken', fence_token, 'acquiredAt', workhorse.dashboard_iso_v1(acquired_at),
        'heartbeatAt', workhorse.dashboard_iso_v1(heartbeat_at),
        'expiresAt', workhorse.dashboard_iso_v1(expires_at), 'waitName', wait_name,
        'attemptStartedAt', workhorse.dashboard_iso_v1(attempt_started_at),
        'attemptTimeoutAt', workhorse.dashboard_iso_v1(attempt_timeout_at),
        'cancellation', CASE WHEN cancel_requested_at IS NOT NULL THEN jsonb_build_object(
          'requestedAt', workhorse.dashboard_iso_v1(cancel_requested_at),
          'requestedBy', NULLIF(cancel_requested_by, ''),
          'reason', NULLIF(cancel_reason, '')) END,
        'error', workhorse.dashboard_error_without_stack_v1(runtime_error, parameters.redact))
        || permit_detail END,
      'outcome', CASE WHEN outcome_state IS NOT NULL THEN jsonb_build_object(
        'state', outcome_state, 'attempt', outcome_attempt,
        'finishedAt', workhorse.dashboard_iso_v1(finished_at),
        -- A result larger than the inline bound is reported by size alone, exactly as a checkpoint
        -- value is. `dashboard_task_value_v1` returns the one an operator opens.
        'result', CASE WHEN task_values.result_bytes <= task_values.inline_bytes THEN result END,
        'resultBytes', task_values.result_bytes,
        'resultOmitted', task_values.result_bytes > task_values.inline_bytes,
        'error', workhorse.dashboard_error_without_stack_v1(outcome_error, parameters.redact)) END,
      -- The result appears under the outcome alone. A result exists only once a task finishes, so
      -- a second copy beside it doubled what a megabyte result costs to open and named no new fact.
      'error', workhorse.dashboard_error_without_stack_v1(
        COALESCE(outcome_error, runtime_error), parameters.redact)
    ) AS value FROM task CROSS JOIN task_values CROSS JOIN parameters
  ), batch_executions AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', batch_id, 'attempt', selected_attempt,
      'dispatchedAt', workhorse.dashboard_iso_v1(dispatched_at),
      'batchWideFailure', batch_wide_failure, 'members', members
    ) ORDER BY dispatched_at, batch_id), '[]'::jsonb) AS value
      FROM (
        SELECT batch_id, selected_attempt, dispatched_at, batch_wide_failure,
               jsonb_agg(jsonb_build_object(
                 'id', member_task_id, 'type', task_type, 'attempt', attempt,
                 'outcome', outcome,
                 'error', workhorse.dashboard_error_without_stack_v1(error, redact))
                 ORDER BY ordinal) AS members
          FROM (
            SELECT dispatch.details->>'batch_id' AS batch_id,
                   dispatch.attempt AS selected_attempt,
                   dispatch.occurred_at AS dispatched_at,
                   EXISTS (
                     SELECT 1 FROM workhorse.dashboard_task_event_v1 failure
                      WHERE failure.task_id = dispatch.task_id
                        AND failure.attempt = dispatch.attempt
                        AND failure.event_type = 'batch_failed'
                        AND failure.details->>'batch_id' = dispatch.details->>'batch_id'
                   ) AS batch_wide_failure,
                   member.ordinal, member.value->>'task_id' AS member_task_id,
                   COALESCE(member_task.task_type, selected_task.task_type) AS task_type,
                   (member.value->>'attempt')::integer AS attempt,
                   history.outcome, history.error, parameters.redact
              FROM parameters
              JOIN workhorse.dashboard_task_event_v1 dispatch
                ON dispatch.task_id = parameters.task_id AND dispatch.event_type = 'batch_dispatched'
              CROSS JOIN LATERAL jsonb_array_elements(dispatch.details->'members')
                WITH ORDINALITY AS member(value, ordinal)
              JOIN workhorse.dashboard_task_v1 selected_task ON selected_task.id = dispatch.task_id
              LEFT JOIN workhorse.dashboard_task_v1 member_task
                ON member_task.id = (member.value->>'task_id')::uuid
              LEFT JOIN workhorse.dashboard_attempt_history_v1 history
                ON history.task_id = (member.value->>'task_id')::uuid
               AND history.attempt = (member.value->>'attempt')::integer
          ) batch_rows
         GROUP BY batch_id, selected_attempt, dispatched_at, batch_wide_failure, redact
      ) executions
  -- Each history section keeps its most recent rows and reports that it was cut. A task that
  -- retried for days would otherwise put its whole recorded life into one drawer, and the event
  -- feed filtered by this task identity is where the rest of it stays readable.
  ), attempts AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'attempt', attempt, 'workerId', worker_id, 'outcome', outcome,
      'startedAt', workhorse.dashboard_iso_v1(started_at),
      'claimedAt', workhorse.dashboard_iso_v1(claimed_at),
      'finishedAt', workhorse.dashboard_iso_v1(finished_at),
      'durationMs', extract(epoch FROM finished_at - claimed_at) * 1000,
      'executionMs', extract(epoch FROM finished_at - claimed_at) * 1000,
      'elapsedMs', extract(epoch FROM finished_at - started_at) * 1000,
      'error', workhorse.dashboard_error_without_stack_v1(error, redact))
      ORDER BY attempt, attempt_id)
      FILTER (WHERE ordinal <= workhorse.dashboard_task_detail_limit_v1()), '[]'::jsonb) AS value,
      count(*) > workhorse.dashboard_task_detail_limit_v1() AS truncated
      FROM (
        SELECT recent.*, row_number() OVER (ORDER BY recent.attempt DESC, recent.attempt_id DESC)
                 AS ordinal
          FROM (
            SELECT history.*, parameters.redact FROM parameters
              JOIN workhorse.dashboard_attempt_history_v1 history
                ON history.task_id = parameters.task_id
             ORDER BY history.attempt DESC, history.attempt_id DESC
             LIMIT workhorse.dashboard_task_detail_limit_v1() + 1
          ) recent
      ) bounded
  ), checkpoints AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'name', checkpoint_name,
      'value', CASE WHEN value_bytes <= workhorse.dashboard_inline_value_bytes_v1()
                    THEN checkpoint_value END,
      'valueBytes', value_bytes,
      'valueOmitted', value_bytes > workhorse.dashboard_inline_value_bytes_v1(),
      'attempt', attempt,
      'fenceToken', fence_token::text, 'workerId', worker_id,
      'createdAt', workhorse.dashboard_iso_v1(created_at)
    ) ORDER BY created_at, checkpoint_name)
      FILTER (WHERE ordinal <= workhorse.dashboard_task_detail_limit_v1()), '[]'::jsonb) AS value,
      count(*) > workhorse.dashboard_task_detail_limit_v1() AS truncated
      FROM (
        SELECT recent.*,
               row_number() OVER (ORDER BY recent.created_at DESC, recent.checkpoint_name DESC)
                 AS ordinal
          FROM (
            SELECT checkpoint.*,
                   octet_length(checkpoint.checkpoint_value::text) AS value_bytes
              FROM parameters
              JOIN workhorse.dashboard_task_checkpoint_v1 checkpoint
                ON checkpoint.task_id = parameters.task_id
             ORDER BY checkpoint.created_at DESC, checkpoint.checkpoint_name DESC
             LIMIT workhorse.dashboard_task_detail_limit_v1() + 1
          ) recent
      ) bounded
  ), waits AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'name', wait_name, 'mode', mode, 'durationMs', duration_ms,
      'requestedWakeAt', workhorse.dashboard_iso_v1(requested_wake_at),
      'wakeAt', workhorse.dashboard_iso_v1(wake_at), 'attempt', attempt,
      'fenceToken', fence_token::text, 'workerId', worker_id,
      'createdAt', workhorse.dashboard_iso_v1(created_at)
    ) ORDER BY created_at, wait_name)
      FILTER (WHERE ordinal <= workhorse.dashboard_task_detail_limit_v1()), '[]'::jsonb) AS value,
      count(*) > workhorse.dashboard_task_detail_limit_v1() AS truncated
      FROM (
        SELECT recent.*,
               row_number() OVER (ORDER BY recent.created_at DESC, recent.wait_name DESC) AS ordinal
          FROM (
            SELECT wait_record.* FROM parameters
              JOIN workhorse.dashboard_task_wait_v1 wait_record
                ON wait_record.task_id = parameters.task_id
             ORDER BY wait_record.created_at DESC, wait_record.wait_name DESC
             LIMIT workhorse.dashboard_task_detail_limit_v1() + 1
          ) recent
      ) bounded
  ), events AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', event_id::text, 'attempt', attempt, 'type', event_type,
      'details', workhorse.dashboard_details_without_stack_v1(details, redact),
      'occurredAt', workhorse.dashboard_iso_v1(occurred_at)
    ) ORDER BY occurred_at, event_id)
      FILTER (WHERE ordinal <= workhorse.dashboard_task_event_limit_v1()), '[]'::jsonb) AS value,
      count(*) > workhorse.dashboard_task_event_limit_v1() AS truncated,
      (array_agg(details ORDER BY occurred_at, event_id)
        FILTER (WHERE event_type = 'enqueued'))[1] AS enqueued_details
      FROM (
        SELECT recent.*,
               row_number() OVER (ORDER BY recent.occurred_at DESC, recent.event_id DESC) AS ordinal
          FROM (
            SELECT event_record.*, parameters.redact FROM parameters
              JOIN workhorse.dashboard_task_event_v1 event_record
                ON event_record.task_id = parameters.task_id
             ORDER BY event_record.occurred_at DESC, event_record.event_id DESC
             LIMIT workhorse.dashboard_task_event_limit_v1() + 1
          ) recent
      ) bounded
  )
  SELECT jsonb_build_object(
    'featureHints', (SELECT feature_hints FROM workhorse.dashboard_task_feature_hints_v1(
      task.id, NULL, task.deadline_at, task.execution_timeout_ms,
      task.concurrency_key IS NOT NULL, task.budget_name, task.budget_cost,
      CASE WHEN task.runtime_state IS NOT NULL THEN task.queue END,
      COALESCE(events.enqueued_details, CASE WHEN events.truncated THEN
        workhorse.dashboard_initial_enqueue_v1(task.id, task.created_at) END))),
    'tags', task.tags,
    'canCompleteHumanWait', COALESCE((p_input->>'canCompleteHumanWait')::boolean, false),
    'humanWait', (SELECT jsonb_build_object(
      'name', wait.token_name, 'context', wait.context,
      'deadlineAt', workhorse.dashboard_iso_v1(wait.deadline_at))
      FROM workhorse.dashboard_human_wait_v1 wait WHERE wait.task_id = task.id),
    -- A task is a member of one group at most, so the member row is the one group of the task.
    'group', (SELECT jsonb_build_object(
      'id', task_group.id::text, 'position', member.position, 'state', task_group.state)
      FROM workhorse.task_group_member member
      JOIN workhorse.task_group task_group ON task_group.id = member.group_id
     WHERE member.task_id = task.id),
    'identity', identity.value,
    'dependencyLineage', dependency_lineage.value,
    'childLineage', child_lineage.value,
    'redriveLineage', redrive_lineage.value,
    'concurrencyPolicy', concurrency_policy.value,
    'signalWait', signal_wait.value,
    'canSignal', parameters.can_signal,
    'payload', CASE WHEN task_values.payload_bytes <= task_values.inline_bytes
                    THEN task.payload END,
    'payloadBytes', task_values.payload_bytes,
    'payloadOmitted', task_values.payload_bytes > task_values.inline_bytes,
    'progress', progress.value,
    'durability', NULL,
    'current', current_state.value,
    'batchExecutions', batch_executions.value,
    'attempts', attempts.value,
    'checkpoints', checkpoints.value,
    'waits', waits.value,
    'events', events.value,
    'truncated', jsonb_build_object(
      'attempts', attempts.truncated, 'checkpoints', checkpoints.truncated,
      'waits', waits.truncated, 'events', events.truncated)
  ) || CASE WHEN task.budget_name IS NULL THEN '{}'::jsonb ELSE
    jsonb_build_object('claimBudget', jsonb_build_object(
      'name', task.budget_name, 'cost', task.budget_cost
    ) || CASE WHEN task.runtime_state = 'ready' THEN
      jsonb_build_object('current', (SELECT value FROM current_budget))
    ELSE '{}'::jsonb END)
  END
    FROM parameters
    JOIN task ON true
    JOIN task_values ON true
    JOIN identity ON true
    JOIN dependency_lineage ON true
    JOIN child_lineage ON true
    JOIN redrive_lineage ON true
    JOIN concurrency_policy ON true
    JOIN signal_wait ON true
    JOIN progress ON true
    JOIN current_state ON true
    JOIN batch_executions ON true
    JOIN attempts ON true
    JOIN checkpoints ON true
    JOIN waits ON true
    JOIN events ON true;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_tasks_cursor_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET jit = off
AS $$
DECLARE
  v_backwards boolean := COALESCE(p_input->>'direction', 'next') = 'previous';
  v_priority boolean := COALESCE(p_input->>'sort', 'updated') = 'priority';
  v_order text;
  v_cursor text := 'true';
  v_comparison text;
  v_scope text := '';
  v_query text;
  v_result jsonb;
BEGIN
  -- Only fixed SQL fragments enter the query. Values stay in the bound JSON parameter.
  -- A custom plan can simplify absent filters and seek the terminal update-time index.
  -- A queue or task-type filter joins the routing projection so its index prunes before the
  -- ordering walk reads a task. Absent both, no join enters the query and the walk stays on the
  -- update-time indexes, which already return the page in order.
  IF NULLIF(p_input->>'queue', '') IS NOT NULL OR NULLIF(p_input->>'taskType', '') IS NOT NULL THEN
    v_scope := $scope$      JOIN (
        SELECT query_row.task_id FROM workhorse.dashboard_task_query_v1 query_row
         WHERE (NULLIF($1->>'queue', '') IS NULL
                OR query_row.queue_name = NULLIF($1->>'queue', ''))
           AND (NULLIF($1->>'taskType', '') IS NULL
                OR query_row.task_type = NULLIF($1->>'taskType', ''))
      ) task_scope ON task_scope.task_id = __scope_task__$scope$;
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
           CASE WHEN NULLIF($1->>'search', '') IS NULL THEN NULL ELSE
             '%' || replace(replace(replace(replace(
               $1->>'search', '!', '!!'), '%', '!%'), '_', '!_'), '*', '%') || '%'
           END AS search_filter,
           COALESCE(NULLIF($1->>'page', '')::integer, 1) AS page,
           COALESCE(NULLIF($1->>'pageSize', '')::integer, 50) AS page_size,
           COALESCE(NULLIF($1->>'sort', ''), 'updated') AS sort,
           COALESCE(($1->>'canCompleteHumanWait')::boolean, false)
             AS can_complete_human_wait
  ), task_rows AS NOT MATERIALIZED (
    SELECT r.task_id AS id, j.queue_name AS queue, j.task_type AS type, j.priority,
           r.state, r.current_attempt AS attempt, j.tags,
           r.worker_id AS current_worker_id, r.wait_name, r.updated_at
      FROM workhorse.dashboard_task_runtime_v1 r
      JOIN workhorse.dashboard_task_v1 j ON j.id = r.task_id
__runtime_scope__
    UNION ALL
    SELECT o.task_id AS id, j.queue_name AS queue, j.task_type AS type, j.priority,
           o.state, o.current_attempt AS attempt, j.tags,
           NULL::text AS current_worker_id, NULL::text AS wait_name, o.updated_at
      FROM workhorse.dashboard_task_outcome_v1 o
      JOIN workhorse.dashboard_task_v1 j ON j.id = o.task_id
__outcome_scope__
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
       AND (cardinality(parameters.tag_filter) = 0 OR task_rows.tags && parameters.tag_filter)
       AND (parameters.search_filter IS NULL
            OR task_rows.type ILIKE parameters.search_filter ESCAPE '!'
            OR task_rows.queue ILIKE parameters.search_filter ESCAPE '!'
            OR task_rows.id::text ILIKE parameters.search_filter ESCAPE '!')
  ), candidates AS MATERIALIZED (
    SELECT filtered.id, filtered.priority, filtered.updated_at, parameters.worker_filter
      FROM filtered CROSS JOIN parameters
     WHERE __cursor__
     ORDER BY __order__
     LIMIT (SELECT page_size + 1 FROM parameters)
  ), page_ids AS MATERIALIZED (
    SELECT candidates.* FROM candidates CROSS JOIN parameters
     ORDER BY __order__
     LIMIT (SELECT page_size FROM parameters)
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
  v_query := replace(v_query, '__runtime_scope__', replace(v_scope, '__scope_task__', 'r.task_id'));
  v_query := replace(v_query, '__outcome_scope__', replace(v_scope, '__scope_task__', 'o.task_id'));
  EXECUTE v_query INTO v_result USING p_input;
  RETURN v_result;
END;
$$;
