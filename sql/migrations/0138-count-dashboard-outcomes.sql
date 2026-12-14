-- workhorse-migration: {"kind":"additive","execution":"nontransactional"}

DO $$
DECLARE
  v_start uuid := '00000000-0000-0000-0000-000000000000';
  v_batch uuid[];
BEGIN
  LOOP
    v_batch := ARRAY(
      SELECT task_id FROM workhorse.task_outcome
       WHERE task_id >= v_start AND queue_name IS NULL
       ORDER BY task_id LIMIT 5000
    );
    EXIT WHEN cardinality(v_batch) = 0;
    UPDATE workhorse.task_outcome outcome
       SET queue_name = task.queue_name
      FROM workhorse.task task
     WHERE outcome.task_id = ANY(v_batch) AND task.id = outcome.task_id
       AND outcome.queue_name IS NULL;
    v_start := v_batch[cardinality(v_batch)];
    COMMIT;
  END LOOP;
END;
$$;

DO $$
DECLARE
  v_index text;
BEGIN
  FOREACH v_index IN ARRAY ARRAY[
    'workhorse.task_outcome_state_queue_idx',
    'workhorse.task_outcome_retried_idx',
    'workhorse.fast_task_outcome_state_queue_idx',
    'workhorse.fast_task_outcome_retried_idx'
  ] LOOP
    IF EXISTS (
      SELECT 1 FROM pg_index entry WHERE entry.indexrelid = to_regclass(v_index)
        AND NOT (entry.indisvalid AND entry.indisready)
    ) THEN
      RAISE EXCEPTION USING ERRCODE = 'object_not_in_prerequisite_state',
        MESSAGE = format('%s is invalid. Run DROP INDEX CONCURRENTLY IF EXISTS %s, then run the migration again.',
                         v_index, v_index);
    END IF;
  END LOOP;
END;
$$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS task_outcome_state_queue_idx
  ON workhorse.task_outcome (state, queue_name);
CREATE INDEX CONCURRENTLY IF NOT EXISTS task_outcome_retried_idx
  ON workhorse.task_outcome (current_attempt) WHERE current_attempt > 1;
CREATE STATISTICS IF NOT EXISTS workhorse.task_outcome_state_queue_stats (mcv)
  ON state, queue_name FROM workhorse.task_outcome;

CREATE INDEX CONCURRENTLY IF NOT EXISTS fast_task_outcome_state_queue_idx
  ON workhorse.fast_task_outcome (state, queue_name);
CREATE INDEX CONCURRENTLY IF NOT EXISTS fast_task_outcome_retried_idx
  ON workhorse.fast_task_outcome (attempt) WHERE attempt > 1;
CREATE STATISTICS IF NOT EXISTS workhorse.fast_task_outcome_state_queue_stats (mcv)
  ON state, queue_name FROM workhorse.fast_task_outcome;

ANALYZE workhorse.task_outcome;
ANALYZE workhorse.fast_task_outcome;

CREATE OR REPLACE FUNCTION workhorse.dashboard_outcome_stats_internal_v1()
RETURNS boolean
LANGUAGE sql STABLE
AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class relation
     WHERE relation.oid IN ('workhorse.task_outcome'::regclass, 'workhorse.fast_task_outcome'::regclass)
       AND pg_relation_size(relation.oid) > 0
       AND (relation.reltuples <= 0 OR relation.relpages <= 0
         OR pg_relation_size(relation.oid) > 1.2 * relation.relpages * current_setting('block_size')::bigint
         OR pg_stat_get_mod_since_analyze(relation.oid) > 0.2 * relation.reltuples
         OR NOT EXISTS (
           SELECT FROM pg_catalog.pg_stats stats
            WHERE stats.schemaname = 'workhorse' AND stats.tablename = relation.relname
              AND stats.attname = 'state' AND NOT stats.inherited))
  );
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_outcome_estimate_internal_v1(p_state text, p_queue text)
RETURNS bigint
LANGUAGE plpgsql
AS $$
DECLARE
  v_plan jsonb;
BEGIN
  EXECUTE 'EXPLAIN (FORMAT JSON) SELECT 1 FROM ('
          'SELECT state, queue_name, current_attempt FROM workhorse.task_outcome UNION ALL '
          'SELECT state, queue_name, attempt FROM workhorse.fast_task_outcome) outcomes WHERE '
          || CASE WHEN p_state = 'retried' THEN 'current_attempt > 1' ELSE 'state = $1' END
          || CASE WHEN p_queue IS NULL THEN '' ELSE ' AND queue_name = $2' END
    INTO v_plan USING p_state, p_queue;
  RETURN (v_plan->0->'Plan'->>'Plan Rows')::bigint;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_outcome_counts_internal_v1(p_queue text, p_has_stats boolean)
RETURNS jsonb
LANGUAGE plpgsql STABLE
SET enable_seqscan = off
SET enable_bitmapscan = off
AS $$
DECLARE
  v_state text;
  v_key text;
  v_count bigint;
  v_counts jsonb := '{}';
  v_accuracy jsonb := '{}';
BEGIN
  FOREACH v_state IN ARRAY ARRAY['succeeded', 'failed', 'canceled', 'retried'] LOOP
    EXIT WHEN v_state = 'retried' AND p_queue IS NOT NULL;
    v_key := CASE WHEN p_queue IS NOT NULL THEN v_state
                  WHEN v_state = 'succeeded' THEN 'completed'
                  WHEN v_state = 'failed' THEN 'discarded' ELSE v_state END;
    IF p_queue IS NOT NULL THEN
      SELECT count(*) INTO v_count FROM (
        (SELECT 1 FROM workhorse.task_outcome
          WHERE state = v_state AND queue_name = p_queue LIMIT 1001)
        UNION ALL
        (SELECT 1 FROM workhorse.fast_task_outcome
          WHERE state = v_state AND queue_name = p_queue LIMIT 1001)
        LIMIT 1001
      ) matches;
    ELSIF v_state = 'retried' THEN
      SELECT count(*) INTO v_count FROM (
        (SELECT 1 FROM workhorse.task_outcome WHERE current_attempt > 1 LIMIT 1001)
        UNION ALL
        (SELECT 1 FROM workhorse.fast_task_outcome WHERE attempt > 1 LIMIT 1001)
        LIMIT 1001
      ) matches;
    ELSE
      SELECT count(*) INTO v_count FROM (
        (SELECT 1 FROM workhorse.task_outcome WHERE state = v_state LIMIT 1001)
        UNION ALL
        (SELECT 1 FROM workhorse.fast_task_outcome WHERE state = v_state LIMIT 1001)
        LIMIT 1001
      ) matches;
    END IF;
    IF v_count = 1001 THEN
      IF p_has_stats THEN
        v_count := GREATEST(v_count, workhorse.dashboard_outcome_estimate_internal_v1(v_state, p_queue));
      END IF;
      v_accuracy := v_accuracy || jsonb_build_object(v_key,
        CASE WHEN p_has_stats THEN 'estimate' ELSE 'lowerBound' END);
    END IF;
    v_counts := v_counts || jsonb_build_object(v_key, v_count);
  END LOOP;
  IF v_accuracy <> '{}' THEN
    v_counts := v_counts || jsonb_build_object('countAccuracy', v_accuracy);
  END IF;
  RETURN v_counts;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_task_counts_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql STABLE
SET jit = off
AS $$
DECLARE
  v_estimate bigint;
  v_live record;
  v_terminal jsonb;
  v_accuracy text;
BEGIN
  SELECT estimate INTO v_estimate FROM workhorse.dashboard_task_estimate_v1();
  -- The estimate follows the current size of task, so a bulk insert before ANALYZE still selects
  -- the estimate branch.
  IF v_estimate < 50000 THEN
    RETURN (
      WITH tasks AS (
        SELECT COALESCE(r.state, o.state) AS state,
               -- Both wait views require this predicate, so the guard only skips probes that
               -- could never match.
               r.state = 'scheduled' AND r.wait_name IS NOT NULL AND EXISTS (
                 SELECT 1 FROM workhorse.dashboard_signal_wait_v1 signal_wait
                  WHERE signal_wait.task_id = j.id
                 UNION ALL
                 SELECT 1 FROM workhorse.dashboard_human_wait_v1 human_wait
                  WHERE human_wait.task_id = j.id
               ) AS external_wait,
               COALESCE(r.current_attempt, o.current_attempt) AS attempt
          FROM workhorse.dashboard_task_v1 j
          LEFT JOIN workhorse.dashboard_task_runtime_v1 r ON r.task_id = j.id
          LEFT JOIN workhorse.dashboard_task_outcome_v1 o ON o.task_id = j.id
      )
      SELECT jsonb_build_object(
        'all', count(*)::integer,
        'blocked', count(*) FILTER (WHERE state = 'blocked')::integer,
        'waiting', count(*) FILTER (WHERE external_wait)::integer,
        'scheduled', count(*) FILTER (WHERE state = 'scheduled')::integer,
        'retried', count(*) FILTER (WHERE attempt > 1)::integer,
        'queued', count(*) FILTER (WHERE state = 'ready')::integer,
        'running', count(*) FILTER (WHERE state = 'active')::integer,
        'completed', count(*) FILTER (WHERE state = 'succeeded')::integer,
        'discarded', count(*) FILTER (WHERE state = 'failed')::integer,
        'canceled', count(*) FILTER (WHERE state = 'canceled')::integer)
        FROM tasks
    );
  END IF;

  SELECT count(*) AS total, count(*) FILTER (WHERE state = 'blocked')::integer AS blocked,
         count(*) FILTER (WHERE state = 'scheduled' AND wait_name IS NOT NULL AND EXISTS (
           SELECT 1 FROM workhorse.dashboard_signal_wait_v1 signal_wait
            WHERE signal_wait.task_id = runtime.task_id
           UNION ALL
           SELECT 1 FROM workhorse.dashboard_human_wait_v1 human_wait
            WHERE human_wait.task_id = runtime.task_id
         ))::integer AS waiting,
         count(*) FILTER (WHERE state = 'scheduled')::integer AS scheduled,
         count(*) FILTER (WHERE state = 'ready')::integer AS queued,
         count(*) FILTER (WHERE state = 'active')::integer AS running,
         count(*) FILTER (WHERE current_attempt > 1)::integer AS retried
    INTO v_live
    FROM workhorse.dashboard_task_runtime_v1 runtime;

  v_terminal := workhorse.dashboard_outcome_counts_internal_v1(NULL, workhorse.dashboard_outcome_stats_internal_v1());
  v_accuracy := COALESCE(v_terminal #>> '{countAccuracy,completed}',
                         v_terminal #>> '{countAccuracy,discarded}',
                         v_terminal #>> '{countAccuracy,canceled}');
  IF v_accuracy IS NOT NULL THEN
    v_terminal := jsonb_set(v_terminal, '{countAccuracy,all}', to_jsonb(v_accuracy));
  END IF;
  RETURN v_terminal || jsonb_build_object(
    'all', v_live.total + (v_terminal->>'completed')::bigint + (v_terminal->>'discarded')::bigint
            + (v_terminal->>'canceled')::bigint,
    'blocked', v_live.blocked, 'waiting', v_live.waiting, 'scheduled', v_live.scheduled,
    'retried', v_live.retried + (v_terminal->>'retried')::bigint,
    'queued', v_live.queued, 'running', v_live.running);
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_queues_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql STABLE
SET jit = off
AS $$
DECLARE
  v_adaptive boolean;
  v_has_stats boolean;
  v_health jsonb;
  v_queues jsonb := '[]'::jsonb;
  v_row record;
  v_terminal jsonb;
  v_concurrency jsonb;
  v_rate_limit jsonb;
BEGIN
  SELECT estimate >= 50000 INTO v_adaptive
    FROM workhorse.dashboard_task_estimate_v1();
  IF v_adaptive THEN
    v_has_stats := workhorse.dashboard_outcome_stats_internal_v1();
  END IF;
  v_health := COALESCE(p_input->'health', workhorse.queue_health_v1());

  FOR v_row IN
    WITH RECURSIVE task_queues(queue_name) AS (
      SELECT min(queue_name) FROM workhorse.dashboard_task_query_v1
      UNION ALL
      SELECT (
        SELECT min(query_row.queue_name)
          FROM workhorse.dashboard_task_query_v1 query_row
         WHERE query_row.queue_name > task_queues.queue_name
      ) FROM task_queues WHERE task_queues.queue_name IS NOT NULL
    ), known_queues AS (
      SELECT queue_name FROM task_queues WHERE queue_name IS NOT NULL
      UNION SELECT queue_name FROM workhorse.dashboard_queue_control_v1
      UNION SELECT queue_name FROM workhorse.dashboard_concurrency_policy_v1
      UNION SELECT queue_name FROM workhorse.dashboard_rate_limit_policy_v1
    ), live_counts AS (
      SELECT queue_name,
             count(*) FILTER (WHERE state = 'scheduled')::integer AS scheduled,
             count(*) FILTER (WHERE state = 'ready')::integer AS ready,
             count(*) FILTER (WHERE state = 'active')::integer AS active
        FROM workhorse.dashboard_task_runtime_v1 GROUP BY queue_name
    ), terminal_counts AS (
      SELECT task.queue_name,
             count(*) FILTER (WHERE outcome.state = 'succeeded')::integer AS succeeded,
             count(*) FILTER (WHERE outcome.state = 'failed')::integer AS failed,
             count(*) FILTER (WHERE outcome.state = 'canceled')::integer AS canceled
        FROM workhorse.dashboard_task_outcome_v1 outcome
        JOIN workhorse.dashboard_task_v1 task ON task.id = outcome.task_id
       WHERE NOT v_adaptive GROUP BY task.queue_name
    )
    SELECT known.queue_name AS queue, COALESCE(control.paused, false) AS paused,
           COALESCE(control.tier, 'full') AS tier,
           COALESCE(control.record_attempts, false) AS record_attempts,
           COALESCE(control.record_claims, false) AS record_claims,
           COALESCE(live.scheduled, 0)::integer AS scheduled,
           COALESCE(live.ready, 0)::integer AS ready,
           COALESCE(live.active, 0)::integer AS active,
           COALESCE(terminal.succeeded, 0)::integer AS succeeded,
           COALESCE(terminal.failed, 0)::integer AS failed,
           COALESCE(terminal.canceled, 0)::integer AS canceled
      FROM known_queues known
      LEFT JOIN workhorse.dashboard_queue_control_v1 control USING (queue_name)
      LEFT JOIN live_counts live USING (queue_name)
      LEFT JOIN terminal_counts terminal USING (queue_name)
     ORDER BY known.queue_name
  LOOP
    IF v_adaptive THEN
      v_terminal := workhorse.dashboard_outcome_counts_internal_v1(v_row.queue, v_has_stats);
    ELSE
      v_terminal := jsonb_build_object('succeeded', v_row.succeeded, 'failed', v_row.failed,
                                       'canceled', v_row.canceled);
    END IF;

    SELECT jsonb_build_object(
             'namespace', policy->>'namespace',
             'maxActive', (policy->>'max_active')::integer,
             'utilizationKnown', true,
             'active', (policy->>'active')::integer,
             'available', GREATEST(0, (policy->>'max_active')::integer -
                                       (policy->>'active')::integer),
             'blockedReady', (policy->>'blocked_ready')::integer,
             'maxActivePerKey', (policy->>'max_active_per_key')::integer,
             'saturatedKeys', (policy->>'saturated_keys')::integer,
             'highestKeyActive', (policy->>'highest_key_active')::integer)
      INTO v_concurrency
      FROM jsonb_array_elements(v_health->'concurrency_policies') policy
     WHERE policy->>'queue_name' = v_row.queue;
    SELECT jsonb_build_object(
             'namespace', policy->>'namespace',
             'rate', jsonb_build_object('limit', (policy->>'rate_limit')::integer,
               'intervalMs', (policy->>'rate_interval_ms')::integer,
               'burst', (policy->>'rate_burst')::integer),
             'perKey', CASE WHEN policy->'per_key_limit' = 'null'::jsonb THEN NULL
               ELSE jsonb_build_object('limit', (policy->>'per_key_limit')::integer,
                 'intervalMs', (policy->>'per_key_interval_ms')::integer,
                 'burst', (policy->>'per_key_burst')::integer) END,
             'availableTokens', (policy->>'available_tokens')::numeric,
             'throttledReady', (policy->>'throttled_ready')::integer,
             'throttledKeys', (policy->>'throttled_keys')::integer,
             'nextEligibleAt',
             workhorse.dashboard_iso_v1((policy->>'next_eligible_at')::timestamptz))
      INTO v_rate_limit
      FROM jsonb_array_elements(v_health->'rate_limit_policies') policy
     WHERE policy->>'queue_name' = v_row.queue;

    v_queues := v_queues || jsonb_build_array(v_terminal || jsonb_build_object(
      'queue', v_row.queue, 'paused', v_row.paused, 'scheduled', v_row.scheduled,
      'ready', v_row.ready, 'active', v_row.active,
      'terminalCountsApproximate', v_terminal ? 'countAccuracy',
      'concurrencyPolicy', v_concurrency, 'rateLimitPolicy', v_rate_limit,
      'tier', v_row.tier, 'recordAttempts', v_row.record_attempts,
      'recordClaims', v_row.record_claims));
  END LOOP;

  RETURN jsonb_build_object(
    'capturedAt', workhorse.dashboard_iso_v1(clock_timestamp()), 'queues', v_queues,
    'concurrencyPoliciesCapped', EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_health->'concurrency_policies') policy
       WHERE (policy->>'capped')::boolean),
    'rateLimitPoliciesCapped', EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_health->'rate_limit_policies') policy
       WHERE (policy->>'policy_set_capped')::boolean OR (policy->>'sample_capped')::boolean))
    || workhorse.dashboard_budgets_v1(v_health);
END;
$$;
