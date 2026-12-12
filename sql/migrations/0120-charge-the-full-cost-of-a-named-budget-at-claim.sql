-- workhorse-migration: {"kind":"additive"}

-- ADR 0136. Earlier requests still cost one token. Each function keeps its arguments and result
-- columns. The new status columns belong to a successor. Migration 0121 validates the checks.

ALTER TABLE workhorse.task
  ADD COLUMN budget_cost integer,
  ADD CONSTRAINT task_budget_cost_check CHECK (
    budget_cost IS NULL OR (budget_name IS NOT NULL AND budget_cost BETWEEN 1 AND 1000000)
  ) NOT VALID;
ALTER TABLE workhorse.task_runtime
  ADD COLUMN budget_cost integer,
  ADD CONSTRAINT task_runtime_budget_cost_check CHECK (
    budget_cost IS NULL OR (budget_name IS NOT NULL AND budget_cost BETWEEN 1 AND 1000000)
  ) NOT VALID;

CREATE OR REPLACE FUNCTION workhorse.budget_status_v2(p_budget_names text[])
RETURNS TABLE (
  namespace text,
  budget_name text,
  max_active integer,
  rate_limit integer,
  rate_interval_ms integer,
  rate_burst integer,
  updated_at timestamptz,
  active text,
  available_tokens text,
  saturated boolean,
  blocked_ready text,
  next_eligible_at timestamptz,
  sample_capped boolean,
  budget_set_capped boolean,
  waiting_for_tokens text,
  above_burst text
)
LANGUAGE sql
STABLE
AS $$
  WITH observed AS (
    SELECT clock_timestamp() AS now
  ), budgets AS MATERIALIZED (
    SELECT budget.* FROM workhorse.budget budget
     WHERE cardinality(COALESCE(p_budget_names, '{}')) = 0
        OR budget.budget_name = ANY(p_budget_names)
     ORDER BY budget.budget_name LIMIT 101
  ), status AS (
    SELECT budget.*, observed.now,
           GREATEST(observed.now, COALESCE(bucket.refilled_at, observed.now)) AS refill_baseline,
           CASE WHEN budget.rate_limit IS NULL THEN NULL ELSE LEAST(
             budget.rate_burst::numeric,
             COALESCE(
               bucket.tokens + GREATEST(
                 0::numeric,
                 extract(epoch FROM observed.now - bucket.refilled_at) * 1000
               ) * budget.rate_limit::numeric / budget.rate_interval_ms::numeric,
               budget.rate_burst::numeric
             )
           ) END AS available_tokens,
           (SELECT count(*)::integer
              FROM workhorse.task_runtime active
             WHERE active.state = 'active'
               AND active.budget_name = budget.budget_name
               AND active.expires_at > observed.now) AS active
      FROM budgets budget CROSS JOIN observed
      LEFT JOIN workhorse.budget_bucket bucket ON bucket.budget_name = budget.budget_name
  ), evaluated AS (
    SELECT status.*,
           (status.max_active IS NOT NULL AND status.active >= status.max_active)
             OR (status.available_tokens IS NOT NULL AND status.available_tokens < 1)
             AS saturated
      FROM status
  )
  SELECT budget.namespace, budget.budget_name, budget.max_active, budget.rate_limit,
         budget.rate_interval_ms, budget.rate_burst, budget.updated_at,
         budget.active::text,
         budget.available_tokens::text,
         budget.saturated,
         CASE WHEN budget.saturated THEN waiting.sampled
              ELSE waiting.waiting_for_tokens + waiting.above_burst END::text AS blocked_ready,
         CASE WHEN budget.available_tokens < 1 THEN budget.refill_baseline + make_interval(
           secs => CEIL(
             (1 - budget.available_tokens) * budget.rate_interval_ms::numeric
             / budget.rate_limit::numeric
           )::double precision / 1000
         ) END AS next_eligible_at,
         waiting.sampled > 100 AS sample_capped,
         (SELECT count(*) FROM budgets) > 100 AS budget_set_capped,
         waiting.waiting_for_tokens::text, waiting.above_burst::text
    FROM evaluated budget
    CROSS JOIN LATERAL (
      SELECT count(*)::integer AS sampled,
             count(*) FILTER (WHERE sample.cost <= budget.rate_burst
                                AND sample.cost > budget.available_tokens) AS waiting_for_tokens,
             count(*) FILTER (WHERE sample.cost > budget.rate_burst) AS above_burst
        FROM (
          SELECT COALESCE(runtime.budget_cost, 1) AS cost
            FROM workhorse.task_runtime runtime
           WHERE runtime.state = 'ready' AND runtime.budget_name = budget.budget_name
           LIMIT 101
        ) sample
    ) waiting
   ORDER BY budget.budget_name
   LIMIT 100;
$$;

CREATE OR REPLACE FUNCTION workhorse.budget_status_v1(p_budget_names text[])
RETURNS TABLE (
  namespace text,
  budget_name text,
  max_active integer,
  rate_limit integer,
  rate_interval_ms integer,
  rate_burst integer,
  updated_at timestamptz,
  active text,
  available_tokens text,
  saturated boolean,
  blocked_ready text,
  next_eligible_at timestamptz,
  sample_capped boolean,
  budget_set_capped boolean
)
LANGUAGE sql
STABLE
AS $$
  SELECT namespace, budget_name, max_active, rate_limit, rate_interval_ms, rate_burst,
         updated_at, active, available_tokens, saturated,
         CASE WHEN saturated THEN blocked_ready ELSE '0' END,
         next_eligible_at, sample_capped, budget_set_capped
    FROM workhorse.budget_status_v2(p_budget_names)
   ORDER BY budget_name;
$$;

CREATE OR REPLACE FUNCTION workhorse.queue_health_v1(
  p_rejected_since timestamptz DEFAULT clock_timestamp() - interval '1 day'
) RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SET jit = off
AS $$
DECLARE
  v_document jsonb;
  v_observations jsonb;
  -- The retention part reads the clock one time. A cutoff from a variable is a constant for each
  -- scan, so the planner can use it as an index condition (SM-1936).
  v_now timestamptz := clock_timestamp();
  v_bounds record;
BEGIN
  -- terminal_retention_boundaries_internal_v2 applies the holds that terminal cleanup keeps on
  -- purpose, and it finds the earliest due instant of the rows it can delete. Each walk starts after
  -- the run of rows that an earlier poll stored, and it returns the run that it passed (SM-2021).
  SELECT * INTO v_bounds FROM workhorse.terminal_retention_boundaries_internal_v2(v_now);
  SELECT (to_jsonb(snapshot) - 'schedule_occurrence_pass_lag_ms'
           - 'schedule_occurrence_due_lag_ms' - 'task_identity_due_at'
           - 'terminal_outcome_due_at' - 'terminal_cleanup_owed_since'
           - 'terminal_cleanup_stalled_since' - 'terminal_cleanup_interval_ms') || jsonb_build_object(
           'status', workhorse.evaluate_queue_health_v1(to_jsonb(snapshot), to_jsonb(policy)),
           'budgets', jsonb_build_object(
             'promotionLagMs', policy.promotion_lag_ms,
             'rollupStalledLagMs', policy.rollup_stalled_lag_ms,
             'rowRetentionLagMs', policy.row_retention_lag_ms,
             'partitionRetentionLagMs', policy.partition_retention_lag_ms,
             'eligibleHistoryPartitions', policy.eligible_history_partitions,
             'terminalCleanupBacklogMs', policy.terminal_cleanup_backlog_ms
           )
         )
    INTO v_document
    FROM (
      WITH installed AS (
          SELECT CASE
                   WHEN count(*) = 1
                    AND min(version) = max(version)
                    AND NOT EXISTS (
                      SELECT 1
                        FROM unnest(ARRAY['task_current', 'ready_task', 'scheduled_task', 'lease'])
                          AS legacy(relation_name)
                       WHERE to_regclass(format('workhorse.%I', relation_name)) IS NOT NULL
                    )
                   THEN min(version)::integer
                   ELSE NULL
                 END AS schema_version
            FROM workhorse.schema_version
        ), depth AS (
          SELECT count(runtime.task_id) FILTER (WHERE runtime.state = 'blocked')::text AS blocked,
               count(runtime.task_id) FILTER (WHERE runtime.state = 'ready')::text AS ready,
               count(runtime.task_id) FILTER (WHERE runtime.state = 'scheduled')::text AS scheduled,
               count(runtime.task_id) FILTER (
             WHERE runtime.state = 'scheduled' AND runtime.wait_name IS NOT NULL
               AND EXISTS (
                 SELECT 1 FROM workhorse.task_wait timer
                  WHERE timer.task_id = runtime.task_id AND timer.wait_name = runtime.wait_name
               )
           )::text AS sleeping,
               count(runtime.task_id) FILTER (
             WHERE runtime.state = 'scheduled' AND runtime.wait_name IS NOT NULL
               AND EXISTS (
                 SELECT 1 FROM workhorse.task_wait timer
                  WHERE timer.task_id = runtime.task_id AND timer.wait_name = runtime.wait_name
               )
               AND runtime.run_at <= v_now
           )::text AS overdue_waits,
               min(runtime.run_at) FILTER (
             WHERE runtime.state = 'scheduled' AND runtime.wait_name IS NOT NULL
               AND EXISTS (
                 SELECT 1 FROM workhorse.task_wait timer
                  WHERE timer.task_id = runtime.task_id AND timer.wait_name = runtime.wait_name
               )
           ) AS next_wake_at,
               count(runtime.task_id) FILTER (WHERE runtime.state = 'active')::text AS active,
               count(runtime.task_id) FILTER (
             WHERE runtime.state = 'active' AND runtime.expires_at <= v_now
           )::text AS expired,
               extract(epoch FROM v_now - min(runtime.ready_at) FILTER (
             WHERE runtime.state = 'ready'
           )) * 1000 AS oldest_ready_age_ms,
               count(runtime.task_id) FILTER (
             WHERE runtime.state = 'scheduled' AND runtime.run_at <= v_now
           )::text AS overdue_scheduled,
               extract(epoch FROM v_now - min(runtime.run_at) FILTER (
             WHERE runtime.state = 'scheduled' AND runtime.run_at <= v_now
           )) * 1000 AS oldest_overdue_scheduled_age_ms,
               count(runtime.task_id) FILTER (WHERE runtime.deadline_at IS NOT NULL)::text AS pending_deadlines,
               count(runtime.task_id) FILTER (
             WHERE runtime.deadline_at IS NOT NULL AND runtime.deadline_at <= v_now
           )::text AS overdue_deadlines,
               count(runtime.task_id) FILTER (
             WHERE runtime.deadline_at > v_now
               AND runtime.deadline_at <= v_now + interval '1 minute'
           )::text AS deadlines_due_within_minute,
               min(runtime.deadline_at) AS earliest_deadline_at,
               count(runtime.task_id) FILTER (
             WHERE runtime.state = 'active' AND runtime.attempt_timeout_at IS NOT NULL
           )::text AS active_execution_timeouts,
               count(runtime.task_id) FILTER (
             WHERE runtime.state = 'active' AND runtime.attempt_timeout_at <= v_now
           )::text AS overdue_execution_timeouts
            FROM (
              SELECT task_id, state, run_at, ready_at, wait_name, expires_at, deadline_at,
                     attempt_timeout_at
                FROM workhorse.task_runtime
              UNION ALL
              -- A fast-tier row has no scheduled state; a ready row with a future run time is one.
              SELECT task_id,
                     CASE WHEN state = 'ready' AND run_at > v_now THEN 'scheduled'
                          ELSE state END,
                     run_at, CASE WHEN state = 'ready' THEN run_at END, NULL::text, expires_at,
                     deadline_at, attempt_timeout_at
                FROM workhorse.fast_task_runtime
            ) runtime
        ), terminal AS (
          -- Terminal history is unbounded, so its counts stop scanning at the cap. Live-state counts
          -- come from depth and stay exact; claim-shaped work never pays for lifetime history here.
          SELECT count(*) FILTER (WHERE state = 'succeeded')::text AS succeeded_count,
                 count(*) FILTER (WHERE state = 'failed')::text AS failed_count,
                 count(*) FILTER (WHERE state = 'canceled')::text AS canceled_count,
                 count(*) > 100000 AS terminal_counts_capped
            FROM (
              SELECT state FROM workhorse.task_outcome
              UNION ALL
              SELECT state FROM workhorse.fast_task_outcome
              LIMIT 100001
            ) sampled_outcomes
        ), retention AS (
          -- The LIMIT 1 clauses on the singleton CTEs here and below are planner facts, not semantics:
          -- without them each CTE gets a default multi-hundred-row estimate, the cross joins multiply
          -- into a cost that trips JIT compilation, and compiling this statement costs a full second.
          WITH policy AS (
            SELECT * FROM workhorse.retention_policy WHERE singleton LIMIT 1
          ), maintenance AS (
            -- A start at or after the local retention time counts as that day's pass, and a
            -- completed date covers its day even when a forced pass ran earlier. A routine with
            -- neither has no due time here; the due lag measures it from the oldest expired run.
            SELECT state.last_started_at, state.last_completed_local_date,
                   policy.timezone, policy.history_retention_local_time,
                   GREATEST(
                     (CASE
                        WHEN local_clock.started::time >= policy.history_retention_local_time
                          THEN local_clock.started::date + 1
                        ELSE local_clock.started::date
                      END + policy.history_retention_local_time) AT TIME ZONE policy.timezone,
                     (state.last_completed_local_date + 1 + policy.history_retention_local_time)
                       AT TIME ZONE policy.timezone
                   ) AS next_due_at
              FROM workhorse.maintenance_state state
              CROSS JOIN workhorse.maintenance_policy policy
              CROSS JOIN LATERAL (
                SELECT state.last_started_at AT TIME ZONE policy.timezone AS started
              ) local_clock
             WHERE state.routine_name = 'history_retention' AND policy.singleton
             LIMIT 1
          ), terminal_outcome AS NOT MATERIALIZED (
            -- A fast-tier outcome has no history boundary of its own. Its history rows, if the queue
            -- recorded any, end when it finished.
            SELECT task_id, finished_at, history_through_at FROM workhorse.task_outcome
            UNION ALL
            SELECT task_id, finished_at, finished_at FROM workhorse.fast_task_outcome
          ), terminal_sample AS MATERIALIZED (
            SELECT sample.created_at, sample.finished_at
              FROM workhorse.terminal_row_sample_internal_v1() sample
          ), boundaries AS (
            SELECT
              -- The oldest creation among the sampled terminal rows. It is exact when a terminal
              -- task is among the first five rows of task_created_retention_idx, or when the oldest
              -- terminal task is among the first five rows of its outcome retention index.
              -- Otherwise it is a later instant, and the read still examines a fixed number of rows
              -- (SM-2051).
              (SELECT min(sample.created_at) FROM terminal_sample sample)
                AS oldest_task_identity_at,
              (SELECT finished_at FROM terminal_outcome ORDER BY finished_at, task_id LIMIT 1)
                AS oldest_terminal_outcome_at,
              v_bounds.eligible_task_identity_at AS eligible_task_identity_at,
              v_bounds.task_identity_due_at AS task_identity_due_at,
              v_bounds.eligible_terminal_outcome_at AS eligible_terminal_outcome_at,
              v_bounds.terminal_outcome_due_at AS terminal_outcome_due_at,
              (SELECT occurred_at FROM workhorse.task_event ORDER BY occurred_at, event_id LIMIT 1)
                AS oldest_task_event_at,
              (SELECT occurred_at FROM workhorse.task_event
                WHERE tableoid <> 'workhorse.task_event_default'::regclass
                ORDER BY occurred_at, event_id LIMIT 1) AS oldest_partitioned_task_event_at,
              (SELECT occurred_at FROM workhorse.task_event_default
                ORDER BY occurred_at, event_id LIMIT 1) AS oldest_default_task_event_at,
              (SELECT occurred_at FROM workhorse.attempt_history ORDER BY occurred_at, attempt_id LIMIT 1)
                AS oldest_attempt_history_at,
              (SELECT occurred_at FROM workhorse.attempt_history
                WHERE tableoid <> 'workhorse.attempt_history_default'::regclass
                ORDER BY occurred_at, attempt_id LIMIT 1) AS oldest_partitioned_attempt_history_at,
              (SELECT occurred_at FROM workhorse.attempt_history_default
                ORDER BY occurred_at, attempt_id LIMIT 1) AS oldest_default_attempt_history_at,
              (SELECT occurrence_at FROM workhorse.schedule_occurrence ORDER BY occurrence_at LIMIT 1)
                AS oldest_schedule_occurrence_at,
              -- A row fired after the pass could not have been left behind by that pass.
              (SELECT occurrence_at FROM workhorse.schedule_occurrence
                WHERE fired_at <= (SELECT last_started_at FROM maintenance)
                ORDER BY occurrence_at LIMIT 1) AS oldest_schedule_occurrence_at_last_pass,
              (SELECT min(bucket_start) FROM (
                 SELECT bucket_start FROM workhorse.task_stat_bucket
                 UNION ALL SELECT bucket_start FROM workhorse.task_stat_bucket_hour
                 UNION ALL SELECT bucket_start FROM workhorse.task_stat_bucket_day
               ) statistic_tiers) AS oldest_statistics_at
            FROM policy
          ), partitions AS (
            SELECT parent.relname AS parent_name,
                   ((regexp_match(
                     pg_get_expr(child.relpartbound, child.oid),
                     'TO \(''([^'']+)''\)'
                   ))[1])::timestamptz AS upper_bound
              FROM pg_inherits inheritance
              JOIN pg_class parent ON parent.oid = inheritance.inhparent
              JOIN pg_namespace namespace ON namespace.oid = parent.relnamespace
              JOIN pg_class child ON child.oid = inheritance.inhrelid
             WHERE namespace.nspname = 'workhorse'
               AND parent.relname IN ('task_event', 'attempt_history')
               AND child.relname <> parent.relname || '_default'
          ), eligible AS (
            SELECT
              count(*) FILTER (
                WHERE parent_name = 'task_event'
                  AND policy.task_event_retention_days IS NOT NULL
                  AND upper_bound <= v_now
                    - make_interval(hours => 24 * policy.task_event_retention_days)
                  AND upper_bound <= (
                    date_trunc('day', v_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
                  )
              )::text AS eligible_event_partitions,
              count(*) FILTER (
                WHERE parent_name = 'attempt_history'
                  AND policy.attempt_history_retention_days IS NOT NULL
                  AND upper_bound <= v_now
                    - make_interval(hours => 24 * policy.attempt_history_retention_days)
                  AND upper_bound <= (
                    date_trunc('day', v_now AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
                  )
              )::text AS eligible_attempt_partitions
            FROM partitions CROSS JOIN policy
          ), default_rows AS (
            SELECT event_rows::text AS default_event_rows,
                   attempt_rows::text AS default_attempt_rows,
                   event_rows > 10000 AS default_event_rows_capped,
                   attempt_rows > 10000 AS default_attempt_rows_capped
              FROM (
                SELECT
                  (SELECT count(*) FROM (
                    SELECT 1 FROM workhorse.task_event_default LIMIT 10001
                  ) sampled_events) AS event_rows,
                  (SELECT count(*) FROM (
                    SELECT 1 FROM workhorse.attempt_history_default LIMIT 10001
                  ) sampled_attempts) AS attempt_rows
              ) sampled
          )
          SELECT policy.*, boundaries.*,
                 -- Row lag counts from the earliest due instant of a row that cleanup can delete: the
                 -- latest of its row window, the scheduled history pass that released it, and the
                 -- end of each hold that ended. One pass releases a whole day of rows at once, and
                 -- the bounded prune needs time to delete them.
                 CASE WHEN policy.task_identity_retention_days IS NULL
                             OR boundaries.eligible_task_identity_at IS NULL THEN NULL
                      ELSE GREATEST(0, extract(epoch FROM
                        v_now - boundaries.task_identity_due_at) * 1000) END AS task_identity_lag_ms,
                 CASE WHEN policy.terminal_outcome_retention_days IS NULL
                             OR boundaries.eligible_terminal_outcome_at IS NULL THEN NULL
                      ELSE GREATEST(0, extract(epoch FROM
                        v_now - boundaries.terminal_outcome_due_at) * 1000) END
                   AS terminal_outcome_lag_ms,
                 CASE WHEN policy.task_event_retention_days IS NULL
                             OR boundaries.oldest_task_event_at IS NULL THEN NULL
                      ELSE GREATEST(
                        0,
                        COALESCE(extract(epoch FROM
                          date_trunc(
                            'day',
                            (v_now - make_interval(
                              hours => 24 * policy.task_event_retention_days
                            )) AT TIME ZONE 'UTC'
                          ) AT TIME ZONE 'UTC'
                          - boundaries.oldest_partitioned_task_event_at) * 1000, 0),
                        COALESCE(extract(epoch FROM
                          v_now
                          - make_interval(hours => 24 * policy.task_event_retention_days)
                          - boundaries.oldest_default_task_event_at) * 1000, 0)
                      ) END AS task_event_lag_ms,
                 CASE WHEN policy.attempt_history_retention_days IS NULL
                             OR boundaries.oldest_attempt_history_at IS NULL THEN NULL
                      ELSE GREATEST(
                        0,
                        COALESCE(extract(epoch FROM
                          date_trunc(
                            'day',
                            (v_now - make_interval(
                              hours => 24 * policy.attempt_history_retention_days
                            )) AT TIME ZONE 'UTC'
                          ) AT TIME ZONE 'UTC'
                          - boundaries.oldest_partitioned_attempt_history_at) * 1000, 0),
                        COALESCE(extract(epoch FROM
                          v_now
                          - make_interval(hours => 24 * policy.attempt_history_retention_days)
                          - boundaries.oldest_default_attempt_history_at) * 1000, 0)
                      ) END AS attempt_history_lag_ms,
                 CASE WHEN policy.schedule_occurrence_retention_days IS NULL
                             OR boundaries.oldest_schedule_occurrence_at IS NULL THEN NULL
                      ELSE GREATEST(0, extract(epoch FROM
                        v_now
                        - make_interval(hours => 24 * policy.schedule_occurrence_retention_days)
                        - boundaries.oldest_schedule_occurrence_at) * 1000) END
                   AS schedule_occurrence_lag_ms,
                 CASE WHEN policy.schedule_occurrence_retention_days IS NULL
                             OR boundaries.oldest_schedule_occurrence_at_last_pass IS NULL THEN NULL
                      -- A retention change resets completion; earlier passes used another window.
                      WHEN maintenance.last_completed_local_date IS NULL
                           AND maintenance.last_started_at < policy.updated_at THEN 0
                      ELSE GREATEST(0, COALESCE(extract(epoch FROM
                        maintenance.last_started_at
                        - make_interval(hours => 24 * policy.schedule_occurrence_retention_days)
                        - boundaries.oldest_schedule_occurrence_at_last_pass) * 1000, 0)) END
                   AS schedule_occurrence_pass_lag_ms,
                 -- A routine that never ran owes the first scheduled pass after the oldest run
                 -- expired, so its lag keeps growing instead of restarting every day. The
                 -- comparison uses instants because a daylight-saving change can put a scheduled
                 -- time later than an expiry whose local time-of-day is later.
                 CASE WHEN policy.schedule_occurrence_retention_days IS NULL
                             OR boundaries.oldest_schedule_occurrence_at IS NULL THEN NULL
                      ELSE GREATEST(0, extract(epoch FROM
                        v_now - COALESCE(
                          maintenance.next_due_at,
                          workhorse.history_pass_due_at_internal_v1(
                            boundaries.oldest_schedule_occurrence_at + make_interval(
                              hours => 24 * policy.schedule_occurrence_retention_days
                            ),
                            maintenance.timezone, maintenance.history_retention_local_time
                          )
                        )) * 1000) END
                   AS schedule_occurrence_due_lag_ms,
                 CASE WHEN policy.statistics_retention_days IS NULL
                        OR boundaries.oldest_statistics_at IS NULL THEN NULL
                      ELSE GREATEST(0, extract(epoch FROM
                        v_now
                        - make_interval(hours => 24 * policy.statistics_retention_days)
                        - boundaries.oldest_statistics_at) * 1000) END
                   AS statistics_lag_ms,
                 -- The earliest instant when one terminal row passed both of its row windows, among
                 -- the first five rows of task_created_retention_idx and of each outcome retention
                 -- index. From then on, terminal cleanup has rows to examine (SM-2019). Each value
                 -- comes from one row, so two rows that each pass one window do not count. When the
                 -- outcome window is not shorter than the identity window, the first outcome row
                 -- gives the exact instant, because a task finishes after it is created.
                 CASE WHEN policy.task_identity_retention_days IS NOT NULL
                       AND policy.terminal_outcome_retention_days IS NOT NULL
                      THEN (
                        SELECT min(GREATEST(
                                 owed.created_at
                                   + make_interval(hours => 24 * policy.task_identity_retention_days),
                                 owed.finished_at
                                   + make_interval(hours => 24 * policy.terminal_outcome_retention_days)
                               ))
                          FROM terminal_sample owed
                      ) END AS terminal_cleanup_owed_since,
                 eligible.*, default_rows.*
            FROM policy CROSS JOIN maintenance CROSS JOIN boundaries CROSS JOIN eligible
              CROSS JOIN default_rows
        ), dependencies AS (
          SELECT LEAST(blocked_tasks, 10000)::text
                   AS dependency_blocked_tasks,
                 LEAST(pending_edges, 10000)::text
                   AS dependency_pending_edges,
                 LEAST(failed_resolutions, 10000)::text
                   AS dependency_failed_resolutions,
                 (SELECT terminal_prune_dependency_starved
                    FROM workhorse.maintenance_state
                   WHERE routine_name = 'terminal_storage') AS dependency_retention_prune_starved,
                 blocked_tasks > 10000
                   OR pending_edges > 10000
                   OR failed_resolutions > 10000
                   AS dependency_counts_capped
            FROM (
              SELECT
                (SELECT count(*) FROM (
                  SELECT 1 FROM workhorse.task_runtime WHERE state = 'blocked'
                   LIMIT 10001
                ) sampled_blocked) AS blocked_tasks,
                (SELECT count(*) FROM (
                  SELECT 1 FROM workhorse.task_dependency WHERE released_at IS NULL
                   LIMIT 10001
                ) sampled_pending) AS pending_edges,
                (SELECT count(*) FROM (
                  SELECT 1 FROM workhorse.task_outcome
                   WHERE state = 'failed' AND error->>'name' = 'DependencyFailed'
                   LIMIT 10001
                ) sampled_failed) AS failed_resolutions
            ) samples
        ), children AS (
          SELECT LEAST(samples.waiting_parents, 10000)::text
                   AS child_waiting_parents,
                 LEAST(samples.pending_children, 10000)::text
                   AS child_pending_children,
                 LEAST(samples.unjoined_results, 10000)::text
                   AS child_unjoined_results,
                 LEAST(samples.failed_parents, 10000)::text
                   AS child_failed_parents,
                 LEAST(samples.canceled_parents, 10000)::text
                   AS child_canceled_parents,
                 samples.waiting_parents > 10000
                   OR samples.pending_children > 10000
                   OR samples.unjoined_results > 10000
                   OR samples.failed_parents > 10000
                   OR samples.canceled_parents > 10000
                   AS child_counts_capped
            FROM (
          SELECT
            (SELECT count(*) FROM (
              SELECT 1 FROM workhorse.task_runtime runtime
               WHERE runtime.state = 'blocked'
                 AND EXISTS (
                   SELECT 1 FROM workhorse.task_child edge WHERE edge.parent_task_id = runtime.task_id
                 )
               LIMIT 10001
            ) sampled_waiting) AS waiting_parents,
            (SELECT count(*) FROM (
              SELECT 1 FROM workhorse.task_child edge

               WHERE edge.joined_at IS NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM workhorse.task_outcome outcome WHERE outcome.task_id = edge.child_task_id
                 )
               LIMIT 10001
            ) sampled_pending) AS pending_children,
            (SELECT count(*) FROM (
              SELECT 1 FROM workhorse.task_child edge

               JOIN workhorse.task_outcome outcome ON outcome.task_id = edge.child_task_id
              WHERE edge.joined_at IS NULL AND outcome.state = 'succeeded'
               LIMIT 10001
            ) sampled_unjoined) AS unjoined_results,
            (SELECT count(*) FROM (
              SELECT 1 FROM workhorse.task_outcome outcome

               WHERE outcome.state = 'failed'
                 AND outcome.error->>'name' = 'DependencyFailed'
                 AND EXISTS (
                   SELECT 1 FROM workhorse.task_child edge WHERE edge.parent_task_id = outcome.task_id
                 )
               LIMIT 10001
            ) sampled_failed) AS failed_parents,
            (SELECT count(*) FROM (
              SELECT 1 FROM workhorse.task_outcome outcome

               WHERE outcome.state = 'canceled'
                 AND outcome.error->>'name' = 'DependencyCanceled'
                 AND EXISTS (
                   SELECT 1 FROM workhorse.task_child edge WHERE edge.parent_task_id = outcome.task_id
                 )
               LIMIT 10001
            ) sampled_canceled) AS canceled_parents) samples
        ), external_waits AS (
          WITH pending AS (
            SELECT 'signal'::text AS kind, signal.created_at, runtime.deadline_at
              FROM workhorse.task_signal_wait signal
              JOIN workhorse.task_runtime runtime
                ON runtime.task_id = signal.task_id
               AND runtime.state = 'scheduled'
               AND runtime.wait_name = signal.signal_name
               AND runtime.current_attempt = signal.attempt
             WHERE signal.delivered_at IS NULL
             ORDER BY signal.created_at, signal.task_id, signal.signal_name
             LIMIT 10001
          ), pending_human AS (
            SELECT 'human'::text AS kind, human_wait.created_at, runtime.deadline_at
              FROM workhorse.task_human_wait human_wait
              JOIN workhorse.task_runtime runtime
                ON runtime.task_id = human_wait.task_id
               AND runtime.state = 'scheduled'
               AND runtime.wait_name = human_wait.token_name
               AND runtime.current_attempt = human_wait.attempt
             WHERE human_wait.completed_at IS NULL
             ORDER BY human_wait.created_at, human_wait.task_id, human_wait.token_name
             LIMIT 10001
          ), combined AS (
            SELECT * FROM pending UNION ALL SELECT * FROM pending_human
          ), overdue_signals AS (
            SELECT 1
              FROM workhorse.task_signal_wait signal
              JOIN workhorse.task_runtime runtime
                ON runtime.task_id = signal.task_id
               AND runtime.state = 'scheduled'
               AND runtime.wait_name = signal.signal_name
               AND runtime.current_attempt = signal.attempt
             WHERE signal.delivered_at IS NULL AND runtime.deadline_at <= v_now
             ORDER BY runtime.deadline_at, signal.task_id, signal.signal_name
             LIMIT 10001
          ), overdue_humans AS (
            SELECT 1
              FROM workhorse.task_human_wait human_wait
              JOIN workhorse.task_runtime runtime
                ON runtime.task_id = human_wait.task_id
               AND runtime.state = 'scheduled'
               AND runtime.wait_name = human_wait.token_name
               AND runtime.current_attempt = human_wait.attempt
             WHERE human_wait.completed_at IS NULL AND runtime.deadline_at <= v_now
             ORDER BY runtime.deadline_at, human_wait.task_id, human_wait.token_name
             LIMIT 10001
          ), rejected AS (
            SELECT 1
              FROM workhorse.task_event
             WHERE event_type IN ('signal_rejected', 'human_wait_rejected')
               AND occurred_at >= p_rejected_since
             ORDER BY occurred_at DESC, event_id DESC
             LIMIT 10001
          )
          SELECT LEAST(count(*) FILTER (WHERE kind = 'signal'), 10000)::text
                   AS pending_signal_waits,
                 LEAST(count(*) FILTER (WHERE kind = 'human'), 10000)::text
                   AS pending_human_waits,
                 LEAST(
                   (SELECT count(*) FROM overdue_signals) + (SELECT count(*) FROM overdue_humans),
                   10000
                 )::text AS overdue_external_waits,
                 extract(epoch FROM v_now - min(created_at)) * 1000
                   AS oldest_external_wait_age_ms,
                 LEAST((SELECT count(*) FROM rejected), 10000)::text
                   AS rejected_wait_deliveries,
                 count(*) FILTER (WHERE kind = 'signal') > 10000
                   OR count(*) FILTER (WHERE kind = 'human') > 10000
                   OR (SELECT count(*) FROM overdue_signals)
                        + (SELECT count(*) FROM overdue_humans) > 10000
                   OR (SELECT count(*) FROM rejected) > 10000
                   AS external_wait_counts_capped
            FROM combined
        ), rollup AS (
          SELECT state.rolled_up_through,
                 GREATEST(0, extract(epoch FROM v_now - state.rolled_up_through) * 1000)
                   AS rollup_lag_ms,
                 state.last_run_at,
                 bucket_sample.buckets::text AS buckets,
                 bucket_sample.buckets_capped,
                 (SELECT max(bucket_start) FROM (
                    SELECT bucket_start FROM workhorse.task_stat_bucket
                    UNION ALL SELECT bucket_start FROM workhorse.task_stat_bucket_hour
                    UNION ALL SELECT bucket_start FROM workhorse.task_stat_bucket_day
                  ) statistic_tiers) AS newest_bucket_at
            FROM workhorse.task_stat_state state
            CROSS JOIN LATERAL (
              SELECT count(*) AS buckets, count(*) > 100000 AS buckets_capped
                FROM (
                  SELECT 1 FROM workhorse.task_stat_bucket
                  UNION ALL SELECT 1 FROM workhorse.task_stat_bucket_hour
                  UNION ALL SELECT 1 FROM workhorse.task_stat_bucket_day
                  LIMIT 100001
                ) sampled_buckets
            ) bucket_sample
           WHERE state.singleton
           LIMIT 1
        ), concurrency AS (
          WITH policies AS MATERIALIZED (
            SELECT policy.*
              FROM workhorse.concurrency_policy policy
             ORDER BY policy.queue_name
             LIMIT 101
          )
          SELECT policy.namespace, policy.queue_name, policy.max_active,
                 policy.max_active_per_key,
                 usage.active::text,
                 blocked.blocked_ready::text,
                 usage.saturated_keys::text,
                 usage.highest_key_active::text,
                 (SELECT count(*) FROM policies) > 100 OR blocked.sample_capped AS capped
            FROM policies policy
            CROSS JOIN LATERAL (
              SELECT COALESCE(sum(keyed.key_active), 0)::integer AS active,
                     count(*) FILTER (
                       WHERE policy.max_active_per_key IS NOT NULL
                         AND keyed.concurrency_key IS NOT NULL
                         AND keyed.key_active >= policy.max_active_per_key
                     )::integer AS saturated_keys,
                     COALESCE(max(keyed.key_active) FILTER (
                       WHERE keyed.concurrency_key IS NOT NULL
                     ), 0)::integer AS highest_key_active
                FROM (
                  SELECT active.concurrency_key, count(*)::integer AS key_active
                    FROM workhorse.task_runtime active
                   WHERE active.state = 'active'
                     AND active.queue_name = policy.queue_name
                     AND active.expires_at > v_now
                   GROUP BY active.concurrency_key
                ) keyed
            ) usage
            CROSS JOIN LATERAL (
              SELECT count(*) FILTER (
                       WHERE usage.active >= policy.max_active
                          OR (
                            policy.max_active_per_key IS NOT NULL
                            AND sample.concurrency_key IS NOT NULL
                            AND COALESCE(sample.key_active, 0) >= policy.max_active_per_key
                          )
                     )::integer AS blocked_ready,
                     count(*) > 100 AS sample_capped
                FROM (
                  SELECT ready.concurrency_key,
                         (SELECT count(*)::integer
                            FROM workhorse.task_runtime active
                           WHERE active.state = 'active'
                             AND active.queue_name = policy.queue_name
                             AND active.concurrency_key = ready.concurrency_key
                             AND active.expires_at > v_now) AS key_active
                    FROM workhorse.task_runtime ready
                   WHERE ready.state = 'ready' AND ready.queue_name = policy.queue_name
                   ORDER BY ready.sequence, ready.task_id
                   LIMIT 101
                ) sample
            ) blocked
           ORDER BY policy.queue_name
           LIMIT 100
        ), rate_limits AS (
        WITH observed AS (
          SELECT v_now AS now
        ), policies AS MATERIALIZED (
          SELECT policy.* FROM workhorse.rate_limit_policy policy
           WHERE cardinality(ARRAY[]::text[]) = 0 OR policy.queue_name = ANY(ARRAY[]::text[])
           ORDER BY policy.queue_name LIMIT 101
        ), queue_status AS (
          SELECT policy.*, observed.now,
                 GREATEST(observed.now, COALESCE(bucket.refilled_at, observed.now))
                   AS refill_baseline,
                 LEAST(policy.rate_burst::numeric, COALESCE(bucket.tokens, policy.rate_burst::numeric))
                   AS available_tokens
            FROM policies policy CROSS JOIN observed
            CROSS JOIN LATERAL (
              SELECT max(shard_row.refilled_at) AS refilled_at,
                     sum(LEAST(shard_row.share::numeric, COALESCE(
                       shard_row.tokens + GREATEST(
                         0::numeric,
                         extract(epoch FROM observed.now - shard_row.refilled_at) * 1000
                       ) * policy.rate_limit::numeric * shard_row.share
                         / (policy.rate_interval_ms::numeric * policy.rate_burst),
                       shard_row.share::numeric
                     ))) AS tokens
                FROM (
                  SELECT stored.tokens, stored.refilled_at,
                         policy.rate_burst / count(*) OVER ()
                           + ((row_number() OVER (ORDER BY stored.shard) - 1)
                              < policy.rate_burst % count(*) OVER ())::integer AS share
                    FROM workhorse.admission_shard stored
                   WHERE stored.queue_name = policy.queue_name
                ) shard_row
            ) bucket
        )
        SELECT policy.namespace, policy.queue_name, policy.rate_limit,
               policy.rate_interval_ms, policy.rate_burst, policy.per_key_limit,
               policy.per_key_interval_ms, policy.per_key_burst, policy.updated_at,
               policy.available_tokens::text,
               pressure.throttled_ready::text, pressure.throttled_keys::text,
               pressure.next_eligible_at, pressure.sample_capped
               , (SELECT count(*) FROM policies) > 100 AS policy_set_capped
          FROM queue_status policy
          CROSS JOIN LATERAL (
            SELECT count(*) FILTER (WHERE sample.throttled)::integer AS throttled_ready,
                   count(DISTINCT sample.concurrency_key) FILTER (
                     WHERE sample.key_throttled
                   )::integer AS throttled_keys,
                   min(sample.eligible_at) FILTER (WHERE sample.throttled) AS next_eligible_at,
                   count(*) > 100 AS sample_capped
              FROM (
                SELECT ready.concurrency_key,
                       policy.available_tokens < 1 OR keyed.available_tokens < 1 AS throttled,
                       keyed.available_tokens < 1 AS key_throttled,
                       CASE WHEN policy.available_tokens < 1 OR keyed.available_tokens < 1 THEN
                         GREATEST(
                           CASE WHEN policy.available_tokens < 1 THEN
                             policy.refill_baseline + make_interval(
                             secs => CEIL(
                               (1 - policy.available_tokens) * policy.rate_interval_ms::numeric
                               / policy.rate_limit::numeric
                             )::double precision / 1000
                           ) END,
                           CASE WHEN keyed.available_tokens < 1 THEN
                             keyed.refill_baseline + make_interval(
                             secs => CEIL(
                               (1 - keyed.available_tokens) * policy.per_key_interval_ms::numeric
                               / policy.per_key_limit::numeric
                             )::double precision / 1000
                           ) END
                         )
                       END AS eligible_at
                  FROM (
                    SELECT runtime.concurrency_key
                      FROM workhorse.task_runtime runtime
                     WHERE runtime.state = 'ready' AND runtime.queue_name = policy.queue_name
                     ORDER BY runtime.sequence, runtime.task_id LIMIT 101
                  ) ready
                  CROSS JOIN LATERAL (
                    SELECT CASE
                      WHEN policy.per_key_limit IS NULL OR ready.concurrency_key IS NULL THEN 1
                      ELSE LEAST(policy.per_key_burst::numeric, COALESCE(
                        bucket.tokens + GREATEST(
                          0::numeric,
                          extract(epoch FROM policy.now - bucket.refilled_at) * 1000
                        ) * policy.per_key_limit::numeric / policy.per_key_interval_ms::numeric,
                        policy.per_key_burst::numeric
                      ))
                    END AS available_tokens,
                    CASE
                      WHEN policy.per_key_limit IS NULL OR ready.concurrency_key IS NULL
                        THEN policy.now
                      ELSE GREATEST(policy.now, COALESCE(bucket.refilled_at, policy.now))
                    END AS refill_baseline
                    FROM (SELECT true) present
                    LEFT JOIN workhorse.rate_limit_bucket bucket
                      ON bucket.queue_name = policy.queue_name
                     AND bucket.bucket_scope = 'key'
                     AND bucket.bucket_key = ready.concurrency_key
                  ) keyed
              ) sample
          ) pressure
         ORDER BY policy.queue_name LIMIT 100
        ), budget_policies AS (
          SELECT * FROM workhorse.budget_status_v2(ARRAY[]::text[])
        ), partition_days AS (
          -- Workhorse demands prepared storage for today and the three days after it. Preparation
          -- covers a longer horizon so this window can never outrun it; see
          -- history_partition_horizon_days_v1 before changing the three days here.
          SELECT to_char(day_start, 'YYYYMMDD') AS day, day_start AS starts_at,
                 to_regclass(format('workhorse.%I', 'task_event_' || to_char(day_start, 'YYYYMMDD')))
                   IS NOT NULL AS has_task_events,
                 to_regclass(format('workhorse.%I', 'attempt_history_' || to_char(day_start, 'YYYYMMDD')))
                   IS NOT NULL AS has_attempt_history
            FROM generate_series(
              date_trunc('day', v_now AT TIME ZONE 'UTC'),
              date_trunc('day', v_now AT TIME ZONE 'UTC') + interval '3 days',
              interval '1 day'
            ) day_start
        )
        SELECT v_now AS captured_at,
               installed.schema_version,
               depth.*, terminal.*, dependencies.*, children.*, external_waits.*, retention.*, rollup.*,
               (SELECT COALESCE(jsonb_agg(to_jsonb(c.*) ORDER BY c.queue_name), '[]'::jsonb)
                  FROM concurrency c) AS concurrency_policies,
               (SELECT COALESCE(jsonb_agg(to_jsonb(r.*) ORDER BY r.queue_name), '[]'::jsonb)
                  FROM rate_limits r) AS rate_limit_policies,
               (SELECT COALESCE(jsonb_agg(to_jsonb(b.*) ORDER BY b.budget_name), '[]'::jsonb)
                  FROM budget_policies b) AS budget_policies,
               (SELECT jsonb_agg(to_jsonb(p.*) ORDER BY p.starts_at)
                  FROM partition_days p) AS history_partition_days,
               -- Set while terminal cleanup ends its passes with a full batch, so it is behind.
               (SELECT terminal_cleanup_backlog_since FROM workhorse.maintenance_state
                 WHERE routine_name = 'terminal_storage') AS terminal_cleanup_backlog_since,
               -- Since when terminal cleanup has not completed a pass while it has rows (SM-2019).
               -- After a first completion, it is the last completion, while a terminal outcome
               -- exists. The snapshot reads oldest_terminal_outcome_at for its public document
               -- anyway, so this test adds no read, and the reason does not depend on the capped
               -- walks or on the sample, so rows that a read skips cannot hide it. Before a first
               -- completion, it starts when the sampled rows show a row past both of its windows,
               -- so a new database does not report it.
               CASE WHEN completed.at IS NOT NULL
                     AND retention.oldest_terminal_outcome_at IS NOT NULL
                      THEN completed.at
                    WHEN completed.at IS NULL AND retention.terminal_cleanup_owed_since <= v_now
                      THEN retention.terminal_cleanup_owed_since
               END AS terminal_cleanup_stalled_since,
               (SELECT maintenance.terminal_cleanup_interval_ms
                  FROM workhorse.maintenance_policy maintenance WHERE maintenance.singleton)
                 AS terminal_cleanup_interval_ms,
               -- Each routine whose newest recorded runs failed one after another, with the count
               -- of those failed runs. The count reads only the runs that started after the last
               -- completion of the routine. The tick records a successful run only when it changed
               -- a task, so a failure before an idle success does not count again (SM-1992).
               (SELECT COALESCE(jsonb_agg(jsonb_build_object(
                         'routine_name', failing.routine_name,
                         'failed_runs', failing.failed_runs,
                         'last_failed_at', failing.last_failed_at
                       ) ORDER BY failing.routine_name), '[]'::jsonb)
                  FROM (
                    SELECT state.routine_name, streak.failed_runs, streak.last_failed_at
                      FROM workhorse.maintenance_state state
                      CROSS JOIN LATERAL (
                        SELECT COALESCE(
                                 min(newest.position) FILTER (WHERE newest.outcome <> 'failed') - 1,
                                 count(*)
                               )::integer AS failed_runs,
                               max(newest.started_at) FILTER (WHERE newest.position = 1)
                                 AS last_failed_at
                          FROM (
                            SELECT run.outcome, run.started_at,
                                   row_number() OVER (
                                     ORDER BY run.started_at DESC, run.run_id DESC
                                   ) AS position
                              FROM (
                                SELECT run.outcome, run.started_at, run.run_id
                                  FROM workhorse.maintenance_run run
                                 WHERE run.routine_name = state.routine_name
                                   AND (state.last_completed_at IS NULL
                                        OR run.started_at > state.last_completed_at)
                                 ORDER BY run.started_at DESC, run.run_id DESC
                                 LIMIT 50
                              ) run
                          ) newest
                      ) streak
                     WHERE streak.failed_runs > 0
                       AND (state.last_completed_at IS NULL
                            OR state.last_completed_at < streak.last_failed_at)
                  ) failing) AS failing_maintenance_routines,
               -- Enabled schedules whose last schedule pass stored an error. The next pass that
               -- fires the definition clears the error (migration 0095).
               LEAST(failing_schedules.definitions, 10000)::text AS failing_schedule_definitions,
               failing_schedules.definitions > 10000 AS failing_schedule_definitions_capped
          FROM installed
          CROSS JOIN depth
          CROSS JOIN terminal
          CROSS JOIN dependencies
          CROSS JOIN children
          CROSS JOIN external_waits
          CROSS JOIN retention
          CROSS JOIN rollup
          LEFT JOIN LATERAL (
            SELECT state.last_completed_at AS at FROM workhorse.maintenance_state state
             WHERE state.routine_name = 'terminal_storage'
          ) completed ON true
          -- One capped read gives both schedule fields.
          CROSS JOIN LATERAL (
            SELECT count(*) AS definitions FROM (
              SELECT 1 FROM workhorse.schedule_definition definition
               WHERE definition.last_error_at IS NOT NULL
                 AND definition.configured_enabled AND NOT definition.paused
               LIMIT 10001
            ) failing
          ) failing_schedules
    ) snapshot
    CROSS JOIN workhorse.queue_health_policy policy
   WHERE policy.singleton;

  SELECT jsonb_build_object(
           'relations', COALESCE((
             SELECT jsonb_agg(to_jsonb(relation_row) ORDER BY relation_row.relation)
               FROM (
                 SELECT parent.relname AS relation,
                        sum(pg_total_relation_size(COALESCE(tree.relid, parent.oid)))::text
                          AS total_bytes,
                        sum(pg_relation_size(COALESCE(tree.relid, parent.oid)))::text AS table_bytes,
                        sum(pg_indexes_size(COALESCE(tree.relid, parent.oid)))::text AS index_bytes,
                        sum(COALESCE(statistics.n_live_tup, 0))::text AS live_tuples,
                        sum(COALESCE(statistics.n_dead_tup, 0))::text AS dead_tuples,
                        sum(COALESCE(statistics.n_mod_since_analyze, 0))::text
                          AS modifications_since_analyze,
                        CASE WHEN sum(COALESCE(statistics.n_tup_upd, 0)) = 0 THEN NULL
                             ELSE sum(statistics.n_tup_hot_upd)::double precision
                               / sum(statistics.n_tup_upd) END AS hot_update_ratio,
                        max(statistics.last_vacuum) AS last_vacuum,
                        max(statistics.last_autovacuum) AS last_autovacuum,
                        count(*) FILTER (
                          WHERE tree.relid IS NOT NULL AND tree.relid <> parent.oid
                        )::text AS partitions
                   FROM pg_class parent
                   JOIN pg_namespace namespace ON namespace.oid = parent.relnamespace
                   LEFT JOIN LATERAL pg_partition_tree(parent.oid) tree ON true
                   LEFT JOIN pg_stat_user_tables statistics
                     ON statistics.relid = COALESCE(tree.relid, parent.oid)
                  WHERE namespace.nspname = 'workhorse'
                    AND parent.relkind IN ('r', 'p')
                    AND parent.relispartition = false
                  GROUP BY parent.relname, parent.oid
               ) relation_row
           ), '[]'::jsonb),
           'oldest_transaction_age_ms', activity.age_ms,
           'lock_wait_count', activity.lock_wait_count,
           'notification_queue_usage', pg_notification_queue_usage()
         )
    INTO v_observations
    FROM (
      SELECT extract(epoch FROM v_now - min(xact_start)) * 1000 AS age_ms,
             count(*) FILTER (WHERE wait_event_type = 'Lock')::text AS lock_wait_count
        FROM pg_stat_activity
       WHERE pid <> pg_backend_pid()
    ) activity;

  -- Store where each walk can start on the next poll. A read-only transaction, a standby, and a
  -- transaction at repeatable read or serializable skip this: at those levels a row that another
  -- poll changed after the snapshot fails the write with SQLSTATE 40001. A role that can only read
  -- the table, such as the read-only dashboard role, skips it too. Every writer takes the advisory
  -- lock first and keeps it until it commits, so a poll that gets the lock waits for no row lock,
  -- and a poll that does not get it skips the write.
  IF current_setting('transaction_read_only') = 'off'
     AND current_setting('transaction_isolation') = 'read committed'
     AND has_table_privilege('workhorse.terminal_retention_walk_start', 'INSERT')
     AND has_table_privilege('workhorse.terminal_retention_walk_start', 'UPDATE')
     AND pg_try_advisory_xact_lock(hashtextextended('workhorse:terminal-retention-walk-start', 0)) THEN
    INSERT INTO workhorse.terminal_retention_walk_start AS stored(
      walk, anchor_at, task_id, valid_until, identity_window, outcome_window, occurrence_window,
      history_before
    ) VALUES
      ('identity', v_bounds.identity_start_at, v_bounds.identity_start_id,
       v_bounds.identity_start_until, v_bounds.identity_window, v_bounds.outcome_window,
       v_bounds.occurrence_window, v_bounds.history_before),
      ('outcome', v_bounds.outcome_start_at, v_bounds.outcome_start_id,
       v_bounds.outcome_start_until, v_bounds.identity_window, v_bounds.outcome_window,
       v_bounds.occurrence_window, v_bounds.history_before)
    ON CONFLICT (walk) DO UPDATE
      SET anchor_at = EXCLUDED.anchor_at, task_id = EXCLUDED.task_id,
          valid_until = EXCLUDED.valid_until, identity_window = EXCLUDED.identity_window,
          outcome_window = EXCLUDED.outcome_window,
          occurrence_window = EXCLUDED.occurrence_window,
          history_before = EXCLUDED.history_before
      WHERE (stored.anchor_at, stored.task_id, stored.valid_until, stored.identity_window,
             stored.outcome_window, stored.occurrence_window, stored.history_before)
            IS DISTINCT FROM (EXCLUDED.anchor_at, EXCLUDED.task_id, EXCLUDED.valid_until,
                              EXCLUDED.identity_window, EXCLUDED.outcome_window,
                              EXCLUDED.occurrence_window, EXCLUDED.history_before);
  END IF;

  RETURN v_document || jsonb_build_object('observations', v_observations);
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.budget_cost_internal_v1(p_request jsonb)
RETURNS integer
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
AS $$
DECLARE
  v_cost numeric;
BEGIN
  IF p_request->>'budgetCost' IS NULL THEN RETURN NULL; END IF;
  IF jsonb_typeof(p_request->'budget') IS DISTINCT FROM 'string' OR p_request->>'budget' = '' THEN
    RAISE EXCEPTION 'budgetCost requires a named budget';
  END IF;
  IF jsonb_typeof(p_request->'budgetCost') = 'number' THEN
    v_cost := (p_request->>'budgetCost')::numeric;
  END IF;
  IF v_cost IS NULL OR v_cost <> trunc(v_cost) OR v_cost NOT BETWEEN 1 AND 1000000 THEN
    RAISE EXCEPTION 'budgetCost must be an integer between 1 and 1000000';
  END IF;
  RETURN NULLIF(v_cost::integer, 1);
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.check_budget_burst_internal_v1(p_budget text, p_cost integer)
RETURNS void
LANGUAGE plpgsql STRICT
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM workhorse.budget budget
     WHERE budget.budget_name = p_budget AND budget.rate_limit IS NOT NULL
       AND budget.rate_burst < p_cost
  ) THEN
    RAISE EXCEPTION 'budgetCost exceeds the configured budget burst';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.enqueue_batch_v1(p_requests jsonb)
RETURNS TABLE (ordinal integer, task_id uuid, accepted boolean)
LANGUAGE plpgsql
AS $$
DECLARE
  v_diagnostic text;
  v_count integer;
  v_now timestamptz;
  v_request jsonb;
  v_lock record;
  v_ordinal integer;
  v_queue_name text;
  v_task_type text;
  v_concurrency_key text;
  v_budget_name text;
  v_budget_cost integer;
  v_priority numeric;
  v_payload jsonb;
  v_contract_version text;
  v_payload_max_bytes numeric;
  v_result_max_bytes numeric;
  v_payload_redact_keys text[];
  v_result_redact_keys text[];
  v_trace_context jsonb;
  v_tags text[];
  v_run_at timestamptz;
  v_max_attempts integer;
  v_retry_policy jsonb;
  v_deadline_at timestamptz;
  v_execution_timeout_ms numeric;
  v_dependencies jsonb;
  v_prerequisite_task_ids uuid[];
  v_prerequisite_task_id uuid;
  v_on_success text;
  v_on_failure text;
  v_on_cancellation text;
  v_pending_prerequisites integer;
  v_pending_edges integer;
  v_terminal_prerequisite_id uuid;
  v_terminal_prerequisite_state text;
  v_terminal_action text;
  v_state text;
  v_idempotency jsonb;
  v_key text;
  v_scope text;
  v_key_hash bytea;
  v_key_preview text;
  v_key_digest text;
  v_key_length integer;
  v_ttl_ms numeric;
  v_expires_at timestamptz;
  v_fingerprint jsonb;
  v_fingerprint_tags text[];
  v_request_digest text;
  v_conflicting_fields text[];
  v_stored_fingerprint jsonb;
  v_proposed_task_id uuid;
  v_existing workhorse.enqueue_idempotency%ROWTYPE;
  v_expired_task_id uuid;
  v_expired_at timestamptz;
  v_is_new boolean;
  v_is_keyed boolean;
  v_ready_queues text[] := '{}';
  v_notify_queue text;
  v_fast_queues text[];
  v_is_fast boolean;
  v_fast_feature text;
  v_fast_task workhorse.task;
  v_fast_tasks workhorse.task[] := '{}';
  v_fast_runtime workhorse.fast_task_runtime;
  v_fast_runtimes workhorse.fast_task_runtime[] := '{}';
  v_fast_past_deadline uuid[] := '{}';
  v_fast_task_id uuid;
  v_full_task workhorse.task;
  v_full_tasks workhorse.task[] := '{}';
  v_full_runtime workhorse.task_runtime;
  v_full_runtimes workhorse.task_runtime[] := '{}';
  v_full_enqueued_details jsonb[] := '{}';
  v_full_past_deadline uuid[] := '{}';
  v_edge workhorse.task_dependency;
  v_edges workhorse.task_dependency[] := '{}';
  v_full_task_id uuid;
  v_queue_retry_policies jsonb;
BEGIN
  IF p_requests IS NULL OR jsonb_typeof(p_requests) <> 'array' THEN
    RAISE EXCEPTION 'requests must be a JSON array';
  END IF;
  v_count := jsonb_array_length(p_requests);
  IF v_count > 1000 THEN
    RAISE EXCEPTION 'enqueue batch exceeds maximum size of 1000';
  END IF;
  -- A queue name has the limit of the policy functions. The check runs before any lock or write,
  -- so a longer name never reaches a queue_control row or a wake-up notification.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_requests) input(request)
     WHERE octet_length(input.request->>'queue') > 256
  ) THEN
    RAISE EXCEPTION 'queue name must contain at most 256 UTF-8 bytes';
  END IF;
  -- A task type has the same limit (ADR 0133), so a longer type never reaches a task row, a
  -- statistics bucket, or a dashboard read.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_requests) input(request)
     WHERE octet_length(input.request->>'type') > 256
  ) THEN
    RAISE EXCEPTION 'task type must contain at most 256 UTF-8 bytes';
  END IF;

  -- Validate key identities before locking so malformed requests fail predictably, then acquire every
  -- batch key in one deterministic order. This prevents reverse-order overlapping batches from
  -- deadlocking while still serializing new and retained keys through the transaction boundary.
  FOR v_request IN SELECT value FROM jsonb_array_elements(p_requests)
  LOOP
    v_idempotency := v_request->'idempotency';
    IF v_idempotency IS NULL OR v_idempotency = 'null'::jsonb THEN CONTINUE; END IF;
    IF jsonb_typeof(v_idempotency) <> 'object'
       OR v_idempotency - ARRAY['key', 'scope', 'ttlMs'] <> '{}'::jsonb
       OR NOT (v_idempotency ? 'key')
       OR jsonb_typeof(v_idempotency->'key') <> 'string'
       OR (v_idempotency ? 'scope' AND jsonb_typeof(v_idempotency->'scope') <> 'string')
       OR (v_idempotency ? 'ttlMs' AND jsonb_typeof(v_idempotency->'ttlMs') <> 'number') THEN
      RAISE EXCEPTION 'idempotency requires a string key and only optional string scope and numeric ttlMs';
    END IF;
    v_key := v_idempotency->>'key';
    v_scope := COALESCE(v_idempotency->>'scope', 'default');
    v_ttl_ms := COALESCE((v_idempotency->>'ttlMs')::numeric, 86400000);
    IF v_key = '' OR octet_length(v_key) > 512 THEN
      RAISE EXCEPTION 'idempotency key must contain between 1 and 512 UTF-8 bytes';
    END IF;
    IF v_scope = '' OR octet_length(v_scope) > 256 THEN
      RAISE EXCEPTION 'idempotency scope must contain between 1 and 256 UTF-8 bytes';
    END IF;
    IF v_ttl_ms <> trunc(v_ttl_ms) OR v_ttl_ms NOT BETWEEN 1 AND 31536000000 THEN
      RAISE EXCEPTION 'idempotency ttlMs must be an integer between 1 and 31536000000';
    END IF;
  END LOOP;
  FOR v_lock IN
    SELECT locks.scope, locks.key
      FROM (
        SELECT DISTINCT COALESCE(idempotency->>'scope', 'default') AS scope,
               idempotency->>'key' AS key
          FROM jsonb_array_elements(p_requests) AS input(request)
          CROSS JOIN LATERAL (SELECT request->'idempotency' AS idempotency) parsed
         WHERE idempotency IS NOT NULL AND idempotency <> 'null'::jsonb
      ) locks
     ORDER BY locks.scope COLLATE "C", locks.key COLLATE "C"
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(v_lock.scope || chr(31) || v_lock.key, 0));
  END LOOP;

  -- A queue's tier can change only while it holds no live task. The shared tier lock keeps the
  -- tier read here valid until this batch commits, so set_queue_tier_v1 cannot switch a queue
  -- between that read and the insert of its first task.
  -- The same read gives the default retry policy of each queue of the batch (ADR 0130). A request
  -- without a policy takes the default of its queue below.
  SELECT COALESCE(array_agg(control.queue_name) FILTER (WHERE control.fast), '{}'),
         COALESCE(
           jsonb_object_agg(control.queue_name, control.default_retry_policy)
             FILTER (WHERE control.default_retry_policy IS NOT NULL),
           '{}'::jsonb
         )
    INTO v_fast_queues, v_queue_retry_policies
    FROM workhorse.lock_queue_controls_internal_v1(ARRAY(
      SELECT DISTINCT request->>'queue'
        FROM jsonb_array_elements(p_requests) input(request)
       WHERE COALESCE(request->>'queue', '') <> ''
    )) control;

  PERFORM workhorse.lock_enqueue_prerequisites_internal_v1(p_requests);

  -- Lock the stored key rows of the batch before the clock read. A purge deletes key rows without
  -- the key advisory lock. Without this lock, the key insert below can wait for that delete to
  -- commit after the clock read, and the new key then expires too early.
  PERFORM 1
    FROM workhorse.enqueue_idempotency identity
   WHERE (identity.idempotency_scope, identity.idempotency_key_hash) IN (
           SELECT DISTINCT COALESCE(input.request->'idempotency'->>'scope', 'default'),
                  workhorse.idempotency_key_hash_v1(
                    COALESCE(input.request->'idempotency'->>'scope', 'default'),
                    input.request->'idempotency'->>'key'
                  )
             FROM jsonb_array_elements(p_requests) input(request)
            WHERE jsonb_typeof(input.request->'idempotency') = 'object'
         )
   ORDER BY identity.idempotency_scope COLLATE "C", identity.idempotency_key_hash
   FOR UPDATE OF identity;

  -- The batch reads its one timestamp after its last lock and before it writes a row. A lock wait
  -- above then cannot move run_at, ready_at, or a key expiry into the past, and the expiry test of
  -- a stored key uses the same instant as the rows that the batch writes.
  v_now := clock_timestamp();

  FOR v_request, v_ordinal IN
    SELECT request, ordinality::integer
      FROM jsonb_array_elements(p_requests) WITH ORDINALITY input(request, ordinality)
     ORDER BY ordinality
  LOOP
    v_queue_name := v_request->>'queue';
    v_task_type := v_request->>'type';
    v_concurrency_key := v_request->>'concurrencyKey';
    v_budget_name := v_request->>'budget';
    v_budget_cost := workhorse.budget_cost_internal_v1(v_request);
    v_priority := COALESCE((v_request->>'priority')::numeric, 0);
    v_payload := COALESCE(v_request->'payload', 'null'::jsonb);
    v_contract_version := v_request->>'contractVersion';
    v_payload_max_bytes := COALESCE((v_request->>'payloadMaxBytes')::numeric, 1048576);
    v_result_max_bytes := COALESCE((v_request->>'resultMaxBytes')::numeric, 1048576);
    IF v_contract_version IS NOT NULL
       AND char_length(v_contract_version) NOT BETWEEN 1 AND 100 THEN
      RAISE EXCEPTION 'contractVersion must contain 1 to 100 characters';
    END IF;
    IF v_payload_max_bytes <> trunc(v_payload_max_bytes)
       OR v_payload_max_bytes NOT BETWEEN 1 AND 16777216
       OR v_result_max_bytes <> trunc(v_result_max_bytes)
       OR v_result_max_bytes NOT BETWEEN 1 AND 16777216 THEN
      RAISE EXCEPTION 'payloadMaxBytes and resultMaxBytes must be integers between 1 and 16777216';
    END IF;
    IF octet_length(v_payload::text) > v_payload_max_bytes THEN
      RAISE EXCEPTION 'payload exceeds its configured size limit';
    END IF;
    IF jsonb_typeof(COALESCE(v_request->'sensitivePayloadKeys', '[]'::jsonb)) <> 'array'
       OR jsonb_array_length(COALESCE(v_request->'sensitivePayloadKeys', '[]'::jsonb)) > 50
       OR jsonb_typeof(COALESCE(v_request->'sensitiveResultKeys', '[]'::jsonb)) <> 'array'
       OR jsonb_array_length(COALESCE(v_request->'sensitiveResultKeys', '[]'::jsonb)) > 50
       OR EXISTS (
         SELECT 1
           FROM jsonb_array_elements(
             COALESCE(v_request->'sensitivePayloadKeys', '[]'::jsonb) ||
             COALESCE(v_request->'sensitiveResultKeys', '[]'::jsonb)
           ) key
          WHERE jsonb_typeof(key) <> 'string'
             OR char_length(key #>> '{}') NOT BETWEEN 1 AND 200
       ) THEN
      RAISE EXCEPTION 'sensitive payload and result keys must contain at most 50 strings of 1 to 200 characters';
    END IF;
    v_payload_redact_keys := ARRAY(
      SELECT key
        FROM jsonb_array_elements_text(
          COALESCE(v_request->'sensitivePayloadKeys', '[]'::jsonb)
        ) key
       ORDER BY key COLLATE "C"
    );
    v_result_redact_keys := ARRAY(
      SELECT key
        FROM jsonb_array_elements_text(
          COALESCE(v_request->'sensitiveResultKeys', '[]'::jsonb)
        ) key
       ORDER BY key COLLATE "C"
    );
    IF cardinality(v_payload_redact_keys) <> (
         SELECT count(DISTINCT key) FROM unnest(v_payload_redact_keys) key
       ) OR cardinality(v_result_redact_keys) <> (
         SELECT count(DISTINCT key) FROM unnest(v_result_redact_keys) key
       ) THEN
      RAISE EXCEPTION 'sensitive payload and result keys must contain unique values';
    END IF;
    v_trace_context := v_request->'traceContext';
    IF v_concurrency_key IS NOT NULL AND (
      v_concurrency_key = '' OR octet_length(v_concurrency_key) > 256
    ) THEN
      RAISE EXCEPTION 'concurrencyKey must contain between 1 and 256 UTF-8 bytes';
    END IF;
    IF v_budget_name IS NOT NULL AND (
      v_budget_name = '' OR octet_length(v_budget_name) > 256
    ) THEN
      RAISE EXCEPTION 'budget must contain between 1 and 256 UTF-8 bytes';
    END IF;
    IF v_priority <> trunc(v_priority) OR v_priority NOT BETWEEN 0 AND 100 THEN
      RAISE EXCEPTION 'priority must be an integer between 0 and 100';
    END IF;
    IF COALESCE(v_queue_name, '') = '' OR COALESCE(v_task_type, '') = ''
       OR jsonb_typeof(COALESCE(v_request->'tags', '[]'::jsonb)) <> 'array'
       OR jsonb_array_length(COALESCE(v_request->'tags', '[]'::jsonb)) > 20
       OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(COALESCE(v_request->'tags', '[]'::jsonb)) tag
          WHERE jsonb_typeof(tag) <> 'string' OR tag #>> '{}' = ''
             OR char_length(tag #>> '{}') > 100
       ) THEN
      RAISE EXCEPTION 'each request requires non-empty queue/type, maxAttempts between 1 and 100, and at most 20 non-empty tags of at most 100 characters';
    END IF;
    v_tags := ARRAY(
      SELECT jsonb_array_elements_text(COALESCE(v_request->'tags', '[]'::jsonb))
    );
    IF NOT workhorse.valid_trace_context_v1(v_trace_context) THEN
      RAISE EXCEPTION 'traceContext must contain a string traceparent, optional string tracestate, and at most 1024 UTF-8 bytes';
    END IF;
    v_max_attempts := COALESCE((v_request->>'maxAttempts')::integer, 25);
    IF v_max_attempts NOT BETWEEN 1 AND 100 THEN
      RAISE EXCEPTION 'each request requires non-empty queue/type, maxAttempts between 1 and 100, and at most 20 non-empty tags of at most 100 characters';
    END IF;
    v_retry_policy := workhorse.normalize_retry_policy_v1(v_request->'retryPolicy');
    v_run_at := COALESCE((v_request->>'runAt')::timestamptz, v_now);
    IF NOT isfinite(v_run_at) THEN RAISE EXCEPTION 'runAt must be finite'; END IF;
    v_deadline_at := (v_request->>'deadline')::timestamptz;
    IF v_deadline_at IS NOT NULL AND NOT isfinite(v_deadline_at) THEN
      RAISE EXCEPTION 'deadline must be a finite absolute timestamp';
    END IF;
    v_execution_timeout_ms := (v_request->>'executionTimeoutMs')::numeric;
    IF v_execution_timeout_ms IS NOT NULL AND (
      v_execution_timeout_ms <> trunc(v_execution_timeout_ms)
      OR v_execution_timeout_ms NOT BETWEEN 1 AND 31536000000
    ) THEN
      RAISE EXCEPTION 'executionTimeoutMs must be an integer between 1 and 31536000000';
    END IF;
    IF v_request ? 'prerequisiteTaskId'
       AND v_request->'prerequisiteTaskId' <> 'null'::jsonb
       AND jsonb_typeof(v_request->'prerequisiteTaskId') <> 'string' THEN
      RAISE EXCEPTION 'prerequisiteTaskId must be a UUID string or null';
    END IF;
    v_dependencies := v_request->'dependencies';
    IF v_request->>'prerequisiteTaskId' IS NOT NULL
       AND v_dependencies IS NOT NULL AND v_dependencies <> 'null'::jsonb THEN
      RAISE EXCEPTION 'prerequisiteTaskId and dependencies cannot be combined';
    END IF;
    IF v_dependencies IS NOT NULL AND v_dependencies <> 'null'::jsonb THEN
      IF jsonb_typeof(v_dependencies) <> 'object'
         OR v_dependencies - ARRAY['prerequisiteTaskIds', 'onSuccess', 'onFailure', 'onCancellation'] <> '{}'::jsonb
         OR jsonb_typeof(v_dependencies->'prerequisiteTaskIds') <> 'array'
         OR jsonb_array_length(v_dependencies->'prerequisiteTaskIds') NOT BETWEEN 1 AND 100
         OR v_dependencies->>'onSuccess' NOT IN ('release', 'cancel', 'fail')
         OR v_dependencies->>'onFailure' NOT IN ('release', 'cancel', 'fail')
         OR v_dependencies->>'onCancellation' NOT IN ('release', 'cancel', 'fail')
         OR EXISTS (
           SELECT 1 FROM jsonb_array_elements(v_dependencies->'prerequisiteTaskIds') item
            WHERE jsonb_typeof(item) <> 'string'
         ) THEN
        RAISE EXCEPTION 'dependencies requires 1 to 100 UUID strings and release, cancel, or fail outcome policies';
      END IF;
      v_prerequisite_task_ids := ARRAY(
        SELECT value::uuid
          FROM jsonb_array_elements_text(v_dependencies->'prerequisiteTaskIds') value
         ORDER BY value::uuid
      );
      v_on_success := v_dependencies->>'onSuccess';
      v_on_failure := v_dependencies->>'onFailure';
      v_on_cancellation := v_dependencies->>'onCancellation';
    ELSIF v_request->>'prerequisiteTaskId' IS NOT NULL THEN
      v_prerequisite_task_ids := ARRAY[(v_request->>'prerequisiteTaskId')::uuid];
      v_on_success := 'release';
      v_on_failure := 'fail';
      v_on_cancellation := 'cancel';
    ELSE
      v_prerequisite_task_ids := '{}';
      v_on_success := 'release';
      v_on_failure := 'fail';
      v_on_cancellation := 'cancel';
    END IF;
    v_is_fast := v_queue_name = ANY(v_fast_queues);
    IF v_is_fast THEN
      v_fast_feature := CASE
        WHEN v_concurrency_key IS NOT NULL THEN 'concurrency keys'
        WHEN v_budget_name IS NOT NULL THEN 'budgets'
        WHEN v_dependencies IS NOT NULL AND v_dependencies <> 'null'::jsonb THEN 'dependencies'
        WHEN cardinality(v_prerequisite_task_ids) > 0 THEN 'prerequisite tasks'
      END;
      IF v_fast_feature IS NOT NULL THEN
        PERFORM workhorse.reject_fast_feature_v1(v_queue_name, v_fast_feature, v_ordinal);
      END IF;
    END IF;
    v_prerequisite_task_id := CASE
      WHEN v_dependencies IS NULL OR v_dependencies = 'null'::jsonb
        THEN NULLIF(v_request->>'prerequisiteTaskId', '')::uuid
      ELSE NULL
    END;
    -- Most requests carry no prerequisite. The prerequisite lock, the existence check and both
    -- outcome scans answer nothing for an empty set, so a request without prerequisites states
    -- their answers directly and reaches the buffer without touching dependency relations.
    IF cardinality(v_prerequisite_task_ids) > 0 THEN
      IF cardinality(v_prerequisite_task_ids) <> (
        SELECT count(DISTINCT prerequisite_id) FROM unnest(v_prerequisite_task_ids) prerequisite_id
      ) THEN
        RAISE EXCEPTION 'dependency prerequisiteTaskIds must be unique';
      END IF;
      -- The batch already holds these rows, so locking them again waits for nothing. The lock
      -- still counts the prerequisites that exist, and it covers a spelling of a UUID that the
      -- batch pattern missed.
      PERFORM 1 FROM workhorse.task_runtime runtime
       WHERE runtime.task_id = ANY(v_prerequisite_task_ids)
       ORDER BY runtime.task_id FOR KEY SHARE;
      PERFORM 1 FROM workhorse.task prerequisite
       WHERE prerequisite.id = ANY(v_prerequisite_task_ids)
       ORDER BY prerequisite.id FOR KEY SHARE;
      GET DIAGNOSTICS v_pending_prerequisites = ROW_COUNT;
      IF v_pending_prerequisites <> cardinality(v_prerequisite_task_ids) THEN
        RAISE EXCEPTION 'prerequisite task does not exist';
      END IF;
      -- A fast-tier task never resolves dependents when it finishes, so a dependent on it would
      -- stay blocked forever.
      SELECT prerequisite_id INTO v_fast_task_id
        FROM unnest(v_prerequisite_task_ids) prerequisite_id
       WHERE EXISTS (
               SELECT 1 FROM workhorse.fast_task_runtime runtime
                WHERE runtime.task_id = prerequisite_id
             ) OR EXISTS (
               SELECT 1 FROM workhorse.fast_task_outcome outcome
                WHERE outcome.task_id = prerequisite_id
             )
       LIMIT 1;
      IF FOUND THEN
        v_diagnostic := jsonb_build_object(
          'feature', 'dependencies', 'taskId', v_fast_task_id, 'ordinal', v_ordinal
        )::text;
        RAISE EXCEPTION USING
          ERRCODE = 'P1007',
          MESSAGE = format('fast-tier task %s cannot be a prerequisite', v_fast_task_id),
          DETAIL = v_diagnostic,
          HINT = v_diagnostic;
      END IF;
      -- An edge starts pending unless its prerequisite is terminal and its policy releases. The
      -- dependent's counter starts at that count and falls as the pending edges resolve.
      SELECT count(*) FILTER (WHERE outcome.task_id IS NULL)::integer,
             count(*) FILTER (
               WHERE outcome.task_id IS NULL OR CASE outcome.state
                 WHEN 'succeeded' THEN v_on_success
                 WHEN 'failed' THEN v_on_failure
                 WHEN 'canceled' THEN v_on_cancellation
               END <> 'release'
             )::integer
        INTO v_pending_prerequisites, v_pending_edges
        FROM unnest(v_prerequisite_task_ids) prerequisite_id
        LEFT JOIN workhorse.task_outcome outcome ON outcome.task_id = prerequisite_id;
      SELECT outcome.task_id, outcome.state, action.policy_action
        INTO v_terminal_prerequisite_id, v_terminal_prerequisite_state, v_terminal_action
        FROM workhorse.task_outcome outcome
        CROSS JOIN LATERAL (
          SELECT CASE outcome.state
            WHEN 'succeeded' THEN v_on_success
            WHEN 'failed' THEN v_on_failure
            WHEN 'canceled' THEN v_on_cancellation
            ELSE 'release'
          END AS policy_action
        ) action
       WHERE outcome.task_id = ANY(v_prerequisite_task_ids)
         AND action.policy_action IN ('fail', 'cancel')
       ORDER BY CASE action.policy_action WHEN 'fail' THEN 0 ELSE 1 END, outcome.task_id
       LIMIT 1;
    ELSE
      v_pending_prerequisites := 0;
      v_pending_edges := 0;
      v_terminal_prerequisite_id := NULL;
      v_terminal_prerequisite_state := NULL;
      v_terminal_action := NULL;
    END IF;
    v_state := CASE
      WHEN v_terminal_action IS NOT NULL THEN 'blocked'
      WHEN v_pending_prerequisites > 0 THEN 'blocked'
      WHEN v_run_at <= v_now THEN 'ready'
      ELSE 'scheduled'
    END;
    v_idempotency := v_request->'idempotency';
    v_is_new := true;
    v_is_keyed := false;
    v_key_hash := NULL;
    v_key_preview := NULL;
    v_key_digest := NULL;
    v_key_length := NULL;
    v_expires_at := NULL;
    v_request_digest := NULL;

    IF v_idempotency IS NOT NULL AND v_idempotency <> 'null'::jsonb THEN
      IF jsonb_typeof(v_idempotency) <> 'object'
         OR v_idempotency - ARRAY['key', 'scope', 'ttlMs'] <> '{}'::jsonb
         OR NOT (v_idempotency ? 'key')
         OR jsonb_typeof(v_idempotency->'key') <> 'string'
         OR (v_idempotency ? 'scope' AND jsonb_typeof(v_idempotency->'scope') <> 'string')
         OR (v_idempotency ? 'ttlMs' AND jsonb_typeof(v_idempotency->'ttlMs') <> 'number') THEN
        RAISE EXCEPTION 'idempotency requires a string key and only optional string scope and numeric ttlMs';
      END IF;
      v_is_keyed := true;
      v_key := v_idempotency->>'key';
      v_scope := COALESCE(v_idempotency->>'scope', 'default');
      v_ttl_ms := COALESCE((v_idempotency->>'ttlMs')::numeric, 86400000);
      IF v_key = '' OR octet_length(v_key) > 512 THEN
        RAISE EXCEPTION 'idempotency key must contain between 1 and 512 UTF-8 bytes';
      END IF;
      IF v_scope = '' OR octet_length(v_scope) > 256 THEN
        RAISE EXCEPTION 'idempotency scope must contain between 1 and 256 UTF-8 bytes';
      END IF;
      IF v_ttl_ms <> trunc(v_ttl_ms) OR v_ttl_ms NOT BETWEEN 1 AND 31536000000 THEN
        RAISE EXCEPTION 'idempotency ttlMs must be an integer between 1 and 31536000000';
      END IF;
      v_key_hash := workhorse.idempotency_key_hash_v1(v_scope, v_key);
      v_key_digest := left(encode(v_key_hash, 'hex'), 12);
      v_key_length := char_length(v_key);
      v_key_preview := CASE
        WHEN v_key_length <= 4 THEN repeat('•', v_key_length)
        WHEN v_key_length <= 8 THEN left(v_key, 2) || '…' || right(v_key, 2)
        ELSE left(v_key, 8) || '…' || right(v_key, 4)
      END;
      v_expires_at := v_now + v_ttl_ms * interval '1 millisecond';
      v_fingerprint_tags := ARRAY(
        SELECT unique_tags.tag
          FROM (SELECT DISTINCT tag FROM unnest(v_tags) tag) unique_tags
         ORDER BY unique_tags.tag COLLATE "C"
      );
      v_fingerprint := jsonb_build_object(
        'queue', v_queue_name,
        'type', v_task_type,
        'payload', v_payload,
        'priority', v_priority,
        'concurrencyKey', to_jsonb(v_concurrency_key),
        'contractVersion', to_jsonb(v_contract_version),
        'payloadMaxBytes', v_payload_max_bytes,
        'resultMaxBytes', v_result_max_bytes,
        'sensitivePayloadKeys', to_jsonb(v_payload_redact_keys),
        'sensitiveResultKeys', to_jsonb(v_result_redact_keys),
        'tags', to_jsonb(v_fingerprint_tags),
        'runAt', CASE
          WHEN v_request->>'runAt' IS NULL THEN 'null'::jsonb
          ELSE workhorse.idempotency_instant_v1(v_run_at)
        END,
        'deadline', workhorse.idempotency_instant_v1(v_deadline_at),
        'executionTimeoutMs', to_jsonb(v_execution_timeout_ms),
        'maxAttempts', v_max_attempts,
        'retryPolicy', v_retry_policy,
        'prerequisiteTaskId', to_jsonb(v_prerequisite_task_id),
        'dependencies', CASE WHEN v_dependencies IS NULL OR v_dependencies = 'null'::jsonb
          THEN 'null'::jsonb ELSE
          jsonb_build_object(
            'prerequisiteTaskIds', to_jsonb(v_prerequisite_task_ids),
            'onSuccess', v_on_success,
            'onFailure', v_on_failure,
            'onCancellation', v_on_cancellation
          ) END,
        'ttlMs', v_ttl_ms
      ) || CASE WHEN v_budget_name IS NULL THEN '{}'::jsonb
           ELSE jsonb_strip_nulls(jsonb_build_object('budget', v_budget_name, 'budgetCost', v_budget_cost)) END;
      v_request_digest := workhorse.sha256_hex_v1(v_fingerprint::text);

      LOOP
        v_proposed_task_id := gen_random_uuid();
        INSERT INTO workhorse.enqueue_idempotency AS existing(
          idempotency_scope, idempotency_key_hash, request_fingerprint, task_id, expires_at
        ) VALUES (
          v_scope, v_key_hash, v_fingerprint, v_proposed_task_id, v_expires_at
        )
        ON CONFLICT (idempotency_scope, idempotency_key_hash) DO UPDATE
          SET idempotency_key_hash = existing.idempotency_key_hash
        RETURNING existing.* INTO v_existing;

        IF v_existing.task_id = v_proposed_task_id THEN
          task_id := v_proposed_task_id;
          EXIT;
        END IF;
        IF v_existing.expires_at <= v_now THEN
          DELETE FROM workhorse.enqueue_idempotency AS expired
           WHERE expired.idempotency_scope = v_scope
             AND expired.idempotency_key_hash = v_key_hash
             AND expired.task_id = v_existing.task_id AND expired.expires_at <= v_now
          RETURNING expired.task_id, expired.expires_at INTO v_expired_task_id, v_expired_at;
          -- The expired key held its task, so the enqueue saves the end of that hold (ADR 0122).
          -- The write takes the outcome with SKIP LOCKED and never waits. If another transaction
          -- holds the outcome, the enqueue continues without the write. A task with no outcome row
          -- needs no write. Only this branch reads the old task.
          IF FOUND THEN
            PERFORM workhorse.save_terminal_hold_ends_internal_v1(
              ARRAY[v_expired_task_id], ARRAY[v_expired_at]
            );
          END IF;
          CONTINUE;
        END IF;
        IF v_existing.request_fingerprint <> v_fingerprint THEN
          -- The timestamp members compare as instants, so the session TimeZone of either request
          -- does not matter.
          v_stored_fingerprint :=
            workhorse.canonical_enqueue_fingerprint_v1(v_existing.request_fingerprint);
          IF v_stored_fingerprint <> v_fingerprint THEN
            SELECT COALESCE(array_agg(field ORDER BY field COLLATE "C"), '{}')
              INTO v_conflicting_fields
              FROM (
                SELECT DISTINCT CASE WHEN key = 'budgetCost' THEN 'budget' ELSE key END AS field
                  FROM jsonb_object_keys(v_stored_fingerprint || v_fingerprint) key
                 WHERE v_stored_fingerprint->key IS DISTINCT FROM v_fingerprint->key
              ) differences;
            v_diagnostic := jsonb_build_object(
              'scope', v_scope,
              'keyPreview', v_key_preview,
              'keyDigest', v_key_digest,
              'keyLength', v_key_length,
              'existingTaskId', v_existing.task_id,
              'ordinal', v_ordinal,
              'conflictingFields', to_jsonb(v_conflicting_fields),
              'storedRequestDigest', workhorse.sha256_hex_v1(v_existing.request_fingerprint::text),
              'rejectedRequestDigest', v_request_digest
            )::text;
            RAISE EXCEPTION USING
              ERRCODE = 'P1001',
              MESSAGE = 'enqueue idempotency conflict with a retained request',
              DETAIL = v_diagnostic,
              HINT = v_diagnostic;
          END IF;
        END IF;
        task_id := v_existing.task_id;
        v_is_new := false;
        EXIT;
      END LOOP;
    ELSE
      task_id := gen_random_uuid();
    END IF;

    -- A request without a retry policy gets the default of its queue. The idempotency fingerprint
    -- above holds the policy of the request, so a later change of the default does not make a
    -- replay of the same request conflict (ADR 0130).
    IF v_retry_policy IS NULL THEN
      v_retry_policy := v_queue_retry_policies->v_queue_name;
    END IF;

    IF v_is_new AND v_budget_cost IS NOT NULL THEN
      PERFORM workhorse.check_budget_burst_internal_v1(v_budget_name, v_budget_cost);
    END IF;
    IF v_is_new AND v_is_fast THEN
      -- Fast-tier rows are collected here and written after the loop, one statement per table.
      v_fast_task.id := task_id;
      v_fast_task.queue_name := v_queue_name;
      v_fast_task.task_type := v_task_type;
      v_fast_task.concurrency_key := NULL;
      v_fast_task.payload := v_payload;
      v_fast_task.contract_version := v_contract_version;
      v_fast_task.payload_max_bytes := v_payload_max_bytes::integer;
      v_fast_task.result_max_bytes := v_result_max_bytes::integer;
      v_fast_task.payload_redact_keys := v_payload_redact_keys;
      v_fast_task.result_redact_keys := v_result_redact_keys;
      v_fast_task.trace_context := v_trace_context;
      v_fast_task.tags := v_tags;
      v_fast_task.max_attempts := v_max_attempts;
      v_fast_task.retry_policy := v_retry_policy;
      v_fast_task.deadline_at := v_deadline_at;
      v_fast_task.execution_timeout_ms := v_execution_timeout_ms::bigint;
      v_fast_task.created_at := v_now;
      v_fast_task.priority := v_priority::integer;
      v_fast_task.budget_name := NULL;
      v_fast_tasks := array_append(v_fast_tasks, v_fast_task);

      v_fast_runtime := NULL;
      v_fast_runtime.task_id := task_id;
      v_fast_runtime.queue_name := v_queue_name;
      v_fast_runtime.task_type := v_task_type;
      v_fast_runtime.state := 'ready';
      v_fast_runtime.priority := v_priority::integer;
      v_fast_runtime.run_at := v_run_at;
      v_fast_runtime.sequence := nextval('workhorse.ready_sequence_seq');
      v_fast_runtime.payload := v_payload;
      v_fast_runtime.contract_version := v_contract_version;
      v_fast_runtime.result_max_bytes := v_result_max_bytes::integer;
      v_fast_runtime.redact := cardinality(v_payload_redact_keys) > 0
        OR cardinality(v_result_redact_keys) > 0;
      v_fast_runtime.trace_context := v_trace_context;
      v_fast_runtime.retry_policy := v_retry_policy;
      v_fast_runtime.max_attempts := v_max_attempts;
      v_fast_runtime.attempt := 1;
      v_fast_runtime.fence_token := 0;
      v_fast_runtime.deadline_at := v_deadline_at;
      v_fast_runtime.execution_timeout_ms := v_execution_timeout_ms::bigint;
      v_fast_runtime.errors := '[]'::jsonb;
      v_fast_runtime.errors_dropped := 0;
      v_fast_runtime.enqueued_at := v_now;
      v_fast_runtimes := array_append(v_fast_runtimes, v_fast_runtime);

      IF v_deadline_at IS NOT NULL AND v_deadline_at <= v_now THEN
        v_fast_past_deadline := array_append(v_fast_past_deadline, task_id);
      ELSIF v_run_at <= v_now AND NOT v_queue_name = ANY(v_ready_queues) THEN
        v_ready_queues := array_append(v_ready_queues, v_queue_name);
      END IF;
    ELSIF v_is_new THEN
      -- Full-tier rows are collected here and written after the loop, one statement per table.
      -- A prerequisite exists before this batch starts, because the batch generates every new task
      -- identity, so no check or lock above needs a buffered row.
      v_full_task := NULL;
      v_full_task.id := task_id;
      v_full_task.queue_name := v_queue_name;
      v_full_task.task_type := v_task_type;
      v_full_task.concurrency_key := v_concurrency_key;
      v_full_task.priority := v_priority::integer;
      v_full_task.payload := v_payload;
      v_full_task.contract_version := v_contract_version;
      v_full_task.payload_max_bytes := v_payload_max_bytes::integer;
      v_full_task.result_max_bytes := v_result_max_bytes::integer;
      v_full_task.payload_redact_keys := v_payload_redact_keys;
      v_full_task.result_redact_keys := v_result_redact_keys;
      v_full_task.trace_context := v_trace_context;
      v_full_task.tags := v_tags;
      v_full_task.max_attempts := v_max_attempts;
      v_full_task.retry_policy := v_retry_policy;
      v_full_task.deadline_at := v_deadline_at;
      v_full_task.execution_timeout_ms := v_execution_timeout_ms::bigint;
      v_full_task.budget_name := v_budget_name;
      v_full_task.budget_cost := v_budget_cost;
      v_full_tasks := array_append(v_full_tasks, v_full_task);

      v_full_runtime := NULL;
      v_full_runtime.task_id := task_id;
      v_full_runtime.queue_name := v_queue_name;
      v_full_runtime.concurrency_key := v_concurrency_key;
      v_full_runtime.priority := v_priority::integer;
      v_full_runtime.state := v_state;
      v_full_runtime.current_attempt := 1;
      v_full_runtime.run_at := v_run_at;
      v_full_runtime.ready_at := CASE WHEN v_state = 'ready' THEN v_now END;
      v_full_runtime.sequence := CASE WHEN v_state = 'ready'
        THEN nextval('workhorse.ready_sequence_seq') END;
      v_full_runtime.deadline_at := v_deadline_at;
      v_full_runtime.budget_name := v_budget_name;
      v_full_runtime.budget_cost := v_budget_cost;
      v_full_runtime.pending_prerequisites := v_pending_edges;
      v_full_runtime.dependency_rejected := false;
      v_full_runtimes := array_append(v_full_runtimes, v_full_runtime);

      FOREACH v_prerequisite_task_id IN ARRAY v_prerequisite_task_ids LOOP
        v_edge := NULL;
        v_edge.dependent_task_id := task_id;
        v_edge.prerequisite_task_id := v_prerequisite_task_id;
        v_edge.on_success := v_on_success;
        v_edge.on_failure := v_on_failure;
        v_edge.on_cancellation := v_on_cancellation;
        v_edges := array_append(v_edges, v_edge);
      END LOOP;

      v_full_enqueued_details := array_append(v_full_enqueued_details,
        jsonb_build_object(
          'state', v_state,
          'priority', v_priority,
          'run_at', v_run_at,
          'deadline_at', v_deadline_at,
          'execution_timeout_ms', v_execution_timeout_ms
        ) ||
        CASE WHEN v_is_keyed THEN jsonb_build_object(
          'idempotency', jsonb_build_object(
            'scope', v_scope,
            'key_preview', v_key_preview,
            'key_digest', v_key_digest,
            'key_length', v_key_length,
            'ttl_ms', v_ttl_ms,
            'expires_at', v_expires_at,
            'request_digest', v_request_digest
          )
        ) ELSE '{}'::jsonb END
      );
      IF v_deadline_at IS NOT NULL AND v_deadline_at <= v_now THEN
        v_full_past_deadline := array_append(v_full_past_deadline, task_id);
      ELSIF v_state = 'ready' AND NOT v_queue_name = ANY(v_ready_queues) THEN
        v_ready_queues := array_append(v_ready_queues, v_queue_name);
      END IF;
    END IF;
    ordinal := v_ordinal;
    accepted := v_is_new;
    RETURN NEXT;
  END LOOP;

  -- The buffered writes keep each task's evidence in the order the one-row writes produced: its
  -- dependency events, the resolution of any terminal prerequisite, `enqueued`, then an expired
  -- deadline. Omitted columns keep their per-row defaults, so created_at, updated_at and the event
  -- identity advance with each row.
  IF cardinality(v_full_tasks) > 0 THEN
    INSERT INTO workhorse.task(
      id, queue_name, task_type, concurrency_key, priority, payload, contract_version,
      payload_max_bytes, result_max_bytes,
      payload_redact_keys, result_redact_keys, trace_context, tags, max_attempts, retry_policy,
      deadline_at, execution_timeout_ms, budget_name, budget_cost
    )
    SELECT buffered.id, buffered.queue_name, buffered.task_type, buffered.concurrency_key,
           buffered.priority, buffered.payload, buffered.contract_version,
           buffered.payload_max_bytes, buffered.result_max_bytes,
           buffered.payload_redact_keys, buffered.result_redact_keys, buffered.trace_context,
           buffered.tags, buffered.max_attempts, buffered.retry_policy,
           buffered.deadline_at, buffered.execution_timeout_ms, buffered.budget_name, buffered.budget_cost
      FROM unnest(v_full_tasks) WITH ORDINALITY buffered
     ORDER BY buffered.ordinality;
    INSERT INTO workhorse.task_runtime(
      task_id, queue_name, concurrency_key, priority, state, current_attempt, run_at, ready_at,
      sequence, deadline_at, budget_name, budget_cost, pending_prerequisites, dependency_rejected
    )
    SELECT buffered.task_id, buffered.queue_name, buffered.concurrency_key, buffered.priority,
           buffered.state, buffered.current_attempt, buffered.run_at, buffered.ready_at,
           buffered.sequence, buffered.deadline_at, buffered.budget_name, buffered.budget_cost,
           buffered.pending_prerequisites, buffered.dependency_rejected
      FROM unnest(v_full_runtimes) WITH ORDINALITY buffered
     ORDER BY buffered.ordinality;
    -- A batch without prerequisites has no edge to write and no dependent to resolve. Running the
    -- insert anyway would fire the statement trigger on `task_dependency`, and that trigger walks
    -- the dependency graph recursively for a transition that cannot have occurred.
    IF cardinality(v_edges) > 0 THEN
      WITH edges AS MATERIALIZED (
        SELECT edge.dependent_task_id, edge.prerequisite_task_id, edge.on_success,
               edge.on_failure, edge.on_cancellation, edge.ordinality, outcome.state,
               outcome.state IS NOT NULL AND (
                 (outcome.state = 'succeeded' AND edge.on_success = 'release')
                 OR (outcome.state = 'failed' AND edge.on_failure = 'release')
                 OR (outcome.state = 'canceled' AND edge.on_cancellation = 'release')
               ) AS releases_immediately
          FROM unnest(v_edges) WITH ORDINALITY edge
          LEFT JOIN workhorse.task_outcome outcome
            ON outcome.task_id = edge.prerequisite_task_id
      ), inserted_edges AS (
        INSERT INTO workhorse.task_dependency(
          dependent_task_id, prerequisite_task_id, on_success, on_failure, on_cancellation,
          created_at, released_at, resolution
        )
        SELECT edges.dependent_task_id, edges.prerequisite_task_id,
               edges.on_success, edges.on_failure, edges.on_cancellation, v_now,
               CASE WHEN edges.releases_immediately THEN v_now END,
               CASE WHEN edges.releases_immediately THEN 'release' END
          FROM edges
         ORDER BY edges.ordinality
        RETURNING dependent_task_id, prerequisite_task_id
      )
      INSERT INTO workhorse.task_event(task_id, event_type, details)
      SELECT edges.dependent_task_id,
             CASE WHEN edges.releases_immediately
               THEN 'dependency_released' ELSE 'dependency_blocked' END,
             jsonb_build_object(
               'prerequisite_task_id', edges.prerequisite_task_id,
               'state', runtime.state,
               'reason', CASE
                 WHEN NOT edges.releases_immediately THEN 'prerequisite_pending'
                 WHEN edges.state = 'succeeded' THEN 'prerequisite_already_succeeded'
                 ELSE 'prerequisite_terminal_policy'
               END
             )
        FROM edges
        JOIN inserted_edges USING (dependent_task_id, prerequisite_task_id)
        JOIN unnest(v_full_runtimes) runtime ON runtime.task_id = edges.dependent_task_id
       ORDER BY edges.ordinality;
      -- One resolver call resolves the pending edges to every terminal prerequisite in the batch. A
      -- dependent's fate depends only on the resolutions of its edges, so it matches the fate that
      -- one call per dependent produced.
      PERFORM workhorse.resolve_dependents_many_v1(terminal.task_ids, terminal.states)
         FROM (
           SELECT array_agg(outcome.task_id ORDER BY outcome.task_id) AS task_ids,
                  array_agg(outcome.state ORDER BY outcome.task_id) AS states
             FROM workhorse.task_outcome outcome
            WHERE outcome.task_id IN (
              SELECT edge.prerequisite_task_id FROM unnest(v_edges) edge
            )
         ) terminal
        WHERE terminal.task_ids IS NOT NULL;
    END IF;
    INSERT INTO workhorse.task_event(task_id, event_type, details)
    SELECT buffered.id, 'enqueued', event.details
      FROM unnest(v_full_tasks) WITH ORDINALITY buffered
      JOIN unnest(v_full_enqueued_details) WITH ORDINALITY event(details, ordinality)
        ON event.ordinality = buffered.ordinality
     ORDER BY buffered.ordinality;
    FOREACH v_full_task_id IN ARRAY v_full_past_deadline LOOP
      PERFORM workhorse.terminalize_deadline_v1(v_full_task_id);
    END LOOP;
  END IF;

  IF cardinality(v_fast_tasks) > 0 THEN
    INSERT INTO workhorse.task SELECT * FROM unnest(v_fast_tasks);
    INSERT INTO workhorse.fast_task_runtime SELECT * FROM unnest(v_fast_runtimes);
    FOREACH v_fast_task_id IN ARRAY v_fast_past_deadline LOOP
      PERFORM workhorse.fast_terminalize_deadline_v1(v_fast_task_id);
    END LOOP;
  END IF;

  FOREACH v_notify_queue IN ARRAY v_ready_queues LOOP
    PERFORM pg_notify('workhorse_tasks', v_notify_queue);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.enqueue_debounce_v1(p_request jsonb)
RETURNS TABLE (task_id uuid, outcome text)
LANGUAGE plpgsql
AS $$
DECLARE
  v_now timestamptz;
  v_debounce jsonb := p_request->'debounce';
  v_key text;
  v_scope text;
  v_key_hash bytea;
  v_key_preview text;
  v_key_digest text;
  v_key_length integer;
  v_window_ms numeric;
  v_schedule text;
  v_run_at timestamptz;
  v_expires_at timestamptz;
  v_normalized jsonb;
  v_existing record;
  v_existing_task_id uuid;
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_has_identity boolean;
  v_validation_message text;
  v_row record;
  v_tags text[];
  v_fingerprint_tags text[];
  v_payload_redact_keys text[];
  v_result_redact_keys text[];
  v_retry_policy jsonb;
  v_fast boolean;
  v_queue_retry_policy jsonb;
  v_budget_cost integer := workhorse.budget_cost_internal_v1(p_request);
  v_fingerprint jsonb;
  v_stored_digest text;
  v_request_digest text;
  v_state text;
  v_sequence bigint;
BEGIN
  -- A request can return before its validation call to enqueue_batch_v1, so the queue name and
  -- task type limits of that function are also checked here, before any lock or write.
  IF octet_length(p_request->>'queue') > 256 THEN
    RAISE EXCEPTION 'queue name must contain at most 256 UTF-8 bytes';
  END IF;
  IF octet_length(p_request->>'type') > 256 THEN
    RAISE EXCEPTION 'task type must contain at most 256 UTF-8 bytes';
  END IF;
  -- The tier read also gives the default retry policy of the queue (ADR 0130).
  SELECT bool_or(control.fast), (array_agg(control.default_retry_policy))[1]
    INTO v_fast, v_queue_retry_policy
    FROM workhorse.lock_queue_controls_internal_v1(ARRAY[p_request->>'queue']) control;
  IF v_fast THEN
    PERFORM workhorse.reject_fast_feature_v1(p_request->>'queue', 'debounce');
  END IF;
  IF p_request IS NULL OR jsonb_typeof(p_request) <> 'object'
     OR v_debounce IS NULL OR jsonb_typeof(v_debounce) <> 'object'
     OR v_debounce - ARRAY['key', 'scope', 'windowMs', 'schedule'] <> '{}'::jsonb
     OR NOT (v_debounce ?& ARRAY['key', 'windowMs', 'schedule'])
     OR jsonb_typeof(v_debounce->'key') <> 'string'
     OR (v_debounce ? 'scope' AND jsonb_typeof(v_debounce->'scope') <> 'string')
     OR jsonb_typeof(v_debounce->'windowMs') <> 'number'
     OR jsonb_typeof(v_debounce->'schedule') <> 'string' THEN
    RAISE EXCEPTION 'debounce requires key, windowMs, schedule, and only an optional scope';
  END IF;
  IF p_request ? 'idempotency' THEN
    RAISE EXCEPTION 'enqueue requests cannot combine idempotency and debounce';
  END IF;
  IF p_request ? 'runAt' THEN
    RAISE EXCEPTION 'debounced enqueue uses its PostgreSQL-owned window instead of runAt';
  END IF;
  IF COALESCE(p_request->'prerequisiteTaskId', 'null'::jsonb) <> 'null'::jsonb
     OR COALESCE(p_request->'dependencies', 'null'::jsonb) <> 'null'::jsonb THEN
    RAISE EXCEPTION
      'enqueue requests cannot combine debounce or throttle with prerequisiteTaskId or dependencies';
  END IF;

  v_key := v_debounce->>'key';
  v_scope := COALESCE(v_debounce->>'scope', 'default');
  v_window_ms := (v_debounce->>'windowMs')::numeric;
  v_schedule := v_debounce->>'schedule';
  IF v_key = '' OR octet_length(v_key) > 512 THEN
    RAISE EXCEPTION 'debounce key must contain between 1 and 512 UTF-8 bytes';
  END IF;
  IF v_scope = '' OR octet_length(v_scope) > 256 THEN
    RAISE EXCEPTION 'debounce scope must contain between 1 and 256 UTF-8 bytes';
  END IF;
  IF v_window_ms <> trunc(v_window_ms) OR v_window_ms NOT BETWEEN 1 AND 31536000000 THEN
    RAISE EXCEPTION 'debounce windowMs must be an integer between 1 and 31536000000';
  END IF;
  IF v_schedule NOT IN ('reset', 'preserve') THEN
    RAISE EXCEPTION 'debounce schedule must be reset or preserve';
  END IF;

  v_key_hash := workhorse.idempotency_key_hash_v1(v_scope, v_key);
  v_key_digest := left(encode(v_key_hash, 'hex'), 12);
  v_key_length := char_length(v_key);
  v_key_preview := CASE
    WHEN v_key_length <= 4 THEN repeat('•', v_key_length)
    WHEN v_key_length <= 8 THEN left(v_key, 2) || '…' || right(v_key, 2)
    ELSE left(v_key, 8) || '…' || right(v_key, 4)
  END;
  PERFORM pg_advisory_xact_lock(hashtextextended(v_scope || chr(31) || v_key, 0));

  -- Find the keyed task with no row lock, lock its runtime row, and then lock the key row again
  -- for that task. An operator that ran the task now or purged it holds the runtime row first and
  -- deletes the key row, so the second read then finds no row.
  SELECT identity.task_id
    INTO v_existing_task_id
    FROM workhorse.enqueue_idempotency identity
   WHERE identity.idempotency_scope = v_scope
     AND identity.idempotency_key_hash = v_key_hash;
  IF v_existing_task_id IS NOT NULL THEN
    SELECT runtime.*
      INTO v_runtime
      FROM workhorse.task_runtime runtime
     WHERE runtime.task_id = v_existing_task_id
     FOR UPDATE;
  END IF;
  SELECT identity.task_id, identity.request_fingerprint, identity.expires_at,
         identity.coalescing_mode
    INTO v_existing
    FROM workhorse.enqueue_idempotency identity
   WHERE identity.idempotency_scope = v_scope
     AND identity.idempotency_key_hash = v_key_hash
     AND identity.task_id = v_existing_task_id
   FOR UPDATE OF identity;
  v_has_identity := FOUND;
  IF NOT v_has_identity THEN
    v_runtime := NULL;
  END IF;
  v_now := clock_timestamp();

  IF v_has_identity AND v_existing.expires_at > v_now THEN
    IF v_existing.coalescing_mode <> 'debounce'
       OR v_runtime.state IS NULL
       OR v_runtime.state NOT IN ('ready', 'scheduled')
       OR v_runtime.attempt_started_at IS NOT NULL
       OR v_runtime.wait_name IS NOT NULL
       OR v_runtime.current_attempt > 1 THEN
      INSERT INTO workhorse.task_event(task_id, event_type, details, occurred_at)
      VALUES (v_existing.task_id, 'debounce_rejected', jsonb_build_object(
        'state', COALESCE(v_runtime.state, 'terminal'),
        'reason', CASE WHEN v_existing.coalescing_mode <> 'debounce'
          THEN 'incompatible_key_mode' ELSE 'not_pending' END,
        'debounce', jsonb_build_object(
          'scope', v_scope, 'key_preview', v_key_preview, 'key_digest', v_key_digest,
          'key_length', v_key_length, 'window_ms', v_window_ms, 'schedule', v_schedule
        )
      ), v_now);
      IF v_runtime.state IS NULL THEN
        UPDATE workhorse.task_outcome outcome
           SET history_through_at = GREATEST(outcome.history_through_at, v_now)
         WHERE outcome.task_id = v_existing.task_id;
      END IF;
      task_id := v_existing.task_id;
      outcome := 'non_replaceable';
      RETURN NEXT;
      RETURN;
    END IF;

    v_run_at := CASE WHEN v_schedule = 'reset'
      THEN v_now + v_window_ms * interval '1 millisecond' ELSE v_runtime.run_at END;
    v_expires_at := CASE WHEN v_schedule = 'reset'
      THEN v_now + v_window_ms * interval '1 millisecond' ELSE v_existing.expires_at END;
    v_normalized := (p_request - 'debounce') || jsonb_build_object(
      'runAt', v_run_at,
      'idempotency', jsonb_build_object('key', v_key, 'scope', v_scope, 'ttlMs', v_window_ms)
    );

    -- Validate the replacement with the checks of a plain enqueue, and then roll the validation
    -- back. The batch reads a later clock than this function. If the key expired between the two
    -- reads, the batch deletes the key row and writes a new task, and the rollback removes both.
    -- An idempotency conflict (P1001) is the usual end of the validation. Any other error of the
    -- request propagates unchanged.
    BEGIN
      PERFORM 1 FROM workhorse.enqueue_batch_v1(jsonb_build_array(v_normalized));
      RAISE EXCEPTION 'workhorse debounce validation complete';
    EXCEPTION
      WHEN SQLSTATE 'P1001' THEN
        NULL;
      WHEN raise_exception THEN
        GET STACKED DIAGNOSTICS v_validation_message = MESSAGE_TEXT;
        IF v_validation_message IS DISTINCT FROM 'workhorse debounce validation complete' THEN
          RAISE;
        END IF;
    END;

    PERFORM workhorse.check_budget_burst_internal_v1(v_normalized->>'budget', v_budget_cost);
    v_tags := ARRAY(
      SELECT jsonb_array_elements_text(COALESCE(v_normalized->'tags', '[]'::jsonb))
    );
    v_fingerprint_tags := ARRAY(
      SELECT unique_tags.tag
        FROM (SELECT DISTINCT tag FROM unnest(v_tags) tag) unique_tags
       ORDER BY unique_tags.tag COLLATE "C"
    );
    v_payload_redact_keys := ARRAY(
      SELECT key FROM jsonb_array_elements_text(
        COALESCE(v_normalized->'sensitivePayloadKeys', '[]'::jsonb)
      ) key ORDER BY key COLLATE "C"
    );
    v_result_redact_keys := ARRAY(
      SELECT key FROM jsonb_array_elements_text(
        COALESCE(v_normalized->'sensitiveResultKeys', '[]'::jsonb)
      ) key ORDER BY key COLLATE "C"
    );
    v_retry_policy := workhorse.normalize_retry_policy_v1(v_normalized->'retryPolicy');
    v_fingerprint := jsonb_build_object(
      'queue', v_normalized->>'queue',
      'type', v_normalized->>'type',
      'payload', COALESCE(v_normalized->'payload', 'null'::jsonb),
      'concurrencyKey', to_jsonb(v_normalized->>'concurrencyKey'),
      'contractVersion', to_jsonb(v_normalized->>'contractVersion'),
      'payloadMaxBytes', COALESCE((v_normalized->>'payloadMaxBytes')::numeric, 1048576),
      'resultMaxBytes', COALESCE((v_normalized->>'resultMaxBytes')::numeric, 1048576),
      'sensitivePayloadKeys', to_jsonb(v_payload_redact_keys),
      'sensitiveResultKeys', to_jsonb(v_result_redact_keys),
      'tags', to_jsonb(v_fingerprint_tags),
      'runAt', workhorse.idempotency_instant_v1(v_run_at),
      'deadline', workhorse.idempotency_instant_v1((v_normalized->>'deadline')::timestamptz),
      'executionTimeoutMs', to_jsonb((v_normalized->>'executionTimeoutMs')::numeric),
      'maxAttempts', COALESCE((v_normalized->>'maxAttempts')::integer, 25),
      'retryPolicy', v_retry_policy,
      'priority', COALESCE((v_normalized->>'priority')::integer, 0),
      'ttlMs', v_window_ms
    ) || CASE WHEN v_normalized->>'budget' IS NULL THEN '{}'::jsonb
         ELSE jsonb_strip_nulls(jsonb_build_object('budget', v_normalized->>'budget', 'budgetCost', v_budget_cost)) END;
    v_stored_digest := workhorse.sha256_hex_v1(v_existing.request_fingerprint::text);
    v_request_digest := workhorse.sha256_hex_v1(v_fingerprint::text);
    -- A replacement without a retry policy gets the default of its queue, as a new task does
    -- (ADR 0130). The fingerprint above holds the policy of the request.
    IF v_retry_policy IS NULL THEN
      v_retry_policy := v_queue_retry_policy;
    END IF;

    UPDATE workhorse.task SET
      queue_name = v_normalized->>'queue',
      task_type = v_normalized->>'type',
      concurrency_key = v_normalized->>'concurrencyKey',
      payload = COALESCE(v_normalized->'payload', 'null'::jsonb),
      contract_version = v_normalized->>'contractVersion',
      payload_max_bytes = COALESCE((v_normalized->>'payloadMaxBytes')::integer, 1048576),
      result_max_bytes = COALESCE((v_normalized->>'resultMaxBytes')::integer, 1048576),
      payload_redact_keys = v_payload_redact_keys,
      result_redact_keys = v_result_redact_keys,
      trace_context = v_normalized->'traceContext',
      tags = v_tags,
      priority = COALESCE((v_normalized->>'priority')::integer, 0),
      max_attempts = COALESCE((v_normalized->>'maxAttempts')::integer, 25),
      retry_policy = v_retry_policy,
      deadline_at = (v_normalized->>'deadline')::timestamptz,
      execution_timeout_ms = (v_normalized->>'executionTimeoutMs')::bigint,
      budget_name = v_normalized->>'budget',
      budget_cost = v_budget_cost
    WHERE id = v_existing.task_id;

    v_state := CASE WHEN v_run_at <= v_now THEN 'ready' ELSE 'scheduled' END;
    v_sequence := CASE
      WHEN v_state = 'ready' AND v_runtime.state = 'ready' THEN v_runtime.sequence
      WHEN v_state = 'ready' THEN nextval('workhorse.ready_sequence_seq')
      ELSE NULL
    END;
    UPDATE workhorse.task_runtime runtime SET
      queue_name = v_normalized->>'queue',
      concurrency_key = v_normalized->>'concurrencyKey',
      budget_name = v_normalized->>'budget',
      budget_cost = v_budget_cost,
      priority = COALESCE((v_normalized->>'priority')::integer, 0),
      state = v_state,
      run_at = v_run_at,
      ready_at = CASE WHEN v_state = 'ready'
        THEN COALESCE(v_runtime.ready_at, v_now) ELSE NULL END,
      sequence = v_sequence,
      deadline_at = (v_normalized->>'deadline')::timestamptz,
      updated_at = v_now
    WHERE runtime.task_id = v_existing.task_id;

    UPDATE workhorse.enqueue_idempotency SET
      request_fingerprint = v_fingerprint,
      expires_at = v_expires_at
    WHERE idempotency_scope = v_scope AND idempotency_key_hash = v_key_hash
      AND enqueue_idempotency.task_id = v_existing.task_id;

    INSERT INTO workhorse.task_event(task_id, event_type, details)
    VALUES (v_existing.task_id, 'debounced', jsonb_build_object(
      'state', v_state, 'run_at', v_run_at,
      'stored_request_digest', v_stored_digest, 'request_digest', v_request_digest,
      'debounce', jsonb_build_object(
        'scope', v_scope, 'key_preview', v_key_preview, 'key_digest', v_key_digest,
        'key_length', v_key_length, 'window_ms', v_window_ms, 'schedule', v_schedule,
        'expires_at', v_expires_at
      )
    ));
    IF (v_normalized->>'deadline')::timestamptz <= v_now THEN
      PERFORM workhorse.terminalize_deadline_v1(v_existing.task_id);
    ELSIF v_state = 'ready' THEN
      PERFORM pg_notify('workhorse_tasks', v_normalized->>'queue');
    END IF;
    task_id := v_existing.task_id;
    outcome := 'replaced';
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_has_identity AND v_existing.expires_at <= v_now
     AND v_runtime.state IN ('ready', 'scheduled') THEN
    INSERT INTO workhorse.task_event(task_id, event_type, details)
    VALUES (v_existing.task_id, 'debounce_rejected', jsonb_build_object(
      'state', v_runtime.state, 'reason', 'window_elapsed_pending',
      'debounce', jsonb_build_object(
        'scope', v_scope, 'key_preview', v_key_preview, 'key_digest', v_key_digest,
        'key_length', v_key_length, 'window_ms', v_window_ms, 'schedule', v_schedule
      )
    ));
    task_id := v_existing.task_id;
    outcome := 'non_replaceable';
    RETURN NEXT;
    RETURN;
  END IF;

  v_run_at := v_now + v_window_ms * interval '1 millisecond';
  v_normalized := (p_request - 'debounce') || jsonb_build_object(
    'runAt', v_run_at,
    'idempotency', jsonb_build_object('key', v_key, 'scope', v_scope, 'ttlMs', v_window_ms)
  );
  SELECT * INTO v_row FROM workhorse.enqueue_batch_v1(jsonb_build_array(v_normalized));
  UPDATE workhorse.enqueue_idempotency SET coalescing_mode = 'debounce', expires_at = v_run_at
   WHERE idempotency_scope = v_scope AND idempotency_key_hash = v_key_hash;
  UPDATE workhorse.task_event event SET details = event.details || jsonb_build_object(
    'debounce', jsonb_build_object(
      'scope', v_scope, 'key_preview', v_key_preview, 'key_digest', v_key_digest,
      'key_length', v_key_length, 'window_ms', v_window_ms, 'schedule', v_schedule,
      'expires_at', v_run_at
    )
  ) || jsonb_build_object(
    'idempotency', jsonb_set(event.details->'idempotency', '{expires_at}', to_jsonb(v_run_at))
  ) WHERE event.task_id = v_row.task_id AND event.event_type = 'enqueued';
  task_id := v_row.task_id;
  outcome := CASE WHEN v_row.accepted THEN 'accepted' ELSE 'replayed' END;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.redrive_v1(
  p_source_task_id uuid,
  p_requested_by text,
  p_reason text,
  p_request_id text
) RETURNS TABLE (
  status text, source_task_id uuid, target_task_id uuid, source_state text,
  target_state text, requested_at timestamptz
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_diagnostic text;
  v_task workhorse.task%ROWTYPE;
  v_source_state text;
  v_source_attempt integer;
  v_target_fast boolean;
  v_existing workhorse.task_redrive%ROWTYPE;
  v_fingerprint jsonb;
  v_conflicting_fields text[];
  v_request_id_hash bytea;
  v_request_id_preview text;
  v_request_id_digest text;
  v_request_id_length integer;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF p_source_task_id IS NULL THEN RAISE EXCEPTION 'source_task_id is required'; END IF;
  IF p_requested_by IS NULL OR p_requested_by = '' OR char_length(p_requested_by) > 200 THEN
    RAISE EXCEPTION 'requested_by must contain between 1 and 200 characters';
  END IF;
  IF p_reason IS NULL OR p_reason = '' OR char_length(p_reason) > 2000 THEN
    RAISE EXCEPTION 'reason must contain between 1 and 2000 characters';
  END IF;
  IF p_request_id IS NULL OR p_request_id = '' OR octet_length(p_request_id) > 512 THEN
    RAISE EXCEPTION 'request_id must contain between 1 and 512 UTF-8 bytes';
  END IF;

  v_fingerprint := jsonb_build_object('requestedBy', p_requested_by, 'reason', p_reason);
  v_request_id_hash := sha256(convert_to(p_request_id, 'UTF8'));
  v_request_id_digest := left(encode(v_request_id_hash, 'hex'), 12);
  v_request_id_length := char_length(p_request_id);
  v_request_id_preview := CASE
    WHEN v_request_id_length <= 4 THEN repeat('•', v_request_id_length)
    WHEN v_request_id_length <= 8 THEN left(p_request_id, 2) || '…' || right(p_request_id, 2)
    ELSE left(p_request_id, 8) || '…' || right(p_request_id, 4)
  END;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'workhorse:redrive:' || p_source_task_id::text || ':' || p_request_id, 0
  ));

  SELECT * INTO v_existing FROM workhorse.task_redrive redrive
   WHERE redrive.source_task_id = p_source_task_id
     AND redrive.request_id_hash = v_request_id_hash;
  IF FOUND THEN
    IF v_existing.request_fingerprint <> v_fingerprint THEN
      SELECT COALESCE(array_agg(field ORDER BY field COLLATE "C"), '{}')
        INTO v_conflicting_fields
        FROM jsonb_object_keys(v_fingerprint) field
       WHERE v_existing.request_fingerprint->field IS DISTINCT FROM v_fingerprint->field;
      v_diagnostic := jsonb_build_object(
        'sourceTaskId', p_source_task_id,
        'existingTargetTaskId', v_existing.target_task_id,
        'requestIdPreview', v_request_id_preview,
        'requestIdDigest', v_request_id_digest,
        'requestIdLength', v_request_id_length,
        'conflictingFields', to_jsonb(v_conflicting_fields),
        'storedRequestDigest', workhorse.sha256_hex_v1(v_existing.request_fingerprint::text),
        'rejectedRequestDigest', workhorse.sha256_hex_v1(v_fingerprint::text)
      )::text;
      RAISE EXCEPTION USING
        ERRCODE = 'P1002',
        MESSAGE = 'redrive request conflict with a retained request',
        DETAIL = v_diagnostic,
        HINT = v_diagnostic;
    END IF;
    RETURN QUERY
    SELECT 'replayed'::text, p_source_task_id, v_existing.target_task_id,
           'failed'::text,
           COALESCE(runtime.state, outcome.state), v_existing.requested_at
      FROM (VALUES (1)) singleton(value)
      LEFT JOIN LATERAL (
        SELECT full_runtime.state FROM workhorse.task_runtime full_runtime
         WHERE full_runtime.task_id = v_existing.target_task_id
        UNION ALL
        SELECT fast_runtime.state FROM workhorse.fast_task_runtime fast_runtime
         WHERE fast_runtime.task_id = v_existing.target_task_id
      ) runtime ON true
      LEFT JOIN LATERAL (
        SELECT full_outcome.state FROM workhorse.task_outcome full_outcome
         WHERE full_outcome.task_id = v_existing.target_task_id
        UNION ALL
        SELECT fast_outcome.state FROM workhorse.fast_task_outcome fast_outcome
         WHERE fast_outcome.task_id = v_existing.target_task_id
      ) outcome ON true;
    RETURN;
  END IF;

  SELECT task.* INTO v_task FROM workhorse.task task
   WHERE task.id = p_source_task_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN QUERY VALUES ('not_found'::text, p_source_task_id, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz);
    RETURN;
  END IF;
  -- A task has its outcome in exactly one of the two tables, depending on its tier at enqueue.
  SELECT outcome.state, outcome.current_attempt INTO v_source_state, v_source_attempt
    FROM workhorse.task_outcome outcome
   WHERE outcome.task_id = p_source_task_id FOR SHARE;
  IF NOT FOUND THEN
    SELECT outcome.state, outcome.attempt INTO v_source_state, v_source_attempt
      FROM workhorse.fast_task_outcome outcome
     WHERE outcome.task_id = p_source_task_id FOR SHARE;
  END IF;
  IF v_source_state IS DISTINCT FROM 'failed' THEN
    RETURN QUERY VALUES (
      'not_failed'::text, p_source_task_id, NULL::uuid,
      COALESCE(
        v_source_state,
        (SELECT runtime.state FROM workhorse.task_runtime runtime
          WHERE runtime.task_id = p_source_task_id),
        (SELECT runtime.state FROM workhorse.fast_task_runtime runtime
          WHERE runtime.task_id = p_source_task_id)
      ),
      NULL::text, NULL::timestamptz
    );
    RETURN;
  END IF;

  -- A redrive writes a new task with the type of its source, so it refuses a type that an enqueue
  -- refuses (ADR 0133). A source that an earlier release accepted can have a longer type.
  IF octet_length(v_task.task_type) > 256 THEN
    v_diagnostic := jsonb_build_object('redriveSourceTaskId', p_source_task_id,
                                       'actualBytes', octet_length(v_task.task_type))::text;
    RAISE EXCEPTION 'task type must contain at most 256 UTF-8 bytes' USING
      DETAIL = v_diagnostic,
      HINT = v_diagnostic;
  END IF;

  -- The copy takes the queue's current tier, not the source's. A queue that moved to the fast tier
  -- cannot accept a copy that carries a full-tier feature.
  v_target_fast := cardinality(workhorse.lock_queue_tiers_v1(ARRAY[v_task.queue_name])) > 0;
  IF v_target_fast AND v_task.concurrency_key IS NOT NULL THEN
    PERFORM workhorse.reject_fast_feature_v1(v_task.queue_name, 'concurrency keys');
  ELSIF v_target_fast AND v_task.budget_name IS NOT NULL THEN
    PERFORM workhorse.reject_fast_feature_v1(v_task.queue_name, 'budgets');
  END IF;
  PERFORM workhorse.check_budget_burst_internal_v1(v_task.budget_name, v_task.budget_cost);

  target_task_id := gen_random_uuid();
  INSERT INTO workhorse.task(
    id, queue_name, task_type, concurrency_key, priority, payload, contract_version,
    payload_max_bytes, result_max_bytes,
    payload_redact_keys, result_redact_keys, tags, max_attempts, retry_policy,
    deadline_at, execution_timeout_ms, budget_name, budget_cost
  ) VALUES (
    target_task_id, v_task.queue_name, v_task.task_type, v_task.concurrency_key, v_task.priority,
    v_task.payload, v_task.contract_version,
    v_task.payload_max_bytes, v_task.result_max_bytes,
    v_task.payload_redact_keys, v_task.result_redact_keys, v_task.tags,
    v_task.max_attempts, v_task.retry_policy, NULL, v_task.execution_timeout_ms,
    v_task.budget_name, v_task.budget_cost
  );
  IF v_target_fast THEN
    INSERT INTO workhorse.fast_task_runtime(
      task_id, queue_name, task_type, state, priority, run_at, sequence, payload, contract_version,
      result_max_bytes, redact, retry_policy, max_attempts, execution_timeout_ms, enqueued_at
    ) VALUES (
      target_task_id, v_task.queue_name, v_task.task_type, 'ready', v_task.priority, v_now,
      nextval('workhorse.ready_sequence_seq'), v_task.payload, v_task.contract_version,
      v_task.result_max_bytes,
      cardinality(v_task.payload_redact_keys) > 0 OR cardinality(v_task.result_redact_keys) > 0,
      v_task.retry_policy, v_task.max_attempts, v_task.execution_timeout_ms, v_now
    );
  ELSE
    INSERT INTO workhorse.task_runtime(
      task_id, queue_name, concurrency_key, priority, state, current_attempt, run_at, ready_at, sequence,
      deadline_at, budget_name, budget_cost
    ) VALUES (
      target_task_id, v_task.queue_name, v_task.concurrency_key, v_task.priority, 'ready', 1, v_now, v_now,
      nextval('workhorse.ready_sequence_seq'), NULL, v_task.budget_name, v_task.budget_cost
    );
  END IF;
  INSERT INTO workhorse.task_redrive(
    source_task_id, target_task_id, request_id_hash, request_id_preview,
    request_id_digest, request_id_length, requested_by, reason,
    request_fingerprint, source_state, target_initial_state, requested_at
  ) VALUES (
    p_source_task_id, target_task_id, v_request_id_hash, v_request_id_preview,
    v_request_id_digest, v_request_id_length, p_requested_by, p_reason,
    v_fingerprint, 'failed', 'ready', v_now
  );
  -- The history foreign key keeps the source identity while this event is retained. Semantic
  -- terminal evidence and its materialization watermark remain immutable.
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
    VALUES (p_source_task_id, v_source_attempt, 'redriven', jsonb_build_object(
      'target_task_id', target_task_id,
      'request_id_preview', v_request_id_preview,
      'request_id_digest', v_request_id_digest,
      'request_id_length', v_request_id_length,
      'requested_by', p_requested_by, 'reason', p_reason, 'requested_at', v_now
    ));
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
    VALUES (target_task_id, 1, 'redrive_created', jsonb_build_object(
      'source_task_id', p_source_task_id,
      'request_id_preview', v_request_id_preview,
      'request_id_digest', v_request_id_digest,
      'request_id_length', v_request_id_length,
      'requested_by', p_requested_by, 'reason', p_reason, 'requested_at', v_now,
      'state', 'ready', 'priority', v_task.priority
    ));
  PERFORM pg_notify('workhorse_tasks', v_task.queue_name);
  RETURN QUERY VALUES (
    'redriven'::text, p_source_task_id, target_task_id, 'failed'::text, 'ready'::text, v_now
  );
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.redrive_many_v1(
  p_filter jsonb,
  p_limit integer,
  p_dry_run boolean,
  p_requested_by text,
  p_reason text,
  p_request_id text,
  p_cursor_finished_at timestamptz DEFAULT NULL,
  p_cursor_task_id uuid DEFAULT NULL
) RETURNS TABLE (
  ordinal integer, status text, source_task_id uuid, target_task_id uuid,
  source_state text, target_state text, requested_at timestamptz,
  source_finished_at_cursor text, has_more boolean
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_filter jsonb := COALESCE(p_filter, '{}'::jsonb);
  v_tags text[];
  v_finished_after timestamptz;
  v_finished_before timestamptz;
  v_candidate record;
  v_request_id_hash bytea;
  v_fingerprint jsonb;
  v_conflicting_fields text[];
  v_diagnostic text;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'bulk redrive limit must be between 1 and 1000';
  END IF;
  IF (p_cursor_finished_at IS NULL) <> (p_cursor_task_id IS NULL) THEN
    RAISE EXCEPTION 'bulk redrive cursor requires both finished_at and task_id';
  END IF;
  IF p_cursor_finished_at IS NOT NULL AND NOT isfinite(p_cursor_finished_at) THEN
    RAISE EXCEPTION 'bulk redrive cursor finished_at must be finite';
  END IF;
  IF p_dry_run IS NULL THEN RAISE EXCEPTION 'bulk redrive dry_run is required'; END IF;
  -- Validate attribution even for an empty selection and dry runs.
  IF p_requested_by IS NULL OR p_requested_by = '' OR char_length(p_requested_by) > 200 THEN
    RAISE EXCEPTION 'requested_by must contain between 1 and 200 characters';
  END IF;
  IF p_reason IS NULL OR p_reason = '' OR char_length(p_reason) > 2000 THEN
    RAISE EXCEPTION 'reason must contain between 1 and 2000 characters';
  END IF;
  IF p_request_id IS NULL OR p_request_id = '' OR octet_length(p_request_id) > 512 THEN
    RAISE EXCEPTION 'request_id must contain between 1 and 512 UTF-8 bytes';
  END IF;
  IF jsonb_typeof(v_filter) <> 'object'
     OR v_filter - ARRAY['queue', 'type', 'tags', 'errorName', 'finishedAfter', 'finishedBefore']
        <> '{}'::jsonb THEN
    RAISE EXCEPTION 'bulk redrive filter must be an object containing only queue, type, tags, errorName, finishedAfter, and finishedBefore';
  END IF;
  IF v_filter ? 'queue' AND (
       jsonb_typeof(v_filter->'queue') <> 'string' OR v_filter->>'queue' = ''
     ) THEN RAISE EXCEPTION 'bulk redrive queue filter must be a non-empty string'; END IF;
  IF v_filter ? 'type' AND (
       jsonb_typeof(v_filter->'type') <> 'string' OR v_filter->>'type' = ''
     ) THEN RAISE EXCEPTION 'bulk redrive type filter must be a non-empty string'; END IF;
  IF v_filter ? 'errorName' AND (
       jsonb_typeof(v_filter->'errorName') <> 'string' OR v_filter->>'errorName' = ''
     ) THEN RAISE EXCEPTION 'bulk redrive errorName filter must be a non-empty string'; END IF;
  IF v_filter ? 'tags' THEN
    IF jsonb_typeof(v_filter->'tags') <> 'array' THEN
      RAISE EXCEPTION 'bulk redrive tags filter must be an array';
    END IF;
    SELECT COALESCE(array_agg(value), '{}') INTO v_tags
      FROM jsonb_array_elements_text(v_filter->'tags') tag(value);
    IF NOT workhorse.valid_tags_v1(v_tags) THEN
      RAISE EXCEPTION 'bulk redrive tags filter must contain at most 20 non-empty tags of at most 100 characters';
    END IF;
  END IF;
  IF v_filter ? 'finishedAfter' THEN
    IF jsonb_typeof(v_filter->'finishedAfter') <> 'string' THEN
      RAISE EXCEPTION 'bulk redrive finishedAfter filter must be a timestamp string';
    END IF;
    v_finished_after := (v_filter->>'finishedAfter')::timestamptz;
    IF NOT isfinite(v_finished_after) THEN RAISE EXCEPTION 'bulk redrive finishedAfter must be finite'; END IF;
  END IF;
  IF v_filter ? 'finishedBefore' THEN
    IF jsonb_typeof(v_filter->'finishedBefore') <> 'string' THEN
      RAISE EXCEPTION 'bulk redrive finishedBefore filter must be a timestamp string';
    END IF;
    v_finished_before := (v_filter->>'finishedBefore')::timestamptz;
    IF NOT isfinite(v_finished_before) THEN RAISE EXCEPTION 'bulk redrive finishedBefore must be finite'; END IF;
  END IF;
  IF v_finished_after IS NOT NULL AND v_finished_before IS NOT NULL
     AND v_finished_after >= v_finished_before THEN
    RAISE EXCEPTION 'bulk redrive finishedAfter must be earlier than finishedBefore';
  END IF;

  IF p_dry_run THEN
    v_request_id_hash := sha256(convert_to(p_request_id, 'UTF8'));
    v_fingerprint := jsonb_build_object('requestedBy', p_requested_by, 'reason', p_reason);
  END IF;
  ordinal := 0;
  FOR v_candidate IN
    WITH candidates AS MATERIALIZED (
      SELECT outcome.task_id, outcome.finished_at,
             CASE WHEN p_dry_run THEN octet_length(task.task_type) END AS type_bytes,
             CASE WHEN p_dry_run THEN task.budget_name END AS budget_name,
             CASE WHEN p_dry_run THEN task.budget_cost END AS budget_cost
        FROM (
          SELECT full_outcome.task_id, full_outcome.finished_at, full_outcome.error
            FROM workhorse.task_outcome full_outcome
           WHERE full_outcome.state = 'failed'
          UNION ALL
          SELECT fast_outcome.task_id, fast_outcome.finished_at, fast_outcome.error
            FROM workhorse.fast_task_outcome fast_outcome
           WHERE fast_outcome.state = 'failed'
        ) outcome
        JOIN workhorse.task task ON task.id = outcome.task_id
       WHERE true
         AND (NOT (v_filter ? 'queue') OR task.queue_name = v_filter->>'queue')
         AND (NOT (v_filter ? 'type') OR task.task_type = v_filter->>'type')
         AND (v_tags IS NULL OR task.tags @> v_tags)
         AND (NOT (v_filter ? 'errorName') OR outcome.error->>'name' = v_filter->>'errorName')
         AND (v_finished_after IS NULL OR outcome.finished_at >= v_finished_after)
         AND (v_finished_before IS NULL OR outcome.finished_at < v_finished_before)
         AND (p_cursor_finished_at IS NULL OR
              (outcome.finished_at, outcome.task_id) > (p_cursor_finished_at, p_cursor_task_id))
       ORDER BY outcome.finished_at, outcome.task_id
       LIMIT p_limit + 1
    )
    SELECT candidate.task_id, candidate.finished_at, candidate.type_bytes,
           candidate.budget_name, candidate.budget_cost,
           redrive.target_task_id, redrive.request_fingerprint, redrive.request_id_preview,
           redrive.request_id_digest, redrive.request_id_length,
           (SELECT count(*) FROM candidates) > p_limit AS has_more
      FROM candidates candidate
      LEFT JOIN workhorse.task_redrive redrive
        ON p_dry_run AND redrive.source_task_id = candidate.task_id
       AND redrive.request_id_hash = v_request_id_hash
     ORDER BY candidate.finished_at, candidate.task_id
     LIMIT p_limit
  LOOP
    ordinal := ordinal + 1;
    IF p_dry_run THEN
      IF v_candidate.request_fingerprint <> v_fingerprint THEN
        SELECT COALESCE(array_agg(field ORDER BY field COLLATE "C"), '{}')
          INTO v_conflicting_fields
          FROM jsonb_object_keys(v_fingerprint) field
         WHERE v_candidate.request_fingerprint->field IS DISTINCT FROM v_fingerprint->field;
        v_diagnostic := jsonb_build_object(
          'sourceTaskId', v_candidate.task_id,
          'existingTargetTaskId', v_candidate.target_task_id,
          'requestIdPreview', v_candidate.request_id_preview,
          'requestIdDigest', v_candidate.request_id_digest,
          'requestIdLength', v_candidate.request_id_length,
          'conflictingFields', to_jsonb(v_conflicting_fields),
          'storedRequestDigest', workhorse.sha256_hex_v1(v_candidate.request_fingerprint::text),
          'rejectedRequestDigest', workhorse.sha256_hex_v1(v_fingerprint::text)
        )::text;
        RAISE EXCEPTION USING
          ERRCODE = 'P1002',
          MESSAGE = 'redrive request conflict with a retained request',
          DETAIL = v_diagnostic,
          HINT = v_diagnostic;
      ELSIF v_candidate.target_task_id IS NULL AND v_candidate.type_bytes > 256 THEN
        v_diagnostic := jsonb_build_object('redriveSourceTaskId', v_candidate.task_id,
                                           'actualBytes', v_candidate.type_bytes)::text;
        RAISE EXCEPTION 'task type must contain at most 256 UTF-8 bytes' USING
          DETAIL = v_diagnostic,
          HINT = v_diagnostic;
      ELSIF v_candidate.target_task_id IS NULL AND v_candidate.budget_cost IS NOT NULL THEN
        PERFORM workhorse.check_budget_burst_internal_v1(v_candidate.budget_name, v_candidate.budget_cost);
      END IF;
      status := 'eligible';
      source_task_id := v_candidate.task_id;
      target_task_id := NULL;
      source_state := 'failed';
      target_state := NULL;
      requested_at := NULL;
      source_finished_at_cursor := to_char(
        v_candidate.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
      );
      has_more := v_candidate.has_more;
      RETURN NEXT;
    ELSE
      RETURN QUERY
      SELECT ordinal, result.status, result.source_task_id, result.target_task_id,
             result.source_state, result.target_state, result.requested_at,
             to_char(
               v_candidate.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
             ),
             v_candidate.has_more
        FROM workhorse.redrive_v1(
          v_candidate.task_id, p_requested_by, p_reason, p_request_id
        ) result;
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.claim_policy_batch_v2(
  p_queue_name text,
  p_worker_id text,
  p_limit integer,
  p_lease_ms integer,
  p_wait_for_budgets boolean,
  p_task_types text[]
) RETURNS TABLE (
  task_id uuid, task_type text, priority integer, payload jsonb, contract_version text, result_max_bytes integer,
  redact_error_details boolean,
  trace_context jsonb,
  attempt integer, max_attempts integer,
  retry_policy jsonb, deadline_at timestamptz, execution_timeout_ms bigint,
  attempt_timeout_at timestamptz, fence_token bigint, lease_expires_at timestamptz
)
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
AS $$
DECLARE
  v_claimed integer;
  v_policy workhorse.concurrency_policy%ROWTYPE;
  v_rate_policy workhorse.rate_limit_policy%ROWTYPE;
  v_budget_name text;
  v_budget_names text[] := '{}';
  v_waiting_budgets text[] := '{}';
  v_first_round boolean := true;
  v_now timestamptz;
  v_expires timestamptz;
  v_lease_at timestamptz;
  v_room integer;
  v_take integer;
  v_queue_capped boolean;
  v_window integer;
  v_mixed boolean;
  v_fit integer;
  v_picked uuid[];
  v_fences bigint[];
  v_ids uuid[];
  v_keys text[];
  v_budgets text[];
  v_budget_costs integer[];
  v_total integer := 0;
  v_direct boolean;
  v_index integer;
  v_shards integer;
  v_home integer;
  v_shard integer;
  v_held integer[] := '{}';
  v_rebalanced boolean := false;
  v_skipped boolean := false;
  v_short boolean := false;
  v_capped_out boolean := false;
  v_shard_room integer[];
  v_shard_tokens numeric[];
  v_conc_room integer;
  v_rate_room integer;
  v_all_room integer;
  v_all_tokens integer;
  v_want integer;
  v_gain_room integer;
  v_gain_tokens numeric;
  v_slots integer[];
  v_left integer;
  v_part integer;
  v_rest numeric;
  v_charge numeric;
  v_charged integer[];
  v_charges numeric[];
  v_head integer := CASE WHEN p_task_types IS NULL THEN 100 ELSE 1000 END;
  v_scanned integer;
  v_sample text[];
BEGIN
  IF p_worker_id IS NULL OR p_worker_id = '' THEN RAISE EXCEPTION 'worker_id must not be empty'; END IF;
  IF p_lease_ms IS NULL OR p_lease_ms NOT BETWEEN 100 AND 86400000 THEN
    RAISE EXCEPTION 'lease_ms must be between 100 and 86400000';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'limit must be between 1 and 100';
  END IF;
  -- Admission counts active leases after it takes its locks, and only a statement snapshot taken
  -- after those locks sees every committed lease. PostgreSQL runs read uncommitted as read committed.
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING
      ERRCODE = '0A000',
      MESSAGE = format(
        'Workhorse claims require read committed isolation, not %s',
        current_setting('transaction_isolation')
      );
  END IF;
  -- Shared queue locks allow claims to overlap while holding every deployment synchronization of
  -- this queue's policies, and the rebalance it performs, back until this claim commits.
  PERFORM pg_advisory_xact_lock_shared(
    hashtextextended('workhorse:concurrency-policy:' || p_queue_name, 0)
  );
  PERFORM pg_advisory_xact_lock_shared(
    hashtextextended('workhorse:rate-limit-policy:' || p_queue_name, 0)
  );
  SELECT policy.* INTO v_policy
    FROM workhorse.concurrency_policy policy WHERE policy.queue_name = p_queue_name;
  SELECT policy.* INTO v_rate_policy
    FROM workhorse.rate_limit_policy policy WHERE policy.queue_name = p_queue_name;
  v_shards := workhorse.admission_shard_count_v1(
    v_policy.max_active, v_policy.max_active_per_key, v_rate_policy.rate_burst,
    v_rate_policy.per_key_limit
  );
  v_home := CASE WHEN v_shards > 0 THEN pg_backend_pid() % v_shards END;
  -- A queue whose shard rows do not match its policies has not been rebalanced since a policy
  -- changed outside deployment synchronization. The rebalance leaves this claim holding every shard.
  -- A queue with no policy has no shards, and its stored rows are left alone.
  IF v_shards > 0 AND NOT EXISTS (
    SELECT 1 FROM workhorse.admission_shard stored
     WHERE stored.queue_name = p_queue_name
    HAVING count(*) = v_shards AND max(stored.shard) = v_shards - 1
  ) THEN
    PERFORM workhorse.rebalance_admission_shards_v1(p_queue_name, clock_timestamp());
    v_rebalanced := true;
    v_held := ARRAY(SELECT generate_series(0, v_shards - 1));
  END IF;

  LOOP
    -- Lock each budget the window can name, in name order, before reading the clock. Only a first
    -- round that holds no shard may wait; any other round takes only the locks it can get at once.
    -- A queue with no ready row that names a budget skips the sample.
    IF EXISTS (
      SELECT 1 FROM workhorse.task_runtime runtime
       WHERE runtime.state = 'ready' AND runtime.queue_name = p_queue_name
         AND runtime.budget_name IS NOT NULL
    ) THEN
      -- With a filter, the sample is the window of the rows that the filter names: the first 100
      -- of them among the first 1,000 ready rows.
      IF p_task_types IS NULL THEN
        v_sample := ARRAY(
          SELECT DISTINCT sample.budget_name
            FROM (
              SELECT runtime.budget_name
                FROM workhorse.task_runtime runtime
               WHERE runtime.state = 'ready' AND runtime.queue_name = p_queue_name
               ORDER BY runtime.priority DESC, runtime.sequence, runtime.task_id
               LIMIT 100
            ) sample
           WHERE sample.budget_name IS NOT NULL
           ORDER BY sample.budget_name
        );
      ELSE
        v_sample := ARRAY(
          SELECT DISTINCT sample.budget_name
            FROM (
              SELECT head.budget_name
                FROM (
                  SELECT runtime.budget_name, runtime.priority, runtime.sequence, runtime.task_id,
                         task.task_type
                    FROM workhorse.task_runtime runtime
                    JOIN workhorse.task task ON task.id = runtime.task_id
                   WHERE runtime.state = 'ready' AND runtime.queue_name = p_queue_name
                   ORDER BY runtime.priority DESC, runtime.sequence, runtime.task_id
                   LIMIT 1000
                ) head
               WHERE head.task_type = ANY (p_task_types)
               ORDER BY head.priority DESC, head.sequence, head.task_id
               LIMIT 100
            ) sample
           WHERE sample.budget_name IS NOT NULL
           ORDER BY sample.budget_name
        );
      END IF;
      FOREACH v_budget_name IN ARRAY v_sample LOOP
        CONTINUE WHEN v_budget_name = ANY(v_budget_names);
        IF v_first_round AND p_wait_for_budgets AND NOT v_rebalanced THEN
          PERFORM pg_advisory_xact_lock(hashtextextended('workhorse:budget:' || v_budget_name, 0));
        ELSIF NOT pg_try_advisory_xact_lock(
          hashtextextended('workhorse:budget:' || v_budget_name, 0)
        ) THEN
          CONTINUE;
        END IF;
        v_budget_names := v_budget_names || v_budget_name;
      END LOOP;
    END IF;

    IF v_first_round AND NOT v_rebalanced AND v_shards > 0 THEN
      -- Take the first shard that is free, starting at home. When every shard is busy, wait for the
      -- home shard, or give up when this claim may not wait.
      FOR v_index IN 0..v_shards - 1 LOOP
        v_shard := (v_home + v_index) % v_shards;
        IF pg_try_advisory_xact_lock(
          hashtextextended('workhorse:admission-shard:' || p_queue_name || ':' || v_shard, 0)
        ) THEN
          v_held := ARRAY[v_shard];
          EXIT;
        END IF;
      END LOOP;
      IF cardinality(v_held) = 0 THEN
        IF NOT p_wait_for_budgets THEN
          v_skipped := true;
          v_short := true;
          v_capped_out := true;
          EXIT;
        END IF;
        PERFORM pg_advisory_xact_lock(
          hashtextextended('workhorse:admission-shard:' || p_queue_name || ':' || v_home, 0)
        );
        v_held := ARRAY[v_home];
      END IF;
    END IF;
    v_now := clock_timestamp();

    IF v_first_round THEN
      WITH oldest_key_buckets AS MATERIALIZED (
        SELECT bucket.bucket_key, bucket.tokens, bucket.refilled_at
          FROM workhorse.rate_limit_bucket bucket
         WHERE bucket.queue_name = p_queue_name AND bucket.bucket_scope = 'key'
         ORDER BY bucket.refilled_at, bucket.bucket_key
         FOR UPDATE SKIP LOCKED
         LIMIT 100
      ), full_key_buckets AS (
        SELECT oldest.bucket_key
          FROM oldest_key_buckets oldest
         WHERE v_rate_policy.per_key_limit IS NULL OR LEAST(
           v_rate_policy.per_key_burst::numeric,
           oldest.tokens + GREATEST(
             0::numeric,
             extract(epoch FROM v_now - oldest.refilled_at) * 1000
           ) * v_rate_policy.per_key_limit::numeric / v_rate_policy.per_key_interval_ms::numeric
         ) >= v_rate_policy.per_key_burst
      )
      DELETE FROM workhorse.rate_limit_bucket bucket
       USING full_key_buckets refilled
       WHERE bucket.queue_name = p_queue_name AND bucket.bucket_scope = 'key'
         AND bucket.bucket_key = refilled.bucket_key;
    END IF;
    v_first_round := false;

    -- Read every shard's room and refilled tokens. A shard's room is its share of max_active less
    -- its unexpired active leases, and a null value means no rule limits it. The held room adds the
    -- overdraft of every shard this claim does not hold. When the held shards cannot cover what the
    -- whole queue could start, borrow the shards that have capacity and are free now, then read again.
    -- A queue with no shards has no queue-wide rule, so its room stays null.
    v_room := NULL;
    v_short := false;
    FOR v_index IN 1..2 LOOP
      EXIT WHEN v_shards = 0;
      WITH shard AS (
        SELECT slot.shard,
               CASE WHEN v_policy.queue_name IS NOT NULL THEN
                 workhorse.admission_share_v1(v_policy.max_active, v_shards, slot.shard)
                   - COALESCE(active.leases, 0)
               END AS room,
               CASE WHEN v_rate_policy.queue_name IS NOT NULL THEN LEAST(
                 workhorse.admission_share_v1(v_rate_policy.rate_burst, v_shards, slot.shard)::numeric,
                 COALESCE(
                   stored.tokens + GREATEST(
                     0::numeric,
                     extract(epoch FROM v_now - stored.refilled_at) * 1000
                   ) * v_rate_policy.rate_limit::numeric
                     * workhorse.admission_share_v1(v_rate_policy.rate_burst, v_shards, slot.shard)
                     / (v_rate_policy.rate_interval_ms::numeric * v_rate_policy.rate_burst),
                   workhorse.admission_share_v1(v_rate_policy.rate_burst, v_shards, slot.shard)::numeric
                 )
               ) END AS tokens,
               slot.shard = ANY(v_held) AS held
          FROM generate_series(0, v_shards - 1) AS slot(shard)
          LEFT JOIN (
            SELECT COALESCE(active.admission_shard, 0) % v_shards AS shard,
                   count(*)::integer AS leases
              FROM workhorse.task_runtime active
             WHERE active.state = 'active' AND active.queue_name = p_queue_name
               AND active.expires_at > v_now
             GROUP BY 1
          ) active ON active.shard = slot.shard
          LEFT JOIN workhorse.admission_shard stored
            ON stored.queue_name = p_queue_name AND stored.shard = slot.shard
      )
      SELECT array_agg(shard.room ORDER BY shard.shard),
             array_agg(shard.tokens ORDER BY shard.shard),
             -- GREATEST and LEAST skip a null, so a queue with no concurrency policy tests for it.
             CASE WHEN v_policy.queue_name IS NOT NULL THEN LEAST(
               sum(GREATEST(shard.room, 0)) FILTER (WHERE shard.held),
               sum(shard.room) FILTER (WHERE shard.held)
                 + COALESCE(sum(LEAST(shard.room, 0)) FILTER (WHERE NOT shard.held), 0)
             ) END::integer,
             floor(sum(shard.tokens) FILTER (WHERE shard.held))::integer,
             sum(shard.room)::integer,
             floor(sum(shard.tokens))::integer
        INTO v_shard_room, v_shard_tokens, v_conc_room, v_rate_room, v_all_room, v_all_tokens
        FROM shard;
      v_room := LEAST(v_conc_room, v_rate_room);
      v_want := LEAST(p_limit - v_total, v_all_room, v_all_tokens);
      v_short := v_room < v_want;
      EXIT WHEN v_index = 2 OR NOT v_short OR cardinality(v_held) = v_shards;
      v_gain_room := 0;
      v_gain_tokens := 0;
      FOR v_offset IN 0..v_shards - 1 LOOP
        v_shard := (v_home + v_offset) % v_shards;
        CONTINUE WHEN v_shard = ANY(v_held)
          OR NOT (
            (v_conc_room IS NOT NULL AND v_conc_room + v_gain_room < v_want
              AND COALESCE(v_shard_room[v_shard + 1], 0) > 0)
            OR (v_rate_room IS NOT NULL AND v_rate_room + v_gain_tokens < v_want
              AND COALESCE(v_shard_tokens[v_shard + 1], 0) > 0)
          );
        IF pg_try_advisory_xact_lock(
          hashtextextended('workhorse:admission-shard:' || p_queue_name || ':' || v_shard, 0)
        ) THEN
          v_held := v_held || v_shard;
          v_gain_room := v_gain_room + GREATEST(COALESCE(v_shard_room[v_shard + 1], 0), 0);
          v_gain_tokens := v_gain_tokens + GREATEST(COALESCE(v_shard_tokens[v_shard + 1], 0), 0);
          EXIT WHEN (v_conc_room IS NULL OR v_conc_room + v_gain_room >= v_want)
            AND (v_rate_room IS NULL OR v_rate_room + v_gain_tokens >= v_want);
        ELSE
          v_skipped := true;
        END IF;
      END LOOP;
    END LOOP;

    v_take := p_limit - v_total;
    v_queue_capped := false;
    IF v_room <= v_take THEN v_take := v_room; v_queue_capped := true; END IF;
    IF v_take <= 0 THEN
      v_capped_out := true;
      EXIT;
    END IF;

    v_direct := v_policy.max_active_per_key IS NULL AND v_rate_policy.per_key_limit IS NULL
      AND cardinality(v_budget_names) = 0;
    IF v_direct AND p_task_types IS NULL THEN
      -- No per-key rule and no budget lock, so no rule passes over a row, and the first ready rows
      -- this claim can lock are the rows it takes. As in claim_one_v1, a row that names a budget
      -- holds the line, and the rows after it stay ready.
      SELECT array_agg(line.task_id ORDER BY line.priority DESC, line.sequence, line.task_id)
        INTO v_picked
        FROM (
          SELECT locked.task_id, locked.priority, locked.sequence,
                 bool_or(locked.budget_name IS NOT NULL) OVER (
                   ORDER BY locked.priority DESC, locked.sequence, locked.task_id
                 ) AS reached_budget
            FROM (
              SELECT runtime.task_id, runtime.budget_name, runtime.priority, runtime.sequence
                FROM workhorse.task_runtime runtime
                JOIN workhorse.task task ON task.id = runtime.task_id
               WHERE runtime.state = 'ready' AND runtime.queue_name = p_queue_name
                 AND (runtime.deadline_at IS NULL OR runtime.deadline_at > v_now)
                 AND (task.execution_timeout_ms IS NULL
                   OR runtime.execution_used_ms < task.execution_timeout_ms)
                 AND NOT EXISTS (
                   SELECT 1 FROM workhorse.queue_control control
                    WHERE control.queue_name = p_queue_name AND control.paused
                 )
               ORDER BY runtime.priority DESC, runtime.sequence, runtime.task_id
               FOR NO KEY UPDATE OF runtime SKIP LOCKED
               LIMIT v_take
            ) locked
        ) line
       WHERE NOT line.reached_budget;
    ELSIF v_direct THEN
      -- The direct round with a filter. It reads the first 1,000 ready rows without a lock, also
      -- the rows whose deadline or execution budget is over, keeps the other rows whose type the
      -- filter names, and locks the first of them that it can lock. A row
      -- that the filter skips gets no lock and holds no line. A row that names a budget holds the
      -- line, as above.
      SELECT array_agg(line.task_id ORDER BY line.priority DESC, line.sequence, line.task_id)
        INTO v_picked
        FROM (
          SELECT locked.task_id, locked.priority, locked.sequence,
                 bool_or(locked.budget_name IS NOT NULL) OVER (
                   ORDER BY locked.priority DESC, locked.sequence, locked.task_id
                 ) AS reached_budget
            FROM (
              SELECT runtime.task_id, runtime.budget_name, head.priority, head.sequence
                FROM (
                  SELECT ready.task_id, ready.priority, ready.sequence, ready.deadline_at,
                         ready.execution_used_ms, task.task_type, task.execution_timeout_ms
                    FROM workhorse.task_runtime ready
                    JOIN workhorse.task task ON task.id = ready.task_id
                   WHERE ready.state = 'ready' AND ready.queue_name = p_queue_name
                     AND NOT EXISTS (
                       SELECT 1 FROM workhorse.queue_control control
                        WHERE control.queue_name = p_queue_name AND control.paused
                     )
                   ORDER BY ready.priority DESC, ready.sequence, ready.task_id
                   LIMIT 1000
                ) head
                JOIN workhorse.task_runtime runtime ON runtime.task_id = head.task_id
               WHERE head.task_type = ANY (p_task_types)
                 AND (head.deadline_at IS NULL OR head.deadline_at > v_now)
                 AND (head.execution_timeout_ms IS NULL
                   OR head.execution_used_ms < head.execution_timeout_ms)
                 AND runtime.state = 'ready'
               ORDER BY head.priority DESC, head.sequence, head.task_id
               FOR NO KEY UPDATE OF runtime SKIP LOCKED
               LIMIT v_take
            ) locked
        ) line
       WHERE NOT line.reached_budget;
    ELSE
      -- The window reads without locking, and only the admitted rows are locked (SM-801). A null
      -- room means no rule limits that key or budget. The window holds the first 100 ready rows
      -- that the filter names among the first v_head ready rows. Without a filter, v_head is 100,
      -- and the window is the first 100 ready rows whose deadline and execution budget allow a
      -- start. With a filter, the head counts every ready row, also one whose deadline or
      -- execution budget is over, so the read stays at 1,000 rows. The window then drops such a
      -- row. A row that the filter skips gets no key rank and
      -- no budget rank, so it changes no admission count.
      WITH RECURSIVE ready_head AS MATERIALIZED (
        SELECT runtime.task_id, runtime.concurrency_key, runtime.budget_name, runtime.budget_cost,
               runtime.priority,
               runtime.sequence, task.task_type, runtime.deadline_at, runtime.execution_used_ms,
               task.execution_timeout_ms
          FROM workhorse.task_runtime runtime
          JOIN workhorse.task task ON task.id = runtime.task_id
         WHERE runtime.state = 'ready' AND runtime.queue_name = p_queue_name
           AND (p_task_types IS NOT NULL OR (
             (runtime.deadline_at IS NULL OR runtime.deadline_at > v_now)
             AND (task.execution_timeout_ms IS NULL
               OR runtime.execution_used_ms < task.execution_timeout_ms)
           ))
           AND NOT EXISTS (
             SELECT 1 FROM workhorse.queue_control control
              WHERE control.queue_name = p_queue_name AND control.paused
           )
         ORDER BY runtime.priority DESC, runtime.sequence, runtime.task_id
         LIMIT v_head
      ), ready_window AS MATERIALIZED (
        SELECT head.task_id, head.concurrency_key, head.budget_name, head.budget_cost,
               head.priority, head.sequence
          FROM ready_head head
         WHERE p_task_types IS NULL OR (
           head.task_type = ANY (p_task_types)
           AND (head.deadline_at IS NULL OR head.deadline_at > v_now)
           AND (head.execution_timeout_ms IS NULL
             OR head.execution_used_ms < head.execution_timeout_ms)
         )
         ORDER BY head.priority DESC, head.sequence, head.task_id
         LIMIT 100
      ), key_room AS (
        SELECT keys.concurrency_key, LEAST(
          CASE WHEN v_policy.max_active_per_key IS NOT NULL THEN
            v_policy.max_active_per_key - (
              SELECT count(*)::integer
                FROM workhorse.task_runtime active
               WHERE active.state = 'active'
                 AND active.queue_name = p_queue_name
                 AND active.concurrency_key = keys.concurrency_key
                 AND active.expires_at > v_now
            )
          END,
          CASE WHEN v_rate_policy.per_key_limit IS NOT NULL THEN floor(LEAST(
            v_rate_policy.per_key_burst::numeric,
            COALESCE(
              bucket.tokens + GREATEST(
                0::numeric,
                extract(epoch FROM v_now - bucket.refilled_at) * 1000
              ) * v_rate_policy.per_key_limit::numeric / v_rate_policy.per_key_interval_ms::numeric,
              v_rate_policy.per_key_burst::numeric
            )
          ))::integer END
        ) AS room
          FROM (
            SELECT DISTINCT ready.concurrency_key FROM ready_window ready
             WHERE ready.concurrency_key IS NOT NULL
          ) keys
          LEFT JOIN workhorse.rate_limit_bucket bucket
            ON bucket.queue_name = p_queue_name AND bucket.bucket_scope = 'key'
           AND bucket.bucket_key = keys.concurrency_key
      ), budget_room AS (
        -- A budget this claim never locked has no room, whether or not it exists.
        SELECT names.budget_name, CASE
          WHEN NOT (names.budget_name = ANY(v_budget_names))
            OR names.budget_name = ANY(v_waiting_budgets) THEN 0
          WHEN budget.max_active IS NOT NULL THEN
            budget.max_active - (
              SELECT count(*)::integer
                FROM workhorse.task_runtime active
               WHERE active.state = 'active'
                 AND active.budget_name = names.budget_name
                 AND active.expires_at > v_now
            )
        END AS room, budget.rate_burst,
        CASE WHEN budget.rate_limit IS NOT NULL THEN floor(LEAST(
              budget.rate_burst::numeric,
              COALESCE(
                bucket.tokens + GREATEST(
                  0::numeric,
                  extract(epoch FROM v_now - bucket.refilled_at) * 1000
                ) * budget.rate_limit::numeric / budget.rate_interval_ms::numeric,
                budget.rate_burst::numeric
              )
            ))::integer END AS tokens
          FROM (
            SELECT DISTINCT ready.budget_name FROM ready_window ready
             WHERE ready.budget_name IS NOT NULL
          ) names
          LEFT JOIN workhorse.budget budget ON budget.budget_name = names.budget_name
          LEFT JOIN workhorse.budget_bucket bucket ON bucket.budget_name = names.budget_name
      ), eligible AS (
        SELECT ready.*, key_room.room AS key_room, budget_room.room AS budget_room,
               budget_room.tokens, COALESCE(ready.budget_cost > budget_room.tokens, false) AS waits,
               row_number() OVER (
                 PARTITION BY ready.concurrency_key
                 ORDER BY ready.priority DESC, ready.sequence, ready.task_id
               ) AS key_rank
          FROM ready_window ready
          LEFT JOIN key_room ON key_room.concurrency_key = ready.concurrency_key
          LEFT JOIN budget_room ON budget_room.budget_name = ready.budget_name
         WHERE COALESCE(key_room.room, 1) >= 1 AND COALESCE(budget_room.room, 1) >= 1
           AND COALESCE(budget_room.tokens, 1) >= 1
           AND (budget_room.rate_burst IS NULL
             OR COALESCE(ready.budget_cost, 1) <= budget_room.rate_burst)
      ), candidates AS MATERIALIZED (
        SELECT eligible.task_id, eligible.concurrency_key, eligible.key_room,
               eligible.budget_name, eligible.waits, row_number() OVER (
                 ORDER BY eligible.priority DESC, eligible.sequence, eligible.task_id
               ) AS position
          FROM eligible
         WHERE (v_policy.max_active_per_key IS NOT NULL OR v_rate_policy.per_key_limit IS NOT NULL)
           AND EXISTS (SELECT 1 FROM eligible shortage WHERE shortage.waits)
      ), key_order(position, task_id, used_keys, waiting_budgets, admitted) AS (
        SELECT 0::bigint, NULL::uuid, '{}'::text[], '{}'::text[], false
        UNION ALL
        SELECT candidate.position, candidate.task_id,
               CASE WHEN room.available AND NOT candidate.waits AND candidate.key_room IS NOT NULL
                 THEN prior.used_keys || candidate.concurrency_key ELSE prior.used_keys END,
               CASE WHEN room.available AND candidate.waits
                 THEN prior.waiting_budgets || candidate.budget_name ELSE prior.waiting_budgets END,
               room.available AND NOT candidate.waits
          FROM key_order prior
          JOIN candidates candidate ON candidate.position = prior.position + 1
          CROSS JOIN LATERAL (
            SELECT (candidate.budget_name IS NULL
                    OR NOT (candidate.budget_name = ANY(prior.waiting_budgets)))
               AND (candidate.key_room IS NULL OR candidate.key_room >
                    cardinality(array_positions(prior.used_keys, candidate.concurrency_key))) AS available
          ) room
      ), ranked AS (
        SELECT eligible.*,
               row_number() OVER budget_order AS budget_rank,
               sum(COALESCE(eligible.budget_cost, 1)) OVER budget_order AS token_cost
          FROM eligible
          LEFT JOIN key_order ON key_order.task_id = eligible.task_id
         WHERE COALESCE(key_order.admitted,
                        eligible.key_room IS NULL OR eligible.key_rank <= eligible.key_room)
        WINDOW budget_order AS (
          PARTITION BY eligible.budget_name
          ORDER BY eligible.priority DESC, eligible.sequence, eligible.task_id
          ROWS UNBOUNDED PRECEDING
        )
      ), fits AS MATERIALIZED (
        SELECT ranked.* FROM ranked
         WHERE (ranked.budget_room IS NULL OR ranked.budget_rank <= ranked.budget_room)
           AND (ranked.tokens IS NULL OR ranked.token_cost <= ranked.tokens)
      ), picked AS (
        SELECT runtime.task_id, fits.priority, fits.sequence
          FROM fits
          JOIN workhorse.task_runtime runtime ON runtime.task_id = fits.task_id
         WHERE runtime.state = 'ready'
           AND runtime.queue_name = p_queue_name
           AND runtime.budget_name IS NOT DISTINCT FROM fits.budget_name
           AND runtime.budget_cost IS NOT DISTINCT FROM fits.budget_cost
           AND runtime.concurrency_key IS NOT DISTINCT FROM fits.concurrency_key
         ORDER BY fits.priority DESC, fits.sequence, fits.task_id
         FOR NO KEY UPDATE OF runtime SKIP LOCKED
         LIMIT v_take
      )
      SELECT (SELECT array_agg(picked.task_id ORDER BY picked.priority DESC, picked.sequence,
                               picked.task_id)
                FROM picked),
             (SELECT count(*)::integer FROM ready_window),
             (SELECT COALESCE(bool_or(eligible.key_room IS NOT NULL
                                      AND (eligible.budget_room IS NOT NULL
                                        OR eligible.tokens IS NOT NULL)), false)
                FROM eligible),
             (SELECT count(*)::integer FROM fits),
             (SELECT count(*)::integer FROM ready_head),
             v_waiting_budgets || (SELECT waiting_budgets FROM key_order ORDER BY position DESC LIMIT 1)
        INTO v_picked, v_window, v_mixed, v_fit, v_scanned, v_waiting_budgets;
    END IF;
    v_claimed := COALESCE(cardinality(v_picked), 0);
    EXIT WHEN v_claimed = 0;

    -- Spread the picked rows over the held shards' room. A queue with no concurrency policy puts
    -- them all on the first held shard, because only the rate bucket limits it.
    v_slots := '{}';
    v_left := v_claimed;
    FOREACH v_shard IN ARRAY v_held LOOP
      EXIT WHEN v_left = 0;
      v_part := CASE WHEN v_policy.queue_name IS NULL THEN v_left
        ELSE LEAST(v_left, GREATEST(v_shard_room[v_shard + 1], 0)) END;
      CONTINUE WHEN v_part = 0;
      v_slots := v_slots || array_fill(v_shard, ARRAY[v_part]);
      v_left := v_left - v_part;
    END LOOP;

    SELECT array_agg(fence ORDER BY fence) INTO v_fences
      FROM (
        SELECT nextval('workhorse.fence_token_seq') AS fence
          FROM generate_series(1, v_claimed)
      ) allocated;
    -- The lease starts from a clock sample taken after the row locks of this round. A locked row
    -- can make the pick wait for the update chain of a concurrent transaction, and a lease from
    -- the sample before that wait could already be over when the worker gets the task. Admission
    -- and the shard charge keep v_now, because the shard tokens were counted at that instant. The
    -- key and budget buckets refill from their stored rows, so they charge at the lease instant.
    -- The foreign key check of the claim event takes a key-share lock on each task row, and that
    -- lock can wait. The claim takes the same lock before the sample, in identity order, so the
    -- check later finds it held and writes nothing more. The key bucket charge below can still
    -- wait after the sample.
    PERFORM 1 FROM workhorse.task task
     WHERE task.id = ANY(v_picked)
     ORDER BY task.id
     FOR KEY SHARE;
    v_lease_at := clock_timestamp();
    v_expires := v_lease_at + make_interval(secs => p_lease_ms::double precision / 1000.0);
    WITH activated AS (
      UPDATE workhorse.task_runtime runtime
         SET state = 'active', fence_token = v_fences[array_position(v_picked, runtime.task_id)],
             worker_id = p_worker_id,
             acquired_at = v_lease_at, heartbeat_at = v_lease_at, expires_at = v_expires,
             ready_at = NULL, sequence = NULL, wait_name = NULL,
             attempt_started_at = COALESCE(runtime.attempt_started_at, v_lease_at),
             attempt_timeout_at = CASE
               WHEN task.execution_timeout_ms IS NULL THEN NULL
               ELSE v_lease_at + make_interval(secs =>
                 (task.execution_timeout_ms - runtime.execution_used_ms)::double precision / 1000.0)
             END,
             error = NULL, updated_at = v_lease_at,
             admission_shard = v_slots[array_position(v_picked, runtime.task_id)]
        FROM workhorse.task task
       WHERE runtime.task_id = ANY(v_picked) AND runtime.state = 'ready'
         AND task.id = runtime.task_id
         AND (runtime.deadline_at IS NULL OR runtime.deadline_at > v_now)
      RETURNING runtime.task_id, runtime.current_attempt, runtime.fence_token,
                runtime.concurrency_key, runtime.budget_name, runtime.budget_cost
    ), events AS (
      INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
      SELECT activated.task_id, activated.current_attempt, 'claimed',
             jsonb_build_object(
               'worker_id', p_worker_id, 'fence_token', activated.fence_token::text,
               'expires_at', v_expires
             )
        FROM activated
       ORDER BY activated.fence_token
    )
    SELECT array_agg(activated.task_id ORDER BY activated.fence_token),
           array_agg(activated.concurrency_key ORDER BY activated.fence_token),
           array_agg(activated.budget_name ORDER BY activated.fence_token),
           array_agg(activated.budget_cost ORDER BY activated.fence_token)
      INTO v_ids, v_keys, v_budgets, v_budget_costs
      FROM activated;
    v_claimed := COALESCE(cardinality(v_ids), 0);

    -- Charge each bucket once for the starts this round admitted. The queue charge falls on the
    -- held shards in order, and each shard gives at most the tokens it holds. A missing bucket
    -- starts full, as in rate_limit_bucket_v1 and budget_bucket_v1, and refill never runs from a
    -- clock ahead of this claim.
    IF v_claimed > 0 AND v_rate_policy.queue_name IS NOT NULL THEN
      v_rest := v_claimed;
      v_charged := '{}';
      v_charges := '{}';
      FOREACH v_shard IN ARRAY v_held LOOP
        EXIT WHEN v_rest <= 0;
        v_charge := LEAST(v_shard_tokens[v_shard + 1], v_rest);
        CONTINUE WHEN v_charge <= 0;
        v_charged := v_charged || v_shard;
        v_charges := v_charges || (v_shard_tokens[v_shard + 1] - v_charge);
        v_rest := v_rest - v_charge;
      END LOOP;
      INSERT INTO workhorse.admission_shard AS shard_row(queue_name, shard, tokens, refilled_at)
      SELECT p_queue_name, charged.shard, charged.tokens, v_now
        FROM unnest(v_charged, v_charges) AS charged(shard, tokens)
      ON CONFLICT (queue_name, shard) DO UPDATE
         SET tokens = EXCLUDED.tokens,
             refilled_at = GREATEST(v_now, shard_row.refilled_at);
    END IF;
    IF v_claimed > 0 AND v_rate_policy.per_key_limit IS NOT NULL THEN
      INSERT INTO workhorse.rate_limit_bucket(
        queue_name, bucket_scope, bucket_key, tokens, refilled_at
      )
      SELECT DISTINCT p_queue_name, 'key', claimed.bucket_key, v_rate_policy.per_key_burst, v_lease_at
        FROM unnest(v_keys) AS claimed(bucket_key)
       WHERE claimed.bucket_key IS NOT NULL
      ON CONFLICT DO NOTHING;
      UPDATE workhorse.rate_limit_bucket bucket
         SET tokens = LEAST(
               v_rate_policy.per_key_burst::numeric,
               bucket.tokens + GREATEST(
                 0::numeric,
                 extract(epoch FROM v_lease_at - bucket.refilled_at) * 1000
               ) * v_rate_policy.per_key_limit::numeric / v_rate_policy.per_key_interval_ms::numeric
             ) - started.starts,
             refilled_at = GREATEST(v_lease_at, bucket.refilled_at)
        FROM (
          SELECT claimed.bucket_key, count(*)::integer AS starts
            FROM unnest(v_keys) AS claimed(bucket_key)
           WHERE claimed.bucket_key IS NOT NULL
           GROUP BY claimed.bucket_key
        ) started
       WHERE bucket.queue_name = p_queue_name AND bucket.bucket_scope = 'key'
         AND bucket.bucket_key = started.bucket_key;
    END IF;
    IF v_claimed > 0 AND EXISTS (
      SELECT 1 FROM unnest(v_budgets) AS claimed(budget_name) WHERE claimed.budget_name IS NOT NULL
    ) THEN
      INSERT INTO workhorse.budget_bucket(budget_name, tokens, refilled_at)
      SELECT budget.budget_name, budget.rate_burst, v_lease_at
        FROM workhorse.budget budget
       WHERE budget.rate_limit IS NOT NULL AND budget.budget_name = ANY(v_budgets)
      ON CONFLICT DO NOTHING;
      UPDATE workhorse.budget_bucket bucket
         SET tokens = LEAST(
               budget.rate_burst::numeric,
               bucket.tokens + GREATEST(
                 0::numeric,
                 extract(epoch FROM v_lease_at - bucket.refilled_at) * 1000
               ) * budget.rate_limit::numeric / budget.rate_interval_ms::numeric
             ) - started.cost,
             refilled_at = GREATEST(v_lease_at, bucket.refilled_at)
        FROM workhorse.budget budget, (
          SELECT claimed.budget_name, sum(COALESCE(claimed.budget_cost, 1)) AS cost
            FROM unnest(v_budgets, v_budget_costs) AS claimed(budget_name, budget_cost)
           WHERE claimed.budget_name IS NOT NULL
           GROUP BY claimed.budget_name
        ) started
       WHERE budget.budget_name = started.budget_name AND budget.rate_limit IS NOT NULL
         AND bucket.budget_name = started.budget_name;
    END IF;

    RETURN QUERY
      SELECT task.id, task.task_type, task.priority, task.payload, task.contract_version,
             task.result_max_bytes,
             cardinality(task.payload_redact_keys) > 0 OR cardinality(task.result_redact_keys) > 0,
             task.trace_context,
             runtime.current_attempt, task.max_attempts,
             task.retry_policy, task.deadline_at, task.execution_timeout_ms,
             runtime.attempt_timeout_at, runtime.fence_token, runtime.expires_at
        FROM unnest(v_ids) WITH ORDINALITY AS claimed(task_id, ordinality)
        JOIN workhorse.task task ON task.id = claimed.task_id
        JOIN workhorse.task_runtime runtime ON runtime.task_id = claimed.task_id
       ORDER BY claimed.ordinality;
    v_total := v_total + v_claimed;
    v_capped_out := v_queue_capped AND v_claimed >= v_take;
    -- A round stops the batch when it fills the limit or the held room. A direct round always stops
    -- it, because a short one found no further row it could take. A window round also stops the
    -- batch when its window held every ready row that the filter names, no row had both a limited
    -- key and a limited budget, and it activated every row that fit. The window held every such
    -- row only when it is not full and the head that it came from held every ready row.
    EXIT WHEN v_direct OR v_total >= p_limit OR v_capped_out
      OR (v_window < 100 AND v_scanned < v_head AND NOT v_mixed AND v_claimed >= v_fit);
  END LOOP;
  -- Capacity this claim could not reach sat in a shard another claim held. Wake a worker for it,
  -- so a queue never waits with room for longer than one claim round.
  IF v_skipped AND v_short AND v_capped_out THEN
    PERFORM pg_notify('workhorse_tasks', p_queue_name);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.claim_one_v1(
  p_queue_name text,
  p_worker_id text,
  p_lease_ms integer,
  p_wait_for_budgets boolean
) RETURNS TABLE (
  task_id uuid, task_type text, priority integer, payload jsonb, contract_version text, result_max_bytes integer,
  redact_error_details boolean,
  trace_context jsonb,
  attempt integer, max_attempts integer,
  retry_policy jsonb, deadline_at timestamptz, execution_timeout_ms bigint,
  attempt_timeout_at timestamptz, fence_token bigint, lease_expires_at timestamptz
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_control workhorse.queue_control%ROWTYPE;
BEGIN
  IF p_worker_id IS NULL OR p_worker_id = '' THEN RAISE EXCEPTION 'worker_id must not be empty'; END IF;
  IF p_lease_ms IS NULL OR p_lease_ms NOT BETWEEN 100 AND 86400000 THEN
    RAISE EXCEPTION 'lease_ms must be between 100 and 86400000';
  END IF;
  -- Admission counts active leases after it takes its locks, and only a statement snapshot taken
  -- after those locks sees every committed lease. PostgreSQL runs read uncommitted as read committed.
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING
      ERRCODE = '0A000',
      MESSAGE = format(
        'Workhorse claims require read committed isolation, not %s',
        current_setting('transaction_isolation')
      );
  END IF;
  SELECT * INTO v_control FROM workhorse.queue_control control
   WHERE control.queue_name = p_queue_name;
  IF FOUND AND v_control.tier = 'fast' THEN
    IF NOT v_control.paused THEN
      RETURN QUERY SELECT * FROM workhorse.fast_claim_v1(
        p_queue_name, p_worker_id, 1, p_lease_ms, v_control.record_claims
      );
    END IF;
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM workhorse.claim_policy_batch_v1(
    p_queue_name, p_worker_id, 1, p_lease_ms, p_wait_for_budgets
  );
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.child_budget_identity_internal_v1(p_request jsonb)
RETURNS jsonb
LANGUAGE sql IMMUTABLE PARALLEL SAFE
AS $$
  SELECT CASE WHEN p_request->'budgetCost' IN ('null'::jsonb, '1'::jsonb)
              THEN p_request - 'budgetCost' ELSE p_request END;
$$;

CREATE OR REPLACE FUNCTION workhorse.create_single_child_v1(
  p_parent_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_child_name text,
  p_request jsonb
) RETURNS TABLE (
  status text,
  child_task_id uuid,
  child_type text,
  created_at timestamptz,
  joined_at timestamptz,
  result jsonb
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_edge workhorse.task_child%ROWTYPE;
  v_enqueue record;
  v_outcome workhorse.task_outcome%ROWTYPE;
  v_now timestamptz;
BEGIN
  IF p_child_name IS NULL OR p_child_name = '' OR char_length(p_child_name) > 200 THEN
    RAISE EXCEPTION 'child_name must contain between 1 and 200 characters';
  END IF;
  IF p_request IS NULL OR jsonb_typeof(p_request) <> 'object' THEN
    RAISE EXCEPTION 'child request must be a JSON object';
  END IF;
  IF p_request ?| ARRAY['idempotency', 'debounce', 'throttle']
     OR COALESCE(p_request->'prerequisiteTaskId', 'null'::jsonb) <> 'null'::jsonb
     OR COALESCE(p_request->'dependencies', 'null'::jsonb) <> 'null'::jsonb THEN
    RAISE EXCEPTION 'child tasks cannot use coalescing or dependency enqueue options';
  END IF;

  SELECT * INTO v_runtime
    FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_parent_task_id
     AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id
     AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  v_now := clock_timestamp();
  IF NOT FOUND OR v_runtime.expires_at <= v_now
     OR (v_runtime.deadline_at IS NOT NULL AND v_runtime.deadline_at <= v_now)
     OR (v_runtime.attempt_timeout_at IS NOT NULL AND v_runtime.attempt_timeout_at <= v_now)
     OR v_runtime.cancel_requested_at IS NOT NULL THEN
    RETURN QUERY VALUES (
      'stale'::text, NULL::uuid, NULL::text, NULL::timestamptz,
      NULL::timestamptz, NULL::jsonb
    );
    RETURN;
  END IF;

  SELECT * INTO v_edge
    FROM workhorse.task_child edge
   WHERE edge.parent_task_id = p_parent_task_id
   FOR UPDATE;
  IF FOUND THEN
    IF v_edge.child_name <> p_child_name THEN
      RETURN QUERY VALUES (
        'limit_exceeded'::text, v_edge.child_task_id,
        (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
        v_edge.created_at, v_edge.joined_at, NULL::jsonb
      );
      RETURN;
    END IF;
    IF workhorse.child_budget_identity_internal_v1(v_edge.request_fingerprint)
       <> workhorse.child_budget_identity_internal_v1(p_request) THEN
      RETURN QUERY VALUES (
        'conflict'::text, v_edge.child_task_id,
        (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
        v_edge.created_at, v_edge.joined_at, NULL::jsonb
      );
      RETURN;
    END IF;
    SELECT * INTO v_outcome FROM workhorse.task_outcome outcome
     WHERE outcome.task_id = v_edge.child_task_id;
    IF NOT FOUND OR v_outcome.state <> 'succeeded' THEN
      RETURN QUERY VALUES (
        'stale'::text, v_edge.child_task_id,
        (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
        v_edge.created_at, v_edge.joined_at, NULL::jsonb
      );
      RETURN;
    END IF;
    IF v_edge.joined_at IS NULL THEN
      UPDATE workhorse.task_child edge SET joined_at = v_now
       WHERE edge.parent_task_id = p_parent_task_id
       RETURNING * INTO v_edge;
      INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
        VALUES (
          p_parent_task_id, v_runtime.current_attempt, 'child_joined',
          jsonb_build_object(
            'name', p_child_name,
            'child_task_id', v_edge.child_task_id,
            'fence_token', p_fence_token::text
          )
        );
    END IF;
    RETURN QUERY VALUES (
      'completed'::text, v_edge.child_task_id,
      (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
      v_edge.created_at, v_edge.joined_at, v_outcome.result
    );
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM workhorse.task_child edge WHERE edge.parent_task_id = p_parent_task_id) THEN
    RETURN QUERY VALUES (
      'limit_exceeded'::text, NULL::uuid, NULL::text, NULL::timestamptz,
      NULL::timestamptz, NULL::jsonb
    );
    RETURN;
  END IF;

  -- A fast-tier task never resolves dependents, so it cannot be joined as a child.
  IF cardinality(workhorse.lock_queue_tiers_v1(ARRAY[p_request->>'queue'])) > 0 THEN
    PERFORM workhorse.reject_fast_feature_v1(p_request->>'queue', 'child tasks');
  END IF;

  BEGIN
    SELECT * INTO v_enqueue FROM workhorse.enqueue_many_v1(jsonb_build_array(p_request));
    IF v_enqueue.outcome <> 'accepted' THEN
      RAISE EXCEPTION 'child enqueue must create one new task';
    END IF;
    INSERT INTO workhorse.task_child(
      parent_task_id, child_task_id, child_name, request_fingerprint, created_at
    ) VALUES (
      p_parent_task_id, v_enqueue.task_id, p_child_name, p_request, v_now
    ) RETURNING * INTO v_edge;
    INSERT INTO workhorse.task_dependency(
      dependent_task_id, prerequisite_task_id, on_success, on_failure, on_cancellation, created_at
    ) VALUES (
      p_parent_task_id, v_enqueue.task_id, 'release', 'fail', 'cancel', v_now
    );

    UPDATE workhorse.task_runtime runtime
       SET state = 'blocked', fence_token = 0, ready_at = NULL, sequence = NULL,
           worker_id = NULL, acquired_at = NULL, heartbeat_at = NULL, expires_at = NULL,
           wait_name = NULL, attempt_started_at = NULL,
           execution_used_ms = LEAST(
             31536000000,
             runtime.execution_used_ms + GREATEST(
               0, floor(extract(epoch FROM v_now - runtime.acquired_at) * 1000)::bigint
             )
           ),
           attempt_timeout_at = NULL, error = NULL, updated_at = v_now,
           pending_prerequisites = (
             SELECT count(*)::integer FROM workhorse.task_dependency dependency
              WHERE dependency.dependent_task_id = p_parent_task_id
                AND dependency.released_at IS NULL
           )
     WHERE runtime.task_id = p_parent_task_id
       AND runtime.state = 'active'
       AND runtime.worker_id = p_worker_id
       AND runtime.fence_token = p_fence_token
       AND runtime.expires_at > clock_timestamp()
       AND (runtime.deadline_at IS NULL OR runtime.deadline_at > clock_timestamp())
       AND (runtime.attempt_timeout_at IS NULL OR runtime.attempt_timeout_at > clock_timestamp());
    IF NOT FOUND THEN
      RAISE EXCEPTION USING
        ERRCODE = 'P1004',
        MESSAGE = 'child creation lost the parent lease';
    END IF;

    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
      VALUES (
        p_parent_task_id, v_runtime.current_attempt, 'child_created',
        jsonb_build_object(
          'name', p_child_name,
          'child_task_id', v_edge.child_task_id,
          'fence_token', p_fence_token::text
        )
      );
    INSERT INTO workhorse.task_event(task_id, event_type, details)
      VALUES (
        v_edge.child_task_id, 'parent_linked',
        jsonb_build_object('parent_task_id', p_parent_task_id, 'name', p_child_name)
      );
    -- A child whose deadline had already passed reached its outcome inside the enqueue, before
    -- its edge existed, so that outcome resolved nothing. Resolve the edge now that the parent
    -- is blocked, or the parent waits for an outcome that will never fire again.
    SELECT * INTO v_outcome FROM workhorse.task_outcome outcome
     WHERE outcome.task_id = v_edge.child_task_id;
    IF FOUND THEN
      PERFORM workhorse.resolve_dependents_many_v1(
        ARRAY[v_outcome.task_id], ARRAY[v_outcome.state]
      );
    END IF;
    RETURN QUERY VALUES (
      'created'::text, v_edge.child_task_id, p_request->>'type', v_edge.created_at,
      NULL::timestamptz, NULL::jsonb
    );
  EXCEPTION
    WHEN SQLSTATE 'P1004' THEN
      RETURN QUERY VALUES (
        'stale'::text, NULL::uuid, NULL::text, NULL::timestamptz,
        NULL::timestamptz, NULL::jsonb
      );
  END;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.create_single_child_v2(
  p_parent_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_child_name text,
  p_request jsonb
) RETURNS TABLE (
  status text,
  child_task_id uuid,
  child_type text,
  created_at timestamptz,
  joined_at timestamptz,
  result jsonb,
  stored_child_name text
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_edge workhorse.task_child%ROWTYPE;
  v_enqueue record;
  v_outcome workhorse.task_outcome%ROWTYPE;
  v_now timestamptz;
BEGIN
  IF p_child_name IS NULL OR p_child_name = '' OR char_length(p_child_name) > 200 THEN
    RAISE EXCEPTION 'child_name must contain between 1 and 200 characters';
  END IF;
  IF p_request IS NULL OR jsonb_typeof(p_request) <> 'object' THEN
    RAISE EXCEPTION 'child request must be a JSON object';
  END IF;
  IF p_request ?| ARRAY['idempotency', 'debounce', 'throttle']
     OR COALESCE(p_request->'prerequisiteTaskId', 'null'::jsonb) <> 'null'::jsonb
     OR COALESCE(p_request->'dependencies', 'null'::jsonb) <> 'null'::jsonb THEN
    RAISE EXCEPTION 'child tasks cannot use coalescing or dependency enqueue options';
  END IF;

  SELECT * INTO v_runtime
    FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_parent_task_id
     AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id
     AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  v_now := clock_timestamp();
  IF NOT FOUND OR v_runtime.expires_at <= v_now
     OR (v_runtime.deadline_at IS NOT NULL AND v_runtime.deadline_at <= v_now)
     OR (v_runtime.attempt_timeout_at IS NOT NULL AND v_runtime.attempt_timeout_at <= v_now)
     OR v_runtime.cancel_requested_at IS NOT NULL THEN
    RETURN QUERY VALUES (
      'stale'::text, NULL::uuid, NULL::text, NULL::timestamptz,
      NULL::timestamptz, NULL::jsonb, v_edge.child_name
    );
    RETURN;
  END IF;

  SELECT * INTO v_edge
    FROM workhorse.task_child edge
   WHERE edge.parent_task_id = p_parent_task_id
   FOR UPDATE;
  IF FOUND THEN
    IF v_edge.child_name <> p_child_name THEN
      RETURN QUERY VALUES (
        CASE WHEN v_edge.last_seen_fence_token = p_fence_token
          THEN 'limit_exceeded' ELSE 'conflict' END::text, v_edge.child_task_id,
        (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
        v_edge.created_at, v_edge.joined_at, NULL::jsonb, v_edge.child_name
      );
      RETURN;
    END IF;
    IF workhorse.child_budget_identity_internal_v1(v_edge.request_fingerprint)
       <> workhorse.child_budget_identity_internal_v1(p_request) THEN
      RETURN QUERY VALUES (
        'conflict'::text, v_edge.child_task_id,
        (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
        v_edge.created_at, v_edge.joined_at, NULL::jsonb, v_edge.child_name
      );
      RETURN;
    END IF;
    SELECT * INTO v_outcome FROM workhorse.task_outcome outcome
     WHERE outcome.task_id = v_edge.child_task_id;
    IF NOT FOUND OR v_outcome.state <> 'succeeded' THEN
      RETURN QUERY VALUES (
        'stale'::text, v_edge.child_task_id,
        (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
        v_edge.created_at, v_edge.joined_at, NULL::jsonb, v_edge.child_name
      );
      RETURN;
    END IF;
    -- Record the successful join even if a previous run already joined this child.
    UPDATE workhorse.task_child edge SET last_seen_fence_token = p_fence_token
     WHERE edge.parent_task_id = p_parent_task_id;
    IF v_edge.joined_at IS NULL THEN
      UPDATE workhorse.task_child edge SET joined_at = v_now
       WHERE edge.parent_task_id = p_parent_task_id
       RETURNING * INTO v_edge;
      INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
        VALUES (
          p_parent_task_id, v_runtime.current_attempt, 'child_joined',
          jsonb_build_object(
            'name', p_child_name,
            'child_task_id', v_edge.child_task_id,
            'fence_token', p_fence_token::text
          )
        );
    END IF;
    RETURN QUERY VALUES (
      'completed'::text, v_edge.child_task_id,
      (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
      v_edge.created_at, v_edge.joined_at, v_outcome.result, v_edge.child_name
    );
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM workhorse.task_child edge WHERE edge.parent_task_id = p_parent_task_id) THEN
    RETURN QUERY VALUES (
      'limit_exceeded'::text, NULL::uuid, NULL::text, NULL::timestamptz,
      NULL::timestamptz, NULL::jsonb, v_edge.child_name
    );
    RETURN;
  END IF;

  -- A fast-tier task never resolves dependents, so it cannot be joined as a child.
  IF cardinality(workhorse.lock_queue_tiers_v1(ARRAY[p_request->>'queue'])) > 0 THEN
    PERFORM workhorse.reject_fast_feature_v1(p_request->>'queue', 'child tasks');
  END IF;

  BEGIN
    SELECT * INTO v_enqueue FROM workhorse.enqueue_many_v1(jsonb_build_array(p_request));
    IF v_enqueue.outcome <> 'accepted' THEN
      RAISE EXCEPTION 'child enqueue must create one new task';
    END IF;
    INSERT INTO workhorse.task_child(
      parent_task_id, child_task_id, child_name, request_fingerprint, created_at, last_seen_fence_token
    ) VALUES (
      p_parent_task_id, v_enqueue.task_id, p_child_name, p_request, v_now, p_fence_token
    ) RETURNING * INTO v_edge;
    INSERT INTO workhorse.task_dependency(
      dependent_task_id, prerequisite_task_id, on_success, on_failure, on_cancellation, created_at
    ) VALUES (
      p_parent_task_id, v_enqueue.task_id, 'release', 'fail', 'cancel', v_now
    );

    UPDATE workhorse.task_runtime runtime
       SET state = 'blocked', fence_token = 0, ready_at = NULL, sequence = NULL,
           worker_id = NULL, acquired_at = NULL, heartbeat_at = NULL, expires_at = NULL,
           wait_name = NULL, attempt_started_at = NULL,
           execution_used_ms = LEAST(
             31536000000,
             runtime.execution_used_ms + GREATEST(
               0, floor(extract(epoch FROM v_now - runtime.acquired_at) * 1000)::bigint
             )
           ),
           attempt_timeout_at = NULL, error = NULL, updated_at = v_now,
           pending_prerequisites = (
             SELECT count(*)::integer FROM workhorse.task_dependency dependency
              WHERE dependency.dependent_task_id = p_parent_task_id
                AND dependency.released_at IS NULL
           )
     WHERE runtime.task_id = p_parent_task_id
       AND runtime.state = 'active'
       AND runtime.worker_id = p_worker_id
       AND runtime.fence_token = p_fence_token
       AND runtime.expires_at > clock_timestamp()
       AND (runtime.deadline_at IS NULL OR runtime.deadline_at > clock_timestamp())
       AND (runtime.attempt_timeout_at IS NULL OR runtime.attempt_timeout_at > clock_timestamp());
    IF NOT FOUND THEN
      RAISE EXCEPTION USING
        ERRCODE = 'P1004',
        MESSAGE = 'child creation lost the parent lease';
    END IF;

    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
      VALUES (
        p_parent_task_id, v_runtime.current_attempt, 'child_created',
        jsonb_build_object(
          'name', p_child_name,
          'child_task_id', v_edge.child_task_id,
          'fence_token', p_fence_token::text
        )
      );
    INSERT INTO workhorse.task_event(task_id, event_type, details)
      VALUES (
        v_edge.child_task_id, 'parent_linked',
        jsonb_build_object('parent_task_id', p_parent_task_id, 'name', p_child_name)
      );
    -- A child whose deadline had already passed reached its outcome inside the enqueue, before
    -- its edge existed, so that outcome resolved nothing. Resolve the edge now that the parent
    -- is blocked, or the parent waits for an outcome that will never fire again.
    SELECT * INTO v_outcome FROM workhorse.task_outcome outcome
     WHERE outcome.task_id = v_edge.child_task_id;
    IF FOUND THEN
      PERFORM workhorse.resolve_dependents_many_v1(
        ARRAY[v_outcome.task_id], ARRAY[v_outcome.state]
      );
    END IF;
    RETURN QUERY VALUES (
      'created'::text, v_edge.child_task_id, p_request->>'type', v_edge.created_at,
      NULL::timestamptz, NULL::jsonb, v_edge.child_name
    );
  EXCEPTION
    WHEN SQLSTATE 'P1004' THEN
      RETURN QUERY VALUES (
        'stale'::text, NULL::uuid, NULL::text, NULL::timestamptz,
        NULL::timestamptz, NULL::jsonb, v_edge.child_name
      );
  END;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.create_children_v1(
  p_parent_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_children jsonb,
  p_mode text
) RETURNS TABLE (
  status text,
  children jsonb,
  results jsonb,
  result_bytes integer,
  result_limit_bytes integer
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_item record;
  v_enqueue record;
  v_existing_count integer;
  v_result_limit integer;
  v_children jsonb := '[]'::jsonb;
  v_results jsonb := '{}'::jsonb;
  v_result_bytes integer := 2;
  v_now timestamptz;
  v_had_unjoined boolean;
  v_fast_queue text;
BEGIN
  IF p_mode NOT IN ('settled', 'all_success') THEN
    RAISE EXCEPTION 'child join mode must be settled or all_success';
  END IF;
  IF p_children IS NULL OR jsonb_typeof(p_children) <> 'array' THEN
    RAISE EXCEPTION 'children must be a JSON array';
  END IF;
  IF jsonb_array_length(p_children) > 100 THEN
    RETURN QUERY VALUES (
      'limit_exceeded'::text, NULL::jsonb, NULL::jsonb, NULL::integer, NULL::integer
    );
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_children) input(item)
     WHERE jsonb_typeof(item) <> 'object'
       OR jsonb_typeof(item->'name') <> 'string'
       OR item->>'name' = '' OR char_length(item->>'name') > 200
       OR jsonb_typeof(item->'request') <> 'object'
  ) THEN
    RAISE EXCEPTION 'each child requires a valid name and request object';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_children) input(item)
     WHERE (item->'request') ?| ARRAY['idempotency', 'debounce', 'throttle']
        OR COALESCE(item->'request'->'prerequisiteTaskId', 'null'::jsonb) <> 'null'::jsonb
        OR COALESCE(item->'request'->'dependencies', 'null'::jsonb) <> 'null'::jsonb
  ) THEN
    RAISE EXCEPTION 'child tasks cannot use coalescing or dependency enqueue options';
  END IF;
  IF EXISTS (
    SELECT item->>'name' FROM jsonb_array_elements(p_children) input(item)
     GROUP BY item->>'name' HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'child names must be unique';
  END IF;

  SELECT runtime.* INTO v_runtime
    FROM workhorse.task_runtime runtime
    JOIN workhorse.task task ON task.id = runtime.task_id
   WHERE runtime.task_id = p_parent_task_id
     AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id
     AND runtime.fence_token = p_fence_token
   FOR UPDATE OF runtime;
  IF FOUND THEN
    SELECT task.result_max_bytes INTO STRICT v_result_limit
      FROM workhorse.task task WHERE task.id = p_parent_task_id;
  END IF;
  v_now := clock_timestamp();
  IF NOT FOUND OR v_runtime.expires_at <= v_now
     OR (v_runtime.deadline_at IS NOT NULL AND v_runtime.deadline_at <= v_now)
     OR (v_runtime.attempt_timeout_at IS NOT NULL AND v_runtime.attempt_timeout_at <= v_now)
     OR v_runtime.cancel_requested_at IS NOT NULL THEN
    RETURN QUERY VALUES (
      'stale'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit
    );
    RETURN;
  END IF;

  PERFORM 1 FROM workhorse.task_child edge
   WHERE edge.parent_task_id = p_parent_task_id
   ORDER BY edge.child_name FOR UPDATE;
  SELECT count(*)::integer INTO v_existing_count FROM workhorse.task_child edge
   WHERE edge.parent_task_id = p_parent_task_id;

  IF jsonb_array_length(p_children) = 0 THEN
    IF v_existing_count > 0 THEN
      RETURN QUERY VALUES (
        'conflict'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit
      );
    ELSIF 2 > v_result_limit THEN
      RETURN QUERY VALUES (
        'result_too_large'::text, NULL::jsonb, NULL::jsonb, 2, v_result_limit
      );
    ELSE
      RETURN QUERY VALUES ('completed'::text, '[]'::jsonb, '{}'::jsonb, 2, v_result_limit);
    END IF;
    RETURN;
  END IF;

  IF v_existing_count > 0 THEN
    IF v_existing_count <> jsonb_array_length(p_children) OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_children) input(item)
      LEFT JOIN workhorse.task_child edge
        ON edge.parent_task_id = p_parent_task_id AND edge.child_name = item->>'name'
      WHERE edge.child_task_id IS NULL
         OR workhorse.child_budget_identity_internal_v1(edge.request_fingerprint)
           <> workhorse.child_budget_identity_internal_v1(item->'request')
    ) OR EXISTS (
      SELECT 1 FROM workhorse.task_child edge
       WHERE edge.parent_task_id = p_parent_task_id AND NOT edge.created_as_set
    ) OR EXISTS (
      SELECT 1
        FROM workhorse.task_dependency dependency
        JOIN workhorse.task_child edge
          ON edge.parent_task_id = p_parent_task_id
         AND edge.child_task_id = dependency.prerequisite_task_id
       WHERE dependency.dependent_task_id = p_parent_task_id
         AND (
           dependency.on_success <> 'release'
           OR dependency.on_failure <> CASE WHEN p_mode = 'settled' THEN 'release' ELSE 'fail' END
           OR dependency.on_cancellation <> CASE WHEN p_mode = 'settled' THEN 'release' ELSE 'cancel' END
         )
    ) THEN
      RETURN QUERY VALUES (
        'conflict'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit
      );
      RETURN;
    END IF;
    IF EXISTS (
      SELECT 1 FROM workhorse.task_child edge
      LEFT JOIN workhorse.task_outcome outcome ON outcome.task_id = edge.child_task_id
       WHERE edge.parent_task_id = p_parent_task_id
         AND (
           outcome.task_id IS NULL
           OR (p_mode = 'all_success' AND outcome.state <> 'succeeded')
         )
    ) THEN
      RETURN QUERY VALUES (
        'stale'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit
      );
      RETURN;
    END IF;

    SELECT jsonb_object_agg(edge.child_name, joined.value),
           jsonb_agg(jsonb_build_object(
             'childTaskId', edge.child_task_id,
             'name', edge.child_name,
             'type', task.task_type,
             'createdAt', edge.created_at,
             'joinedAt', COALESCE(edge.joined_at, v_now),
             CASE WHEN p_mode = 'all_success' THEN 'result' ELSE 'outcome' END,
             joined.value
           ) ORDER BY input.ordinality),
           bool_or(edge.joined_at IS NULL)
      INTO v_results, v_children, v_had_unjoined
      FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)
      JOIN workhorse.task_child edge
        ON edge.parent_task_id = p_parent_task_id AND edge.child_name = input.item->>'name'
      JOIN workhorse.task task ON task.id = edge.child_task_id
      JOIN workhorse.task_outcome outcome ON outcome.task_id = edge.child_task_id
      CROSS JOIN LATERAL (
        SELECT CASE WHEN p_mode = 'all_success' THEN outcome.result ELSE
          CASE outcome.state
            WHEN 'succeeded' THEN jsonb_build_object(
              'status', 'succeeded', 'result', outcome.result
            )
            WHEN 'failed' THEN jsonb_build_object(
              'status', 'failed', 'error', outcome.error
            )
            WHEN 'canceled' THEN jsonb_build_object(
              'status', 'canceled', 'error', outcome.error
            )
          END
        END AS value
      ) joined;
    v_result_bytes := octet_length(v_results::text);
    IF v_result_bytes > v_result_limit THEN
      RETURN QUERY VALUES (
        'result_too_large'::text, NULL::jsonb, NULL::jsonb, v_result_bytes, v_result_limit
      );
      RETURN;
    END IF;
    IF v_had_unjoined THEN
      UPDATE workhorse.task_child edge SET joined_at = v_now
       WHERE edge.parent_task_id = p_parent_task_id AND edge.joined_at IS NULL;
      INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
        VALUES (
          p_parent_task_id, v_runtime.current_attempt, 'children_joined',
          jsonb_build_object(
            'child_count', v_existing_count,
            'names', (SELECT jsonb_agg(item->>'name' ORDER BY ordinality)
              FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)),
            'fence_token', p_fence_token::text,
            'result_bytes', v_result_bytes
          )
        );
    END IF;
    RETURN QUERY VALUES (
      'completed'::text, v_children, v_results, v_result_bytes, v_result_limit
    );
    RETURN;
  END IF;

  SELECT item->'request'->>'queue' INTO v_fast_queue
    FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)
   WHERE item->'request'->>'queue' = ANY(workhorse.lock_queue_tiers_v1(ARRAY(
           SELECT DISTINCT child->'request'->>'queue'
             FROM jsonb_array_elements(p_children) child
            WHERE COALESCE(child->'request'->>'queue', '') <> '')))
   ORDER BY ordinality
   LIMIT 1;
  IF FOUND THEN
    PERFORM workhorse.reject_fast_feature_v1(v_fast_queue, 'child tasks');
  END IF;

  BEGIN
    FOR v_item IN
      SELECT item, ordinality::integer AS ordinal
        FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)
       ORDER BY ordinality
    LOOP
      SELECT * INTO v_enqueue
        FROM workhorse.enqueue_many_v1(jsonb_build_array(v_item.item->'request'));
      IF v_enqueue.outcome <> 'accepted' THEN
        RAISE EXCEPTION 'child enqueue must create one new task';
      END IF;
      INSERT INTO workhorse.task_child(
        parent_task_id, child_task_id, child_name, request_fingerprint, created_at, created_as_set
      ) VALUES (
        p_parent_task_id, v_enqueue.task_id, v_item.item->>'name', v_item.item->'request', v_now, true
      );
      INSERT INTO workhorse.task_dependency(
        dependent_task_id, prerequisite_task_id, on_success, on_failure, on_cancellation, created_at
      ) VALUES (
        p_parent_task_id, v_enqueue.task_id, 'release',
        CASE WHEN p_mode = 'settled' THEN 'release' ELSE 'fail' END,
        CASE WHEN p_mode = 'settled' THEN 'release' ELSE 'cancel' END,
        v_now
      );
      INSERT INTO workhorse.task_event(task_id, event_type, details)
        VALUES (
          v_enqueue.task_id, 'parent_linked',
          jsonb_build_object('parent_task_id', p_parent_task_id, 'name', v_item.item->>'name')
        );
    END LOOP;

    UPDATE workhorse.task_runtime runtime
       SET state = 'blocked', fence_token = 0, ready_at = NULL, sequence = NULL,
           worker_id = NULL, acquired_at = NULL, heartbeat_at = NULL, expires_at = NULL,
           wait_name = NULL, attempt_started_at = NULL,
           execution_used_ms = LEAST(
             31536000000,
             runtime.execution_used_ms + GREATEST(
               0, floor(extract(epoch FROM v_now - runtime.acquired_at) * 1000)::bigint
             )
           ),
           attempt_timeout_at = NULL, error = NULL, updated_at = v_now,
           pending_prerequisites = (
             SELECT count(*)::integer FROM workhorse.task_dependency dependency
              WHERE dependency.dependent_task_id = p_parent_task_id
                AND dependency.released_at IS NULL
           )
     WHERE runtime.task_id = p_parent_task_id
       AND runtime.state = 'active'
       AND runtime.worker_id = p_worker_id
       AND runtime.fence_token = p_fence_token
       AND runtime.expires_at > clock_timestamp()
       AND (runtime.deadline_at IS NULL OR runtime.deadline_at > clock_timestamp())
       AND (runtime.attempt_timeout_at IS NULL OR runtime.attempt_timeout_at > clock_timestamp());
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'P1004', MESSAGE = 'child creation lost the parent lease';
    END IF;

    SELECT jsonb_agg(jsonb_build_object(
             'childTaskId', edge.child_task_id,
             'name', edge.child_name,
             'type', task.task_type,
             'createdAt', edge.created_at,
             'joinedAt', edge.joined_at
           ) ORDER BY input.ordinality)
      INTO v_children
      FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)
      JOIN workhorse.task_child edge
        ON edge.parent_task_id = p_parent_task_id AND edge.child_name = input.item->>'name'
      JOIN workhorse.task task ON task.id = edge.child_task_id;
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
      VALUES (
        p_parent_task_id, v_runtime.current_attempt, 'children_created',
        jsonb_build_object(
          'child_count', jsonb_array_length(p_children),
          'names', (SELECT jsonb_agg(item->>'name' ORDER BY ordinality)
            FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)),
          'fence_token', p_fence_token::text
        )
      );
    -- A child whose deadline had already passed reached its outcome inside the enqueue, before
    -- its edge existed. Resolve those edges together now that the parent is blocked.
    PERFORM workhorse.resolve_dependents_many_v1(terminal.task_ids, terminal.states)
       FROM (
         SELECT array_agg(outcome.task_id ORDER BY outcome.task_id) AS task_ids,
                array_agg(outcome.state ORDER BY outcome.task_id) AS states
           FROM workhorse.task_child edge
           JOIN workhorse.task_outcome outcome ON outcome.task_id = edge.child_task_id
          WHERE edge.parent_task_id = p_parent_task_id
       ) terminal
      WHERE terminal.task_ids IS NOT NULL;
    RETURN QUERY VALUES (
      'created'::text, v_children, NULL::jsonb, NULL::integer, v_result_limit
    );
  EXCEPTION
    WHEN SQLSTATE 'P1004' THEN
      RETURN QUERY VALUES (
        'stale'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit
      );
  END;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.create_children_v2(
  p_parent_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_children jsonb,
  p_mode text
) RETURNS TABLE (
  status text,
  children jsonb,
  results jsonb,
  result_bytes integer,
  result_limit_bytes integer
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_item record;
  v_enqueue record;
  v_existing_count integer;
  v_result_limit integer;
  v_children jsonb := '[]'::jsonb;
  v_results jsonb := '{}'::jsonb;
  v_result_bytes integer := 2;
  v_now timestamptz;
  v_had_unjoined boolean;
  v_fast_queue text;
  v_same_activation boolean;
  v_same_names boolean;
BEGIN
  IF p_mode NOT IN ('settled', 'all_success') THEN
    RAISE EXCEPTION 'child join mode must be settled or all_success';
  END IF;
  IF p_children IS NULL OR jsonb_typeof(p_children) <> 'array' THEN
    RAISE EXCEPTION 'children must be a JSON array';
  END IF;
  IF jsonb_array_length(p_children) > 100 THEN
    RETURN QUERY VALUES (
      'limit_exceeded'::text, NULL::jsonb, NULL::jsonb, NULL::integer, NULL::integer
    );
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_children) input(item)
     WHERE jsonb_typeof(item) <> 'object'
       OR jsonb_typeof(item->'name') <> 'string'
       OR item->>'name' = '' OR char_length(item->>'name') > 200
       OR jsonb_typeof(item->'request') <> 'object'
  ) THEN
    RAISE EXCEPTION 'each child requires a valid name and request object';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_children) input(item)
     WHERE (item->'request') ?| ARRAY['idempotency', 'debounce', 'throttle']
        OR COALESCE(item->'request'->'prerequisiteTaskId', 'null'::jsonb) <> 'null'::jsonb
        OR COALESCE(item->'request'->'dependencies', 'null'::jsonb) <> 'null'::jsonb
  ) THEN
    RAISE EXCEPTION 'child tasks cannot use coalescing or dependency enqueue options';
  END IF;
  IF EXISTS (
    SELECT item->>'name' FROM jsonb_array_elements(p_children) input(item)
     GROUP BY item->>'name' HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'child names must be unique';
  END IF;

  SELECT runtime.* INTO v_runtime
    FROM workhorse.task_runtime runtime
    JOIN workhorse.task task ON task.id = runtime.task_id
   WHERE runtime.task_id = p_parent_task_id
     AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id
     AND runtime.fence_token = p_fence_token
   FOR UPDATE OF runtime;
  IF FOUND THEN
    SELECT task.result_max_bytes INTO STRICT v_result_limit
      FROM workhorse.task task WHERE task.id = p_parent_task_id;
  END IF;
  v_now := clock_timestamp();
  IF NOT FOUND OR v_runtime.expires_at <= v_now
     OR (v_runtime.deadline_at IS NOT NULL AND v_runtime.deadline_at <= v_now)
     OR (v_runtime.attempt_timeout_at IS NOT NULL AND v_runtime.attempt_timeout_at <= v_now)
     OR v_runtime.cancel_requested_at IS NOT NULL THEN
    RETURN QUERY VALUES (
      'stale'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit
    );
    RETURN;
  END IF;

  PERFORM 1 FROM workhorse.task_child edge
   WHERE edge.parent_task_id = p_parent_task_id
   ORDER BY edge.child_name FOR UPDATE;
  SELECT count(*)::integer, COALESCE(bool_or(edge.last_seen_fence_token = p_fence_token), false)
    INTO v_existing_count, v_same_activation
    FROM workhorse.task_child edge
   WHERE edge.parent_task_id = p_parent_task_id;
  v_same_names := v_existing_count = jsonb_array_length(p_children) AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_children) input(item)
    LEFT JOIN workhorse.task_child edge
      ON edge.parent_task_id = p_parent_task_id AND edge.child_name = item->>'name'
     WHERE edge.child_task_id IS NULL
  );

  IF jsonb_array_length(p_children) = 0 THEN
    IF v_existing_count > 0 THEN
      RETURN QUERY VALUES (
        CASE WHEN v_same_activation AND NOT v_same_names
          THEN 'limit_exceeded' ELSE 'conflict' END::text,
        NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit
      );
    ELSIF 2 > v_result_limit THEN
      RETURN QUERY VALUES (
        'result_too_large'::text, NULL::jsonb, NULL::jsonb, 2, v_result_limit
      );
    ELSE
      RETURN QUERY VALUES ('completed'::text, '[]'::jsonb, '{}'::jsonb, 2, v_result_limit);
    END IF;
    RETURN;
  END IF;

  IF v_existing_count > 0 THEN
    IF v_existing_count <> jsonb_array_length(p_children) OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_children) input(item)
      LEFT JOIN workhorse.task_child edge
        ON edge.parent_task_id = p_parent_task_id AND edge.child_name = item->>'name'
      WHERE edge.child_task_id IS NULL
         OR workhorse.child_budget_identity_internal_v1(edge.request_fingerprint)
           <> workhorse.child_budget_identity_internal_v1(item->'request')
    ) OR EXISTS (
      SELECT 1 FROM workhorse.task_child edge
       WHERE edge.parent_task_id = p_parent_task_id AND NOT edge.created_as_set
    ) OR EXISTS (
      SELECT 1
        FROM workhorse.task_dependency dependency
        JOIN workhorse.task_child edge
          ON edge.parent_task_id = p_parent_task_id
         AND edge.child_task_id = dependency.prerequisite_task_id
       WHERE dependency.dependent_task_id = p_parent_task_id
         AND (
           dependency.on_success <> 'release'
           OR dependency.on_failure <> CASE WHEN p_mode = 'settled' THEN 'release' ELSE 'fail' END
           OR dependency.on_cancellation <> CASE WHEN p_mode = 'settled' THEN 'release' ELSE 'cancel' END
         )
    ) THEN
      RETURN QUERY VALUES (
        CASE WHEN v_same_activation AND NOT v_same_names
          THEN 'limit_exceeded' ELSE 'conflict' END::text,
        NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit
      );
      RETURN;
    END IF;
    IF EXISTS (
      SELECT 1 FROM workhorse.task_child edge
      LEFT JOIN workhorse.task_outcome outcome ON outcome.task_id = edge.child_task_id
       WHERE edge.parent_task_id = p_parent_task_id
         AND (
           outcome.task_id IS NULL
           OR (p_mode = 'all_success' AND outcome.state <> 'succeeded')
         )
    ) THEN
      RETURN QUERY VALUES (
        'stale'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit
      );
      RETURN;
    END IF;

    SELECT jsonb_object_agg(edge.child_name, joined.value),
           jsonb_agg(jsonb_build_object(
             'childTaskId', edge.child_task_id,
             'name', edge.child_name,
             'type', task.task_type,
             'createdAt', edge.created_at,
             'joinedAt', COALESCE(edge.joined_at, v_now),
             CASE WHEN p_mode = 'all_success' THEN 'result' ELSE 'outcome' END,
             joined.value
           ) ORDER BY input.ordinality),
           bool_or(edge.joined_at IS NULL)
      INTO v_results, v_children, v_had_unjoined
      FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)
      JOIN workhorse.task_child edge
        ON edge.parent_task_id = p_parent_task_id AND edge.child_name = input.item->>'name'
      JOIN workhorse.task task ON task.id = edge.child_task_id
      JOIN workhorse.task_outcome outcome ON outcome.task_id = edge.child_task_id
      CROSS JOIN LATERAL (
        SELECT CASE WHEN p_mode = 'all_success' THEN outcome.result ELSE
          CASE outcome.state
            WHEN 'succeeded' THEN jsonb_build_object(
              'status', 'succeeded', 'result', outcome.result
            )
            WHEN 'failed' THEN jsonb_build_object(
              'status', 'failed', 'error', outcome.error
            )
            WHEN 'canceled' THEN jsonb_build_object(
              'status', 'canceled', 'error', outcome.error
            )
          END
        END AS value
      ) joined;
    v_result_bytes := octet_length(v_results::text);
    IF v_result_bytes > v_result_limit THEN
      RETURN QUERY VALUES (
        'result_too_large'::text, NULL::jsonb, NULL::jsonb, v_result_bytes, v_result_limit
      );
      RETURN;
    END IF;
    -- Record the join of this activation even if a previous run already joined the set.
    UPDATE workhorse.task_child edge SET last_seen_fence_token = p_fence_token
     WHERE edge.parent_task_id = p_parent_task_id;
    IF v_had_unjoined THEN
      UPDATE workhorse.task_child edge SET joined_at = v_now
       WHERE edge.parent_task_id = p_parent_task_id AND edge.joined_at IS NULL;
      INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
        VALUES (
          p_parent_task_id, v_runtime.current_attempt, 'children_joined',
          jsonb_build_object(
            'child_count', v_existing_count,
            'names', (SELECT jsonb_agg(item->>'name' ORDER BY ordinality)
              FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)),
            'fence_token', p_fence_token::text,
            'result_bytes', v_result_bytes
          )
        );
    END IF;
    RETURN QUERY VALUES (
      'completed'::text, v_children, v_results, v_result_bytes, v_result_limit
    );
    RETURN;
  END IF;

  SELECT item->'request'->>'queue' INTO v_fast_queue
    FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)
   WHERE item->'request'->>'queue' = ANY(workhorse.lock_queue_tiers_v1(ARRAY(
           SELECT DISTINCT child->'request'->>'queue'
             FROM jsonb_array_elements(p_children) child
            WHERE COALESCE(child->'request'->>'queue', '') <> '')))
   ORDER BY ordinality
   LIMIT 1;
  IF FOUND THEN
    PERFORM workhorse.reject_fast_feature_v1(v_fast_queue, 'child tasks');
  END IF;

  BEGIN
    FOR v_item IN
      SELECT item, ordinality::integer AS ordinal
        FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)
       ORDER BY ordinality
    LOOP
      SELECT * INTO v_enqueue
        FROM workhorse.enqueue_many_v1(jsonb_build_array(v_item.item->'request'));
      IF v_enqueue.outcome <> 'accepted' THEN
        RAISE EXCEPTION 'child enqueue must create one new task';
      END IF;
      INSERT INTO workhorse.task_child(
        parent_task_id, child_task_id, child_name, request_fingerprint, created_at, created_as_set,
        last_seen_fence_token
      ) VALUES (
        p_parent_task_id, v_enqueue.task_id, v_item.item->>'name', v_item.item->'request', v_now, true,
        p_fence_token
      );
      INSERT INTO workhorse.task_dependency(
        dependent_task_id, prerequisite_task_id, on_success, on_failure, on_cancellation, created_at
      ) VALUES (
        p_parent_task_id, v_enqueue.task_id, 'release',
        CASE WHEN p_mode = 'settled' THEN 'release' ELSE 'fail' END,
        CASE WHEN p_mode = 'settled' THEN 'release' ELSE 'cancel' END,
        v_now
      );
      INSERT INTO workhorse.task_event(task_id, event_type, details)
        VALUES (
          v_enqueue.task_id, 'parent_linked',
          jsonb_build_object('parent_task_id', p_parent_task_id, 'name', v_item.item->>'name')
        );
    END LOOP;

    UPDATE workhorse.task_runtime runtime
       SET state = 'blocked', fence_token = 0, ready_at = NULL, sequence = NULL,
           worker_id = NULL, acquired_at = NULL, heartbeat_at = NULL, expires_at = NULL,
           wait_name = NULL, attempt_started_at = NULL,
           execution_used_ms = LEAST(
             31536000000,
             runtime.execution_used_ms + GREATEST(
               0, floor(extract(epoch FROM v_now - runtime.acquired_at) * 1000)::bigint
             )
           ),
           attempt_timeout_at = NULL, error = NULL, updated_at = v_now,
           pending_prerequisites = (
             SELECT count(*)::integer FROM workhorse.task_dependency dependency
              WHERE dependency.dependent_task_id = p_parent_task_id
                AND dependency.released_at IS NULL
           )
     WHERE runtime.task_id = p_parent_task_id
       AND runtime.state = 'active'
       AND runtime.worker_id = p_worker_id
       AND runtime.fence_token = p_fence_token
       AND runtime.expires_at > clock_timestamp()
       AND (runtime.deadline_at IS NULL OR runtime.deadline_at > clock_timestamp())
       AND (runtime.attempt_timeout_at IS NULL OR runtime.attempt_timeout_at > clock_timestamp());
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = 'P1004', MESSAGE = 'child creation lost the parent lease';
    END IF;

    SELECT jsonb_agg(jsonb_build_object(
             'childTaskId', edge.child_task_id,
             'name', edge.child_name,
             'type', task.task_type,
             'createdAt', edge.created_at,
             'joinedAt', edge.joined_at
           ) ORDER BY input.ordinality)
      INTO v_children
      FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)
      JOIN workhorse.task_child edge
        ON edge.parent_task_id = p_parent_task_id AND edge.child_name = input.item->>'name'
      JOIN workhorse.task task ON task.id = edge.child_task_id;
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
      VALUES (
        p_parent_task_id, v_runtime.current_attempt, 'children_created',
        jsonb_build_object(
          'child_count', jsonb_array_length(p_children),
          'names', (SELECT jsonb_agg(item->>'name' ORDER BY ordinality)
            FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)),
          'fence_token', p_fence_token::text
        )
      );
    -- A child whose deadline had already passed reached its outcome inside the enqueue, before
    -- its edge existed. Resolve those edges together now that the parent is blocked.
    PERFORM workhorse.resolve_dependents_many_v1(terminal.task_ids, terminal.states)
       FROM (
         SELECT array_agg(outcome.task_id ORDER BY outcome.task_id) AS task_ids,
                array_agg(outcome.state ORDER BY outcome.task_id) AS states
           FROM workhorse.task_child edge
           JOIN workhorse.task_outcome outcome ON outcome.task_id = edge.child_task_id
          WHERE edge.parent_task_id = p_parent_task_id
       ) terminal
      WHERE terminal.task_ids IS NOT NULL;
    RETURN QUERY VALUES (
      'created'::text, v_children, NULL::jsonb, NULL::integer, v_result_limit
    );
  EXCEPTION
    WHEN SQLSTATE 'P1004' THEN
      RETURN QUERY VALUES (
        'stale'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit
      );
  END;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_stats_export_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET jit = off
SET enable_bitmapscan = off
SET extra_float_digits = 1
AS $$
DECLARE
  c_stat_rows constant integer := 200000;
  c_stat_output_rows constant integer := 20000;
  c_task_rows constant integer := 100000;
  c_attempt_rows constant integer := 50000;
  c_live_rows constant integer := 200000;
  c_small_rows constant integer := 2000;
  c_queue_rows constant integer := 2000;
  c_error_names constant integer := 2000;
  c_pair_errors constant integer := 10;
  c_budget_status constant integer := 100;
  c_budget_leases constant integer := 1001;
  c_workers constant integer := 1000;
  c_worker_queues constant integer := 32;
  c_label_bytes constant integer := 256;
  -- A name with more bytes has a label key that is not the name (stats_export_label_key_internal_v1).
  c_key_bytes constant integer := 256;
  c_message_bytes constant integer := 2048;
  c_budget_bytes constant bigint := 15000000;
  -- Room for the coverage entries that the cuts add, and for the separators of the outer members.
  c_size_reserve constant bigint := 65536;
  c_max_integer constant numeric := 9007199254740991;
  c_origin constant timestamptz := timestamp '2000-01-01' AT TIME ZONE 'UTC';
  c_overflow_type constant text := workhorse.stat_overflow_type_v1();
  v_now timestamptz := statement_timestamp();
  -- No input and a JSON null both mean the defaults.
  v_input jsonb := CASE WHEN p_input IS NULL OR p_input = 'null'::jsonb THEN '{}'::jsonb
    ELSE p_input END;
  v_field text;
  v_value jsonb;
  v_number double precision;
  v_applied integer;
  v_clamped jsonb := '[]'::jsonb;
  v_grain text := 'hour';
  v_window_days integer := 7;
  v_pair_limit integer := 50;
  v_messages boolean := false;
  v_step interval;
  v_state workhorse.task_stat_state%ROWTYPE;
  v_maintenance workhorse.maintenance_policy%ROWTYPE;
  v_retention workhorse.retention_policy%ROWTYPE;
  v_health workhorse.queue_health_policy%ROWTYPE;
  v_schema_version integer;
  v_to timestamptz;
  v_requested_from timestamptz;
  v_retention_days integer;
  v_cutoff timestamptz;
  v_read_from timestamptz;
  v_earliest timestamptz;
  -- The live rows folded into their export pairs: at most 4,201 rows.
  v_backlog jsonb;
  v_live_read integer;
  v_live_hit boolean;
  -- The named pairs as {queue: {taskType: true}}, and the kept queues as {queue: true}. A key
  -- lookup in a jsonb object is a binary search.
  v_named jsonb;
  v_named_pairs integer;
  v_kept jsonb;
  v_kept_count integer;
  -- The kept queues whose key is not the stored name (a name of more than 256 bytes) and whose
  -- stored name has a row in queue_control, rate_limit_policy or concurrency_policy: the key, and at
  -- the same place the stored name, for the primary-key reads of the settings. Text arrays have a
  -- limit of 1 GB, not the jsonb limit, and hold at most 2,000 names.
  v_long_keys text[] := '{}';
  v_long_names text[] := '{}';
  v_add_keys text[];
  v_add_names text[];
  v_queue_dropped boolean := false;
  v_setting_hit boolean;
  v_stats jsonb;
  v_stat_read integer;
  v_stat_hit boolean;
  v_stat_cut timestamptz;
  v_obs_from timestamptz := v_now - interval '24 hours';
  v_settings jsonb;
  v_spread jsonb;
  v_task_read integer;
  v_task_hit boolean;
  v_task_oldest timestamptz;
  v_task_queues jsonb;
  v_task_dropped boolean;
  v_errors jsonb;
  -- The message of each v_errors row, in the same order. A text array has a limit of 1 GB, not the
  -- jsonb limit of 268,435,455 bytes, and 50,000 messages of 2,048 bytes need about 103 MB.
  v_error_messages text[];
  v_hourly jsonb;
  v_error_names jsonb;
  v_attempt_read integer;
  v_attempt_hit boolean;
  v_attempt_oldest timestamptz;
  v_attempt_queues jsonb;
  v_attempt_dropped boolean;
  v_hour_from timestamptz;
  v_hour_to timestamptz;
  v_budgets jsonb;
  v_budget_hit boolean;
  v_worker_rows integer;
  v_worker_hit boolean;
  v_error_cap_hit boolean;
  v_queues jsonb;
  v_queue_ids jsonb;
  v_policies jsonb;
  v_columns jsonb;
  v_result jsonb;
  v_size bigint;
  v_size_text integer;
BEGIN
  IF jsonb_typeof(v_input) <> 'object' THEN
    RAISE EXCEPTION 'statistics export input must be an object' USING ERRCODE = '22023';
  END IF;

  -- Request. A number out of range is truncated toward zero, clamped, and reported. A value of a
  -- wrong type is an error; each host rejects it before SQL runs.
  v_value := v_input->'grain';
  IF v_value IS NOT NULL AND v_value <> 'null'::jsonb THEN
    IF jsonb_typeof(v_value) <> 'string' OR v_value->>0 NOT IN ('hour', 'day') THEN
      RAISE EXCEPTION 'grain must be hour or day' USING ERRCODE = '22023';
    END IF;
    v_grain := v_value->>0;
  END IF;
  v_value := v_input->'includeErrorMessages';
  IF v_value IS NOT NULL AND v_value <> 'null'::jsonb THEN
    IF jsonb_typeof(v_value) <> 'boolean' THEN
      RAISE EXCEPTION 'includeErrorMessages must be a boolean' USING ERRCODE = '22023';
    END IF;
    v_messages := (v_value->>0)::boolean;
  END IF;
  -- A number is first read as the nearest double precision value, and the rule applies to that
  -- value. Each dashboard host sends the double that it read, but another caller can send any
  -- decimal, so 1.9999999999999999 and 2 must give one answer (ADR 0040). The text cast rounds to
  -- the nearest double. A number nearer to zero than the smallest double reads as 0, as JSON.parse
  -- reads it. A number past the double range is an error; each host refuses it before SQL runs.
  FOREACH v_field IN ARRAY ARRAY['windowDays', 'pairLimit'] LOOP
    v_value := v_input->v_field;
    CONTINUE WHEN v_value IS NULL OR v_value = 'null'::jsonb;
    IF jsonb_typeof(v_value) <> 'number' THEN
      RAISE EXCEPTION '% must be a number', v_field USING ERRCODE = '22023';
    END IF;
    BEGIN
      v_number := (v_value->>0)::double precision;
    EXCEPTION WHEN numeric_value_out_of_range THEN
      IF abs((v_value->>0)::numeric) >= 1 THEN
        RAISE EXCEPTION '% must be inside the double precision range', v_field
          USING ERRCODE = '22023';
      END IF;
      v_number := 0;
    END;
    v_applied := LEAST(GREATEST(trunc(v_number), 1), CASE
      WHEN v_field = 'pairLimit' THEN 200 WHEN v_grain = 'hour' THEN 90 ELSE 400
    END);
    IF v_applied <> v_number THEN
      -- The function sets extra_float_digits to 1, so the text of the double is its shortest
      -- exact text, as JSON.stringify writes it.
      v_clamped := v_clamped || jsonb_build_array(jsonb_build_object(
        'field', v_field, 'requested', to_jsonb(v_number), 'applied', v_applied
      ));
    END IF;
    IF v_field = 'windowDays' THEN
      v_window_days := v_applied;
    ELSE
      v_pair_limit := v_applied;
    END IF;
  END LOOP;
  -- A fixed step. interval '1 day' would add a calendar day in the session time zone.
  v_step := CASE v_grain WHEN 'hour' THEN interval '1 hour' ELSE interval '24 hours' END;

  SELECT * INTO STRICT v_state FROM workhorse.task_stat_state WHERE singleton;
  SELECT * INTO STRICT v_maintenance FROM workhorse.maintenance_policy WHERE singleton;
  SELECT * INTO STRICT v_retention FROM workhorse.retention_policy WHERE singleton;
  SELECT * INTO STRICT v_health FROM workhorse.queue_health_policy WHERE singleton;
  SELECT max(version) INTO v_schema_version FROM workhorse.schema_version;

  -- Stats window. Retention arithmetic uses generatedAt and fixed 24-hour days, as the retention
  -- pass of run_stat_rollup_v1 does.
  v_to := CASE v_grain
    WHEN 'hour' THEN v_state.hourly_rolled_up_through
    ELSE v_state.daily_rolled_up_through
  END;
  v_requested_from := v_to - make_interval(hours => 24 * v_window_days);
  v_retention_days := CASE v_grain
    WHEN 'hour' THEN LEAST(COALESCE(v_retention.statistics_retention_days, 90), 90)
    ELSE v_retention.statistics_retention_days
  END;
  IF v_retention_days IS NOT NULL THEN
    v_cutoff := v_now - make_interval(hours => 24 * v_retention_days);
    IF date_bin(v_step, v_cutoff, c_origin) < v_cutoff THEN
      v_cutoff := date_bin(v_step, v_cutoff, c_origin) + v_step;
    END IF;
  END IF;
  v_read_from := GREATEST(v_requested_from, v_cutoff);
  IF v_grain = 'hour' THEN
    SELECT min(bucket.bucket_start) INTO v_earliest FROM workhorse.task_stat_bucket_hour bucket;
  ELSE
    SELECT min(bucket.bucket_start) INTO v_earliest FROM workhorse.task_stat_bucket_day bucket;
  END IF;

  -- Live registered workers, with the live rule of dashboard_settings_v1: a worker is live while
  -- its last heartbeat is within GREATEST(30 seconds, 3 registry intervals). worker_registry is a
  -- small table: it holds one row for each worker process, and registry pruning removes a row after
  -- GREATEST(1 minute, 3 registry intervals) without a heartbeat. Each worker calls
  -- run_maintenance_v1 from its slow maintenance cycle, and run_maintenance_v1 calls
  -- prune_worker_registry_v1. Thus this is a plain read of the table, with no row limit.
  --
  -- The workers table keeps the first c_workers live workers, most recently seen first, then in
  -- byte order of the worker ID, with the first c_worker_queues queue names of each.
  -- coverage.tables.workers.limitHit is true when more workers are live. liveWorkers,
  -- liveWorkerSlots and the queue candidates of the live workers come from
  -- stats_export_worker_queues_internal_v1, over the full queue list of each live worker.
  --
  -- This statement only counts the live workers: v_worker_rows is the number of workers rows, for
  -- the size budget. worker_out reads the rows in the last statement, after the queue cap. No jsonb
  -- value in the worker path holds a queue name or a worker ID. Registration accepts long queue
  -- lists, so the queue names of 1,000 workers in one jsonb value could pass the jsonb size limit
  -- of 268,435,455 bytes before the size budget applies.
  --
  -- worker_out reads the same live workers as this statement. The function is STABLE, and a STABLE
  -- PL/pgSQL function takes no new snapshot for each statement: each statement uses the snapshot of
  -- the calling query (PostgreSQL documentation, "Function Volatility Categories"). A VOLATILE
  -- function takes a new snapshot for each statement, so do not make this function VOLATILE without
  -- a change to the worker read. v_now does not change either, so the live rule gives the same rows.
  SELECT LEAST(count(*), c_workers)::integer, count(*) > c_workers
    INTO v_worker_rows, v_worker_hit
    FROM workhorse.worker_registry worker
   WHERE worker.last_heartbeat_at >= v_now - GREATEST(
           interval '30 seconds',
           worker.registry_interval_ms::bigint * 3 * interval '1 millisecond'
         );

  -- Label keys. Each queue name, task type, budget name, namespace, concurrency key and error name
  -- goes through stats_export_label_key_internal_v1 at its first read, so every name in a jsonb
  -- value or in an aggregate key has at most 321 bytes. Each id numbers the distinct keys, which
  -- are the distinct full names, in byte order of the key, and each tie breaks by the byte order
  -- of the key: the byte order of the name for names of at most 256 bytes. Each label cell is the
  -- 256-byte cut of the key, which is the cut of the name. A read that finds a row of a base table
  -- by name compares the stored name.
  --
  -- Live rows at the snapshot. Each runtime table is read in task_id order on its primary key with
  -- a hard row limit, so the rows kept at the limit do not depend on the physical order of the
  -- table. The full tier finds the task type of a row through the primary key of task.
  --
  -- Stats rows, newest first on the primary key, with a hard row limit. When the limit hits, the
  -- oldest bucket read can be partial, so the export drops it. Then the pairs are ranked over the
  -- stats rows kept and the live rows read, every pair past the pair limit folds into the export
  -- overflow pair of its queue, and the queue cap picks the kept queues.
  --
  -- stored_q is the stored queue name of a row when the name has more than c_key_bytes bytes, else
  -- null. The queue cap carries it, in rows, to the kept queues, and the settings read finds each
  -- settings row by its primary key with it. Without it, a long key would need a scan of each
  -- settings table.
  --
  -- The live rows fold into their export pairs in this statement too, so no jsonb value holds a
  -- row for each live pair: 400,000 live pairs with long names could pass the jsonb size limit.
  -- The fold uses the kept queues of this statement. The task and attempt reads that follow add no
  -- queue that the live rows name: each live queue is a candidate of the queue cap here, so a live
  -- queue that the cap drops means that the cap is full.
  WITH full_read AS MATERIALIZED (
    SELECT runtime.task_id,
           workhorse.stats_export_label_key_internal_v1(runtime.queue_name) AS queue_name,
           CASE WHEN octet_length(runtime.queue_name) > c_key_bytes THEN runtime.queue_name END
             AS stored_q,
           runtime.state, runtime.wait_name, runtime.ready_at
      FROM workhorse.task_runtime runtime
     ORDER BY runtime.task_id
     LIMIT c_live_rows + 1
  ), fast_read AS MATERIALIZED (
    SELECT runtime.task_id,
           workhorse.stats_export_label_key_internal_v1(runtime.queue_name) AS queue_name,
           CASE WHEN octet_length(runtime.queue_name) > c_key_bytes THEN runtime.queue_name END
             AS stored_q,
           workhorse.stats_export_label_key_internal_v1(runtime.task_type) AS task_type,
           runtime.state, runtime.run_at
      FROM workhorse.fast_task_runtime runtime
     ORDER BY runtime.task_id
     LIMIT c_live_rows + 1
  ), live_row AS (
    -- One primary-key lookup of task for each row read. A join could scan the whole task table.
    SELECT kept.queue_name, kept.stored_q,
           (SELECT workhorse.stats_export_label_key_internal_v1(task.task_type)
              FROM workhorse.task task WHERE task.id = kept.task_id) AS task_type,
           CASE
             WHEN kept.state = 'scheduled' AND kept.wait_name IS NOT NULL THEN 'waiting'
             ELSE kept.state
           END AS state,
           kept.ready_at
      FROM (SELECT * FROM full_read ORDER BY task_id LIMIT c_live_rows) kept
     UNION ALL
    SELECT kept.queue_name, kept.stored_q, kept.task_type,
           CASE
             WHEN kept.state = 'ready' AND kept.run_at > v_now THEN 'scheduled'
             ELSE kept.state
           END,
           CASE WHEN kept.state = 'ready' AND kept.run_at <= v_now THEN kept.run_at END
      FROM (SELECT * FROM fast_read ORDER BY task_id LIMIT c_live_rows) kept
  ), live_pair AS (
    SELECT live_row.queue_name AS q, live_row.task_type AS t,
           count(*) FILTER (WHERE state = 'ready') AS ready,
           count(*) FILTER (WHERE state = 'scheduled') AS scheduled,
           count(*) FILTER (WHERE state = 'waiting') AS waiting,
           count(*) FILTER (WHERE state = 'blocked') AS blocked,
           count(*) FILTER (WHERE state = 'active') AS active,
           count(*) AS n,
           min(live_row.ready_at) AS oldest,
           min(live_row.stored_q COLLATE "C") COLLATE "default" AS stored_q
      FROM live_row
     WHERE live_row.task_type IS NOT NULL
     GROUP BY 1, 2
  ), stat_read AS MATERIALIZED (
    SELECT * FROM (
      (SELECT bucket.bucket_start,
              workhorse.stats_export_label_key_internal_v1(bucket.queue_name) AS queue_name,
              CASE WHEN octet_length(bucket.queue_name) > c_key_bytes THEN bucket.queue_name END
                AS stored_q,
              workhorse.stats_export_label_key_internal_v1(bucket.task_type) AS task_type,
              bucket.enqueued,
              bucket.task_succeeded, bucket.task_failed, bucket.task_canceled,
              bucket.attempt_succeeded, bucket.attempt_failed, bucket.attempt_retry,
              bucket.attempt_lease_expired, bucket.attempt_canceled, bucket.attempt_other,
              bucket.attempt_duration_ms, bucket.wait_sketch
         FROM workhorse.task_stat_bucket_hour bucket
        WHERE v_grain = 'hour' AND bucket.bucket_start >= v_read_from
          AND bucket.bucket_start < v_to
        ORDER BY bucket.bucket_start DESC
        LIMIT c_stat_rows + 1)
      UNION ALL
      (SELECT bucket.bucket_start,
              workhorse.stats_export_label_key_internal_v1(bucket.queue_name) AS queue_name,
              CASE WHEN octet_length(bucket.queue_name) > c_key_bytes THEN bucket.queue_name END
                AS stored_q,
              workhorse.stats_export_label_key_internal_v1(bucket.task_type) AS task_type,
              bucket.enqueued,
              bucket.task_succeeded, bucket.task_failed, bucket.task_canceled,
              bucket.attempt_succeeded, bucket.attempt_failed, bucket.attempt_retry,
              bucket.attempt_lease_expired, bucket.attempt_canceled, bucket.attempt_other,
              bucket.attempt_duration_ms, bucket.wait_sketch
         FROM workhorse.task_stat_bucket_day bucket
        WHERE v_grain = 'day' AND bucket.bucket_start >= v_read_from
          AND bucket.bucket_start < v_to
        ORDER BY bucket.bucket_start DESC
        LIMIT c_stat_rows + 1)
    ) source
  ), stat_limit AS (
    SELECT count(*) AS n,
           CASE WHEN count(*) > c_stat_rows THEN min(stat_read.bucket_start) END AS cut
      FROM stat_read
  ), stat_kept AS (
    SELECT stat_read.*,
           stat_read.attempt_succeeded + stat_read.attempt_failed + stat_read.attempt_retry
             + stat_read.attempt_lease_expired + stat_read.attempt_canceled
             + stat_read.attempt_other AS attempts
      FROM stat_read, stat_limit
     WHERE stat_limit.cut IS NULL OR stat_read.bucket_start > stat_limit.cut
  ), activity AS (
    SELECT stat_kept.queue_name AS q, stat_kept.task_type AS t,
           stat_kept.enqueued + stat_kept.attempts AS weight, stat_kept.stored_q
      FROM stat_kept
     UNION ALL
    SELECT live_pair.q, live_pair.t, live_pair.n, live_pair.stored_q FROM live_pair
  ), ranked AS (
    SELECT activity.q, activity.t, sum(activity.weight) AS weight
      FROM activity
     WHERE activity.t <> c_overflow_type
     GROUP BY 1, 2
  ), named AS (
    -- Equal weights break by the byte order of the label keys of the queue, then of the task type:
    -- the byte order of the names for names of at most 256 bytes.
    SELECT ranked.q, ranked.t,
           row_number() OVER (
             ORDER BY ranked.weight DESC, ranked.q COLLATE "C", ranked.t COLLATE "C"
           ) AS position
      FROM ranked
  ), named_kept AS (
    SELECT named.q, named.t FROM named WHERE named.position <= v_pair_limit
  ), control_name AS (
    -- ORDER BY names the stored column, so the read walks the primary key.
    SELECT workhorse.stats_export_label_key_internal_v1(stored.queue_name) AS queue_name,
           CASE WHEN octet_length(stored.queue_name) > c_key_bytes THEN stored.queue_name END
             AS stored_q
      FROM workhorse.queue_control stored ORDER BY stored.queue_name LIMIT c_small_rows + 1
  ), rate_name AS (
    SELECT workhorse.stats_export_label_key_internal_v1(stored.queue_name) AS queue_name,
           CASE WHEN octet_length(stored.queue_name) > c_key_bytes THEN stored.queue_name END
             AS stored_q
      FROM workhorse.rate_limit_policy stored ORDER BY stored.queue_name LIMIT c_small_rows + 1
  ), concurrency_name AS (
    SELECT workhorse.stats_export_label_key_internal_v1(stored.queue_name) AS queue_name,
           CASE WHEN octet_length(stored.queue_name) > c_key_bytes THEN stored.queue_name END
             AS stored_q
      FROM workhorse.concurrency_policy stored ORDER BY stored.queue_name LIMIT c_small_rows + 1
  ), queue_candidate AS (
    -- Group 1: queues of the named pairs. Group 2: the other queues with stats or live rows, by
    -- activity. Group 3: queues of the settings tables and of the live workers.
    -- All stored names of one key are equal, so min picks one. The "C" collation compares bytes;
    -- the result gets the default collation back, the collation of the primary keys, so that a
    -- comparison with a stored name is an index condition and not a filter.
    SELECT q, min(grp) AS grp, sum(weight) AS weight,
           min(stored_q COLLATE "C") COLLATE "default" AS stored_q
      FROM (
        SELECT named_kept.q, 1 AS grp, 0::numeric AS weight, NULL::text AS stored_q
          FROM named_kept
        UNION ALL SELECT activity.q, 2, activity.weight, activity.stored_q FROM activity
        UNION ALL SELECT queue_name, 3, 0, stored_q FROM control_name
        UNION ALL SELECT queue_name, 3, 0, stored_q FROM rate_name
        UNION ALL SELECT queue_name, 3, 0, stored_q FROM concurrency_name
        UNION ALL SELECT served.queue_name, 3, 0, served.stored_name
                    FROM workhorse.stats_export_worker_queues_internal_v1(v_now) served
      ) candidate
     GROUP BY q
  ), queue_ranked AS (
    SELECT q, stored_q,
           row_number() OVER (ORDER BY grp, weight DESC, q COLLATE "C") AS position
      FROM queue_candidate
  ), kept_queue AS (
    SELECT queue_ranked.q, queue_ranked.stored_q
      FROM queue_ranked WHERE queue_ranked.position <= c_queue_rows
  ), kept_long AS (
    -- The kept queues with a long name that has a settings row, found by primary key. A long name
    -- without a settings row needs no settings read, so a long queue name of a worker, which has no
    -- length limit, goes no further.
    -- A LATERAL read with a LIMIT stays a primary-key read for each row. PostgreSQL can turn an
    -- EXISTS test into a hashed subplan, which reads the whole table.
    SELECT kept_queue.q, kept_queue.stored_q
      FROM kept_queue
      CROSS JOIN LATERAL (
        SELECT 1 FROM workhorse.queue_control stored WHERE stored.queue_name = kept_queue.stored_q
         UNION ALL
        SELECT 1 FROM workhorse.rate_limit_policy stored WHERE stored.queue_name = kept_queue.stored_q
         UNION ALL
        SELECT 1 FROM workhorse.concurrency_policy stored WHERE stored.queue_name = kept_queue.stored_q
        LIMIT 1
      ) found
     WHERE kept_queue.stored_q IS NOT NULL
  ), stat_pair AS (
    SELECT stat_kept.*,
           CASE
             WHEN kept_queue.q IS NULL THEN 'queueOverflow'
             WHEN stat_kept.task_type = c_overflow_type THEN 'rollupOverflow'
             WHEN named_kept.q IS NOT NULL THEN 'named'
             ELSE 'exportOverflow'
           END AS k,
           kept_queue.q IS NOT NULL AS kept
      FROM stat_kept
      LEFT JOIN named_kept ON named_kept.q = stat_kept.queue_name
       AND named_kept.t = stat_kept.task_type
      LEFT JOIN kept_queue ON kept_queue.q = stat_kept.queue_name
  ), stat_fold AS (
    SELECT stat_pair.bucket_start,
           CASE WHEN stat_pair.k = 'queueOverflow' THEN NULL ELSE stat_pair.queue_name END AS q,
           stat_pair.k,
           CASE WHEN stat_pair.k IN ('named', 'rollupOverflow') THEN stat_pair.task_type END AS t,
           sum(stat_pair.enqueued) AS enqueued,
           sum(stat_pair.task_succeeded) AS task_succeeded,
           sum(stat_pair.task_failed) AS task_failed,
           sum(stat_pair.task_canceled) AS task_canceled,
           sum(stat_pair.attempts) AS attempts,
           sum(stat_pair.attempt_succeeded) AS attempt_succeeded,
           sum(stat_pair.attempt_failed) AS attempt_failed,
           sum(stat_pair.attempt_retry) AS attempt_retry,
           sum(stat_pair.attempt_lease_expired) AS attempt_lease_expired,
           sum(stat_pair.attempt_canceled) AS attempt_canceled,
           sum(stat_pair.attempt_other) AS attempt_other,
           sum(stat_pair.attempt_duration_ms) AS attempt_duration_ms,
           CASE WHEN count(*) = 1 THEN (array_agg(stat_pair.wait_sketch))[1]
             ELSE workhorse.stat_sketch_merge_v1(array_agg(stat_pair.wait_sketch))
           END AS wait_sketch
      FROM stat_pair
     GROUP BY 1, 2, 3, 4
  ), stat_bucket_size AS (
    -- The newest buckets that fit the output row limit. A bucket is never half present.
    SELECT bucket_start,
           sum(count(*)) OVER (ORDER BY bucket_start DESC) AS rows_through
      FROM stat_fold
     GROUP BY bucket_start
  ), stat_out AS (
    SELECT stat_fold.*
      FROM stat_fold
      JOIN stat_bucket_size size ON size.bucket_start = stat_fold.bucket_start
     WHERE size.rows_through <= c_stat_output_rows
  ), live_fold AS (
    -- The live pairs folded as stat_pair folds the stats rows: at most one row for each export
    -- pair, so at most 200 + 2 x 2,000 + 1 = 4,201 rows.
    SELECT CASE WHEN folded.k = 'queueOverflow' THEN NULL ELSE folded.q END AS q, folded.k,
           CASE WHEN folded.k IN ('named', 'rollupOverflow') THEN folded.t END AS t,
           sum(folded.ready) AS ready, sum(folded.scheduled) AS scheduled,
           sum(folded.waiting) AS waiting, sum(folded.blocked) AS blocked,
           sum(folded.active) AS active, min(folded.oldest) AS oldest
      FROM (
        SELECT live_pair.*,
               CASE
                 WHEN kept_queue.q IS NULL THEN 'queueOverflow'
                 WHEN live_pair.t = c_overflow_type THEN 'rollupOverflow'
                 WHEN named_kept.q IS NOT NULL THEN 'named'
                 ELSE 'exportOverflow'
               END AS k
          FROM live_pair
          LEFT JOIN named_kept ON named_kept.q = live_pair.q AND named_kept.t = live_pair.t
          LEFT JOIN kept_queue ON kept_queue.q = live_pair.q
      ) folded
     GROUP BY 1, 2, 3
  )
  SELECT COALESCE((
           SELECT jsonb_object_agg(grouped.q, grouped.types)
             FROM (
               SELECT named_kept.q, jsonb_object_agg(named_kept.t, true) AS types
                 FROM named_kept GROUP BY named_kept.q
             ) grouped
         ), '{}'::jsonb),
         (SELECT count(*) FROM named),
         COALESCE((SELECT jsonb_object_agg(kept_queue.q, true) FROM kept_queue), '{}'::jsonb),
         (SELECT count(*) FROM queue_ranked) > c_queue_rows,
         (SELECT count(*) FROM control_name) > c_small_rows
           OR (SELECT count(*) FROM rate_name) > c_small_rows
           OR (SELECT count(*) FROM concurrency_name) > c_small_rows,
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
                    'b', stat_out.bucket_start, 'q', stat_out.q, 'k', stat_out.k, 't', stat_out.t,
                    'v', jsonb_build_array(
                      stat_out.enqueued, stat_out.task_succeeded, stat_out.task_failed,
                      stat_out.task_canceled, stat_out.attempts, stat_out.attempt_succeeded,
                      stat_out.attempt_failed, stat_out.attempt_retry,
                      stat_out.attempt_lease_expired, stat_out.attempt_canceled,
                      stat_out.attempt_other,
                      -- Means and ratios are double precision, then rounded as numeric, so a cell
                      -- has at most 15 significant digits. A direct write can store a duration
                      -- sum of any size; a mean past c_max_integer gets no cell, and 'm' makes the
                      -- check below raise an error.
                      CASE WHEN stat_out.attempts > 0
                        AND abs(stat_out.attempt_duration_ms) <= c_max_integer * stat_out.attempts
                        THEN round((stat_out.attempt_duration_ms::double precision
                                    / stat_out.attempts)::numeric, 3) END,
                      CASE WHEN stat_out.attempts > 0
                        THEN round((stat_out.attempt_retry::double precision
                                    / stat_out.attempts)::numeric, 6) END,
                      round(workhorse.stat_sketch_percentile_v1(stat_out.wait_sketch, 0.5)::numeric, 3),
                      round(workhorse.stat_sketch_percentile_v1(stat_out.wait_sketch, 0.95)::numeric, 3),
                      round(workhorse.stat_sketch_percentile_v1(stat_out.wait_sketch, 0.99)::numeric, 3)
                    ),
                    'm', GREATEST(stat_out.enqueued, stat_out.attempts, stat_out.task_succeeded,
                                  stat_out.task_failed, stat_out.task_canceled,
                                  CASE WHEN stat_out.attempts > 0
                                    AND abs(stat_out.attempt_duration_ms)
                                      > c_max_integer * stat_out.attempts
                                    THEN c_max_integer + 1 END)
                  ))
             FROM stat_out
         ), '[]'::jsonb),
         LEAST((SELECT n FROM stat_limit), c_stat_rows),
         (SELECT n FROM stat_limit) > c_stat_rows
           OR EXISTS (SELECT 1 FROM stat_bucket_size WHERE rows_through > c_stat_output_rows),
         GREATEST(
           (SELECT cut FROM stat_limit),
           (SELECT max(bucket_start) FROM stat_bucket_size WHERE rows_through > c_stat_output_rows)
         ),
         COALESCE((SELECT jsonb_agg(to_jsonb(live_fold)) FROM live_fold), '[]'::jsonb),
         LEAST((SELECT count(*) FROM full_read), c_live_rows)
           + LEAST((SELECT count(*) FROM fast_read), c_live_rows),
         (SELECT count(*) FROM full_read) > c_live_rows
           OR (SELECT count(*) FROM fast_read) > c_live_rows,
         COALESCE((SELECT array_agg(q ORDER BY q COLLATE "C") FROM kept_long), '{}'),
         COALESCE((SELECT array_agg(stored_q ORDER BY q COLLATE "C") FROM kept_long), '{}')
    INTO v_named, v_named_pairs, v_kept, v_queue_dropped, v_setting_hit, v_stats, v_stat_read,
         v_stat_hit, v_stat_cut, v_backlog, v_live_read, v_live_hit, v_long_keys, v_long_names;
  v_kept_count := (SELECT count(*) FROM jsonb_object_keys(v_kept));

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_stats) row WHERE (row->>'m')::numeric > c_max_integer
  ) THEN
    RAISE EXCEPTION 'a statistics count or mean duration exceeds the safe JSON integer range';
  END IF;

  -- Task rows created in the observed window, newest first on task_created_retention_idx, with a
  -- hard row limit. The settings are the values as stored on the task row. A queue that only this
  -- read names takes a free place of the queue cap, in byte order; the others fold into the
  -- queueOverflow pair.
  WITH task_read AS MATERIALIZED (
    SELECT workhorse.stats_export_label_key_internal_v1(task.queue_name) AS queue_name,
           CASE WHEN octet_length(task.queue_name) > c_key_bytes THEN task.queue_name END
             AS stored_q,
           workhorse.stats_export_label_key_internal_v1(task.task_type) AS task_type,
           task.max_attempts, task.retry_policy,
           task.execution_timeout_ms, task.deadline_at IS NOT NULL AS has_deadline,
           task.priority,
           workhorse.stats_export_label_key_internal_v1(task.budget_name) AS budget_name,
           CASE WHEN task.budget_name IS NOT NULL THEN COALESCE(task.budget_cost, 1) END AS budget_cost,
           workhorse.stats_export_label_key_internal_v1(task.concurrency_key) AS concurrency_key,
           task.created_at, task.id
      FROM workhorse.task task
     WHERE task.created_at >= v_obs_from AND task.created_at < v_now
     ORDER BY task.created_at DESC, task.id DESC
     LIMIT c_task_rows + 1
  ), task_limited AS (
    SELECT * FROM task_read ORDER BY created_at DESC, id DESC LIMIT c_task_rows
  ), new_queue AS (
    SELECT fresh.queue_name, fresh.stored_q
      FROM (
        SELECT task_limited.queue_name,
               min(task_limited.stored_q COLLATE "C") COLLATE "default" AS stored_q
          FROM task_limited
         WHERE NOT (v_kept ? task_limited.queue_name)
         GROUP BY task_limited.queue_name
      ) fresh
     ORDER BY fresh.queue_name COLLATE "C"
     LIMIT GREATEST(c_queue_rows - v_kept_count, 0)
  ), new_long AS (
    -- The new queues with a long name that has a settings row, as kept_long of the queue cap.
    SELECT new_queue.queue_name, new_queue.stored_q
      FROM new_queue
      CROSS JOIN LATERAL (
        SELECT 1 FROM workhorse.queue_control stored WHERE stored.queue_name = new_queue.stored_q
         UNION ALL
        SELECT 1 FROM workhorse.rate_limit_policy stored WHERE stored.queue_name = new_queue.stored_q
         UNION ALL
        SELECT 1 FROM workhorse.concurrency_policy stored WHERE stored.queue_name = new_queue.stored_q
        LIMIT 1
      ) found
     WHERE new_queue.stored_q IS NOT NULL
  ), task_kept AS (
    SELECT task_limited.*,
           CASE
             WHEN NOT (v_kept ? task_limited.queue_name)
               AND task_limited.queue_name NOT IN (SELECT queue_name FROM new_queue)
               THEN 'queueOverflow'
             WHEN task_limited.task_type = c_overflow_type THEN 'rollupOverflow'
             WHEN COALESCE((v_named -> task_limited.queue_name) ? task_limited.task_type, false)
               THEN 'named'
             ELSE 'exportOverflow'
           END AS k
      FROM task_limited
  ), task_pair AS (
    SELECT task_kept.*,
           CASE WHEN task_kept.k = 'queueOverflow' THEN NULL ELSE task_kept.queue_name END AS q,
           CASE WHEN task_kept.k IN ('named', 'rollupOverflow') THEN task_kept.task_type END AS t
      FROM task_kept
  ), combination AS (
    SELECT q, k, t, max_attempts, retry_policy, execution_timeout_ms, has_deadline, priority,
           budget_name, budget_cost, count(*) AS tasks,
           row_number() OVER (
             PARTITION BY q, k, t
             ORDER BY count(*) DESC, max_attempts, priority, execution_timeout_ms NULLS FIRST,
                      has_deadline, budget_name COLLATE "C" NULLS FIRST, budget_cost NULLS FIRST,
                      retry_policy::text COLLATE "C" NULLS FIRST
           ) AS position
      FROM task_pair
     GROUP BY q, k, t, max_attempts, retry_policy, execution_timeout_ms, has_deadline, priority,
              budget_name, budget_cost
  ), setting_row AS (
    SELECT q, k, t, 'top' AS combination, position, max_attempts, retry_policy,
           execution_timeout_ms, has_deadline, priority, budget_name, budget_cost, tasks
      FROM combination WHERE position <= 5
     UNION ALL
    SELECT q, k, t, 'other', 6, NULL, NULL, NULL, NULL, NULL, NULL, NULL, sum(tasks)
      FROM combination WHERE position > 5
     GROUP BY q, k, t
  ), key_count AS (
    SELECT q, k, t, concurrency_key, count(*) AS tasks
      FROM task_pair
     GROUP BY q, k, t, concurrency_key
  ), spread AS (
    SELECT q, k, t, sum(tasks) AS tasks,
           COALESCE(sum(tasks) FILTER (WHERE concurrency_key IS NULL), 0) AS without_key,
           count(*) FILTER (WHERE concurrency_key IS NOT NULL) AS distinct_keys,
           max(tasks) FILTER (WHERE concurrency_key IS NOT NULL) AS top_key_tasks
      FROM key_count
     GROUP BY q, k, t
  )
  SELECT COALESCE((
           -- bn: the key of the budget name, for the budgetId that the assembly gives it.
           SELECT jsonb_agg(jsonb_build_object(
                    'q', q, 'k', k, 't', t, 'o', position, 'bn', budget_name, 'bc', budget_cost,
                    'v', jsonb_build_array(
                      combination, max_attempts, retry_policy, execution_timeout_ms,
                      has_deadline, priority,
                      workhorse.stats_export_text_internal_v1(budget_name, c_label_bytes),
                      tasks, 'enqueue-value'
                    )))
             FROM setting_row
         ), '[]'::jsonb),
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
                    'q', q, 'k', k, 't', t, 'v', jsonb_build_array(
                      tasks, without_key, distinct_keys,
                      CASE WHEN top_key_tasks IS NOT NULL
                        THEN round((top_key_tasks::double precision / tasks)::numeric, 6) END
                    )))
             FROM spread
         ), '[]'::jsonb),
         LEAST((SELECT count(*) FROM task_read), c_task_rows),
         (SELECT count(*) FROM task_read) > c_task_rows,
         (SELECT min(created_at) FROM task_limited),
         COALESCE((SELECT jsonb_object_agg(queue_name, true) FROM new_queue), '{}'::jsonb),
         EXISTS (SELECT 1 FROM task_kept WHERE k = 'queueOverflow'),
         COALESCE((SELECT array_agg(queue_name ORDER BY queue_name COLLATE "C") FROM new_long), '{}'),
         COALESCE((SELECT array_agg(stored_q ORDER BY queue_name COLLATE "C") FROM new_long), '{}')
    INTO v_settings, v_spread, v_task_read, v_task_hit, v_task_oldest, v_task_queues,
         v_task_dropped, v_add_keys, v_add_names;
  v_kept := v_kept || v_task_queues;
  v_long_keys := v_long_keys || v_add_keys;
  v_long_names := v_long_names || v_add_names;
  v_kept_count := v_kept_count + (SELECT count(*) FROM jsonb_object_keys(v_task_queues));
  v_queue_dropped := v_queue_dropped OR v_task_dropped;

  -- Recorded attempt history in the observed window, newest first on the primary key, with a
  -- hard row limit. The filter to failing outcomes and the task lookups apply to the rows read.
  --
  -- Error identities. The rows are grouped once by (pair, name, outcome, hour). Window functions
  -- over that grouping rank the names of each pair and number the identities of the export, so no
  -- join compares names. The top 10 names of each pair keep their identity, and the export keeps
  -- at most 1,999 identities by attempt count; every other name folds into the one overflow
  -- identity.
  --
  -- Complete hours. When the limit hit, the rows not read have an occurred_at at or before the
  -- first row not read (the probe), so the first complete hour starts after the hour of the probe.
  v_hour_to := date_bin('1 hour', v_now, c_origin);
  --
  -- The message is cut to c_message_bytes in the row read, before any aggregate. The error name
  -- becomes its label key outside the limited read: a subquery with a LIMIT is not flattened, so
  -- each row extracts the name from the error envelope once.
  WITH attempt_read AS MATERIALIZED (
    SELECT limited.task_id, limited.outcome, limited.occurred_at, limited.attempt_id,
           workhorse.stats_export_label_key_internal_v1(limited.error_name) AS error_name,
           limited.message
      FROM (
        SELECT recorded.task_id, recorded.outcome, recorded.occurred_at, recorded.attempt_id,
               CASE WHEN recorded.outcome IN (
                 'failed', 'retry', 'timeout', 'deadline_exceeded', 'lease_expired'
               ) THEN recorded.error->>'name' END AS error_name,
               CASE WHEN v_messages AND recorded.outcome IN (
                 'failed', 'retry', 'timeout', 'deadline_exceeded', 'lease_expired'
               ) THEN workhorse.stats_export_text_internal_v1(
                 left(recorded.error->>'message', c_message_bytes), c_message_bytes
               ) END AS message
          FROM workhorse.attempt_history recorded
         WHERE recorded.occurred_at >= v_obs_from AND recorded.occurred_at < v_now
         ORDER BY recorded.occurred_at DESC, recorded.attempt_id DESC
         LIMIT c_attempt_rows + 1
      ) limited
  ), attempt_kept AS (
    SELECT * FROM attempt_read ORDER BY occurred_at DESC, attempt_id DESC LIMIT c_attempt_rows
  ), bounds AS (
    SELECT count(*) > c_attempt_rows AS hit,
           (SELECT min(occurred_at) FROM attempt_kept) AS oldest,
           CASE WHEN count(*) > c_attempt_rows THEN min(attempt_read.occurred_at) END AS probe
      FROM attempt_read
  ), hour_bounds AS (
    SELECT GREATEST(
             -- The first hour boundary at or after the window start.
             CASE
               WHEN date_bin('1 hour', v_obs_from, c_origin) < v_obs_from
               THEN date_bin('1 hour', v_obs_from, c_origin) + interval '1 hour'
               ELSE date_bin('1 hour', v_obs_from, c_origin)
             END,
             -- The first hour boundary after the probe.
             date_bin('1 hour', bounds.probe, c_origin) + interval '1 hour'
           ) AS hour_from
      FROM bounds
  ), failing_task AS (
    -- One primary-key lookup of task for each failing row read. A join could scan the whole task
    -- table.
    SELECT attempt_kept.*,
           (SELECT ARRAY[
                     workhorse.stats_export_label_key_internal_v1(task.queue_name),
                     workhorse.stats_export_label_key_internal_v1(task.task_type),
                     CASE WHEN octet_length(task.queue_name) > c_key_bytes THEN task.queue_name END
                   ]
              FROM workhorse.task task WHERE task.id = attempt_kept.task_id) AS labels
      FROM attempt_kept
     WHERE attempt_kept.outcome IN (
       'failed', 'retry', 'timeout', 'deadline_exceeded', 'lease_expired'
     )
  ), failing AS (
    SELECT failing_task.outcome, failing_task.occurred_at, failing_task.attempt_id,
           failing_task.error_name,
           failing_task.message, failing_task.labels[1] AS raw_q, failing_task.labels[2] AS raw_t,
           failing_task.labels[3] AS stored_q
      FROM failing_task
     WHERE failing_task.labels IS NOT NULL
  ), new_queue AS (
    SELECT fresh.raw_q, fresh.stored_q
      FROM (
        SELECT failing.raw_q, min(failing.stored_q COLLATE "C") COLLATE "default" AS stored_q
          FROM failing
         WHERE NOT (v_kept ? failing.raw_q)
         GROUP BY failing.raw_q
      ) fresh
     ORDER BY fresh.raw_q COLLATE "C"
     LIMIT GREATEST(c_queue_rows - v_kept_count, 0)
  ), new_long AS (
    -- The new queues with a long name that has a settings row, as kept_long of the queue cap.
    SELECT new_queue.raw_q, new_queue.stored_q
      FROM new_queue
      CROSS JOIN LATERAL (
        SELECT 1 FROM workhorse.queue_control stored WHERE stored.queue_name = new_queue.stored_q
         UNION ALL
        SELECT 1 FROM workhorse.rate_limit_policy stored WHERE stored.queue_name = new_queue.stored_q
         UNION ALL
        SELECT 1 FROM workhorse.concurrency_policy stored WHERE stored.queue_name = new_queue.stored_q
        LIMIT 1
      ) found
     WHERE new_queue.stored_q IS NOT NULL
  ), failing_kind AS (
    SELECT failing.*,
           CASE
             WHEN NOT (v_kept ? failing.raw_q)
               AND failing.raw_q NOT IN (SELECT raw_q FROM new_queue) THEN 'queueOverflow'
             WHEN failing.raw_t = c_overflow_type THEN 'rollupOverflow'
             WHEN COALESCE((v_named -> failing.raw_q) ? failing.raw_t, false) THEN 'named'
             ELSE 'exportOverflow'
           END AS k
      FROM failing
  ), fine AS (
    SELECT CASE WHEN k = 'queueOverflow' THEN NULL ELSE raw_q END AS q, k,
           CASE WHEN k IN ('named', 'rollupOverflow') THEN raw_t END AS t,
           error_name, outcome, date_bin('1 hour', occurred_at, c_origin) AS hour,
           count(*) AS attempts, min(occurred_at) AS first_at, max(occurred_at) AS last_at,
           -- attempt_id breaks a tie of occurred_at, so the message kept is always the same one.
           CASE WHEN v_messages
             THEN (array_agg(message ORDER BY occurred_at DESC, attempt_id DESC))[1] END
             AS message
      FROM failing_kind
     GROUP BY 1, 2, 3, 4, 5, 6
  ), fine_total AS (
    SELECT fine.*,
           sum(fine.attempts) OVER (PARTITION BY fine.q, fine.k, fine.t, fine.error_name)
             AS name_attempts
      FROM fine
  ), fine_pair AS (
    SELECT fine_total.*,
           dense_rank() OVER (
             PARTITION BY fine_total.q, fine_total.k, fine_total.t
             ORDER BY fine_total.name_attempts DESC, fine_total.error_name COLLATE "C" NULLS FIRST
           ) AS pair_position
      FROM fine_total
  ), fine_export AS (
    SELECT fine_pair.*,
           sum(fine_pair.attempts) FILTER (WHERE fine_pair.pair_position <= c_pair_errors)
             OVER (PARTITION BY fine_pair.error_name) AS export_attempts
      FROM fine_pair
  ), fine_identity AS (
    SELECT fine_export.*,
           CASE WHEN fine_export.pair_position <= c_pair_errors THEN dense_rank() OVER (
             PARTITION BY fine_export.pair_position <= c_pair_errors
             ORDER BY fine_export.export_attempts DESC,
                      fine_export.error_name COLLATE "C" NULLS FIRST
           ) END AS name_id
      FROM fine_export
  ), named_count AS (
    -- cap_hit: more than 1,999 identities, so the cap folded some of them into the overflow
    -- identity. coverage.tables.errorNames.limitHit reports it.
    SELECT LEAST(COALESCE(max(name_id), 0), c_error_names - 1) AS n,
           COALESCE(max(name_id), 0) >= c_error_names AS cap_hit
      FROM fine_identity
  ), identified AS (
    SELECT fine_identity.*,
           fine_identity.name_id IS NULL OR fine_identity.name_id >= c_error_names AS overflow,
           CASE
             WHEN fine_identity.name_id IS NULL OR fine_identity.name_id >= c_error_names
               THEN named_count.n + 1
             ELSE fine_identity.name_id
           END AS error_id
      FROM fine_identity, named_count
  ), error_row AS (
    -- position: the place of the row in v_errors and of its message in v_error_messages. The CTE
    -- has two readers, so PostgreSQL computes it once and both see the same numbers.
    SELECT q, k, t, error_id, outcome, sum(attempts) AS attempts, min(first_at) AS first_at,
           max(last_at) AS last_at,
           CASE WHEN bool_or(overflow) THEN NULL
             ELSE (array_agg(message ORDER BY last_at DESC))[1] END AS message,
           row_number() OVER () AS position
      FROM identified
     GROUP BY q, k, t, error_id, outcome
  ), hour_row AS (
    SELECT identified.hour, q, k, t, error_id, sum(attempts) AS attempts
      FROM identified, hour_bounds
     WHERE identified.hour >= hour_bounds.hour_from AND identified.hour < v_hour_to
     GROUP BY 1, 2, 3, 4, 5
  ), error_name_row AS (
    SELECT DISTINCT error_id, overflow, CASE WHEN overflow THEN NULL ELSE error_name END AS n
      FROM identified
  )
  SELECT COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
                    'q', q, 'k', k, 't', t, 'e', error_id, 'o', outcome,
                    'a', attempts, 'f', first_at, 'l', last_at
                  ) ORDER BY position)
             FROM error_row
         ), '[]'::jsonb),
         (SELECT array_agg(message ORDER BY position) FROM error_row),
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
                    'h', hour, 'q', q, 'k', k, 't', t, 'e', error_id, 'a', attempts
                  ))
             FROM hour_row
         ), '[]'::jsonb),
         COALESCE((
           SELECT jsonb_agg(jsonb_build_array(
                    error_id,
                    CASE
                      WHEN overflow THEN 'overflow'
                      WHEN n IN (
                        'DeadlineExceeded', 'DependencyCanceled', 'DependencyFailed',
                        'ExecutionTimeout', 'LeaseExpired', 'RedactedTaskError'
                      ) THEN 'builtin'
                      ELSE 'application'
                    END,
                    workhorse.stats_export_text_internal_v1(n, c_label_bytes)
                  ) ORDER BY error_id)
             FROM error_name_row
         ), '[]'::jsonb),
         LEAST((SELECT count(*) FROM attempt_read), c_attempt_rows),
         (SELECT hit FROM bounds),
         (SELECT oldest FROM bounds),
         (SELECT hour_from FROM hour_bounds),
         COALESCE((SELECT jsonb_object_agg(raw_q, true) FROM new_queue), '{}'::jsonb),
         EXISTS (SELECT 1 FROM failing_kind WHERE k = 'queueOverflow'),
         COALESCE((SELECT cap_hit FROM named_count), false),
         COALESCE((SELECT array_agg(raw_q ORDER BY raw_q COLLATE "C") FROM new_long), '{}'),
         COALESCE((SELECT array_agg(stored_q ORDER BY raw_q COLLATE "C") FROM new_long), '{}')
    INTO v_errors, v_error_messages, v_hourly, v_error_names, v_attempt_read, v_attempt_hit, v_attempt_oldest,
         v_hour_from, v_attempt_queues, v_attempt_dropped, v_error_cap_hit, v_add_keys, v_add_names;
  IF v_hour_from > v_hour_to THEN
    v_hour_from := v_hour_to;
  END IF;
  v_kept := v_kept || v_attempt_queues;
  v_long_keys := v_long_keys || v_add_keys;
  v_long_names := v_long_names || v_add_names;
  v_queue_dropped := v_queue_dropped OR v_attempt_dropped;

  -- Budgets in name order with a hard row limit. Only the first 100 budgets go into the lateral
  -- lease read, and each lease read stops at its limit before the expiry filter. The token bucket
  -- of each exported budget with a rate is one primary-key lookup; a join could read every bucket.
  WITH budget_read AS MATERIALIZED (
    SELECT budget.*, row_number() OVER (ORDER BY budget.budget_name) AS position
      FROM (
        SELECT * FROM workhorse.budget ORDER BY budget_name LIMIT c_small_rows + 1
      ) budget
  ), budget_kept AS MATERIALIZED (
    SELECT * FROM budget_read WHERE budget_read.position <= c_small_rows
  ), budget_status AS MATERIALIZED (
    SELECT budget_read.budget_name, lease.read_entries, lease.active
      FROM (
        SELECT budget_read.budget_name FROM budget_read
         WHERE budget_read.position <= c_budget_status
      ) budget_read
      CROSS JOIN LATERAL (
        SELECT count(*) AS read_entries,
               count(*) FILTER (WHERE entry.expires_at > v_now) AS active
          FROM (
            SELECT runtime.expires_at
              FROM workhorse.task_runtime runtime
             WHERE runtime.state = 'active' AND runtime.budget_name = budget_read.budget_name
             ORDER BY runtime.budget_name, runtime.task_id
             LIMIT c_budget_leases
          ) entry
      ) lease
  ), budget_row AS (
    SELECT budget_kept.*,
           CASE WHEN budget_kept.rate_limit IS NULL THEN NULL ELSE LEAST(
             budget_kept.rate_burst::numeric,
             COALESCE(
               bucket.tokens + GREATEST(
                 0::numeric, extract(epoch FROM v_now - bucket.refilled_at) * 1000
               ) * budget_kept.rate_limit::numeric / budget_kept.rate_interval_ms::numeric,
               budget_kept.rate_burst::numeric
             )
           ) END AS available_tokens,
           status.read_entries, status.active
      FROM budget_kept
      LEFT JOIN LATERAL (
        SELECT stored.tokens, stored.refilled_at
          FROM workhorse.budget_bucket stored
         WHERE budget_kept.rate_limit IS NOT NULL
           AND stored.budget_name = budget_kept.budget_name
         LIMIT 1
      ) bucket ON true
      LEFT JOIN budget_status status ON status.budget_name = budget_kept.budget_name
  )
  -- n and s: the keys of the budget name and the namespace, for the budgetId and the namespaceId
  -- that the assembly gives them. v: the cells before those two ids. The lease and bucket reads
  -- above compare the stored budget name.
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'n', workhorse.stats_export_label_key_internal_v1(budget_name),
           's', workhorse.stats_export_label_key_internal_v1(namespace),
           'v', jsonb_build_array(
             workhorse.stats_export_text_internal_v1(budget_name, c_label_bytes),
             max_active, rate_limit, rate_interval_ms, rate_burst,
             workhorse.stats_export_text_internal_v1('sync:' || namespace, c_label_bytes),
             workhorse.dashboard_iso_v1(updated_at),
             round(available_tokens, 3),
             active,
             COALESCE(read_entries >= c_budget_leases, false),
             position <= c_budget_status
           )
         ) ORDER BY budget_name COLLATE "C"), '[]'::jsonb),
         (SELECT count(*) FROM budget_read) > c_small_rows
    INTO v_budgets, v_budget_hit
    FROM budget_row;

  -- Queues: the kept queues, numbered in byte order of the label key. The settings of each one are
  -- read by primary key. The live worker counts come from the full queue list of each live worker:
  -- the grouped rows of stats_export_worker_queues_internal_v1, joined to the kept queues only.
  -- rn and cn are the keys of the namespaces of the two policies, for the namespaceIds that the
  -- assembly gives them. r holds the default retry policy cells of the queue (ADR 0130).
  --
  -- Each settings row is one primary-key read with the stored name of the queue. A key of at most
  -- c_key_bytes bytes is the stored name. A longer key is not a stored name: its stored name is at
  -- the same place in v_long_names as the key in v_long_keys, and a long key that is not there has
  -- no settings row. The admission shards are read by the stored name of the rate limit row.
  WITH queue_numbered AS (
    SELECT kept.name, row_number() OVER (ORDER BY kept.name COLLATE "C") AS queue_id,
           CASE WHEN octet_length(kept.name) <= c_key_bytes THEN kept.name
             ELSE long.stored_name END AS stored_name
      FROM jsonb_object_keys(v_kept) kept(name)
      LEFT JOIN unnest(v_long_keys, v_long_names) long(name, stored_name)
        ON long.name = kept.name
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', queue.queue_id,
           'q', queue.name,
           'tier', COALESCE(control.tier, 'full'),
           'controlAt', control.updated_at,
           'rn', workhorse.stats_export_label_key_internal_v1(rate.namespace),
           'cn', workhorse.stats_export_label_key_internal_v1(concurrency.namespace),
           'v', jsonb_build_array(
             queue.queue_id,
             workhorse.stats_export_text_internal_v1(queue.name, c_label_bytes),
             COALESCE(control.tier, 'full'),
             NULL, NULL, NULL,
             COALESCE(control.paused, false),
             CASE WHEN control.queue_name IS NULL THEN 'default' ELSE 'operator' END,
             workhorse.dashboard_iso_v1(control.updated_at),
             CASE WHEN control.tier = 'fast' THEN control.record_attempts END,
             CASE WHEN control.tier = 'fast' THEN control.record_claims END,
             rate.rate_limit, rate.rate_interval_ms, rate.rate_burst,
             rate.per_key_limit, rate.per_key_interval_ms, rate.per_key_burst,
             workhorse.stats_export_text_internal_v1('sync:' || rate.namespace, c_label_bytes),
             workhorse.dashboard_iso_v1(rate.updated_at),
             CASE WHEN rate.queue_name IS NOT NULL THEN round(LEAST(
               rate.rate_burst::numeric, COALESCE(tokens.tokens, rate.rate_burst::numeric)
             ), 3) END,
             concurrency.max_active, concurrency.max_active_per_key,
             workhorse.stats_export_text_internal_v1(
               'sync:' || concurrency.namespace, c_label_bytes
             ),
             workhorse.dashboard_iso_v1(concurrency.updated_at),
             COALESCE(served.workers, 0),
             COALESCE(served.slots, 0)
           ),
           'r', jsonb_build_array(
             control.default_retry_policy,
             CASE WHEN control.default_retry_policy IS NOT NULL THEN 'operator' END,
             workhorse.dashboard_iso_v1(control.default_retry_policy_updated_at)
           )
         ) ORDER BY queue.queue_id), '[]'::jsonb),
         COALESCE(jsonb_object_agg(queue.name, queue.queue_id), '{}'::jsonb)
    INTO v_queues, v_queue_ids
    FROM queue_numbered queue
    LEFT JOIN workhorse.stats_export_worker_queues_internal_v1(v_now) served
      ON served.queue_name = queue.name
    LEFT JOIN LATERAL (
      SELECT stored.* FROM workhorse.queue_control stored
       WHERE stored.queue_name = queue.stored_name
      LIMIT 1
    ) control ON true
    LEFT JOIN LATERAL (
      SELECT stored.* FROM workhorse.rate_limit_policy stored
       WHERE stored.queue_name = queue.stored_name
      LIMIT 1
    ) rate ON true
    LEFT JOIN LATERAL (
      SELECT stored.* FROM workhorse.concurrency_policy stored
       WHERE stored.queue_name = queue.stored_name
      LIMIT 1
    ) concurrency ON true
    LEFT JOIN LATERAL (
      -- The arithmetic of the rate_limits read of queue_health_v1, refilled to generatedAt.
      SELECT sum(LEAST(shard_row.share::numeric, COALESCE(
               shard_row.tokens + GREATEST(
                 0::numeric, extract(epoch FROM v_now - shard_row.refilled_at) * 1000
               ) * rate.rate_limit::numeric * shard_row.share
                 / (rate.rate_interval_ms::numeric * rate.rate_burst),
               shard_row.share::numeric
             ))) AS tokens
        FROM (
          SELECT stored.tokens, stored.refilled_at,
                 rate.rate_burst / count(*) OVER ()
                   + ((row_number() OVER (ORDER BY stored.shard) - 1)
                      < rate.rate_burst % count(*) OVER ())::integer AS share
            FROM workhorse.admission_shard stored
           WHERE stored.queue_name = rate.queue_name
        ) shard_row
    ) tokens ON rate.queue_name IS NOT NULL;

  -- Policies: one row per field, with the source rule of dashboard_settings_v1.
  WITH field AS (
    SELECT * FROM (VALUES
      -- A time zone name has no length check in the table, so it gets the label cut. A valid
      -- name is shorter and does not change.
      (1, 'maintenance', 'timezone', 'timezone',
        to_jsonb(workhorse.stats_export_text_internal_v1(v_maintenance.timezone, c_label_bytes)),
        to_jsonb(workhorse.stats_export_text_internal_v1(
          v_maintenance.application_timezone, c_label_bytes
        ))),
      (2, 'maintenance', 'partitionPreparationIntervalMs', 'partition_preparation_interval_ms',
        to_jsonb(v_maintenance.partition_preparation_interval_ms),
        to_jsonb(v_maintenance.application_partition_preparation_interval_ms)),
      (3, 'maintenance', 'terminalCleanupIntervalMs', 'terminal_cleanup_interval_ms',
        to_jsonb(v_maintenance.terminal_cleanup_interval_ms),
        to_jsonb(v_maintenance.application_terminal_cleanup_interval_ms)),
      (4, 'maintenance', 'historyRetentionLocalTime', 'history_retention_local_time',
        to_jsonb(to_char(v_maintenance.history_retention_local_time, 'HH24:MI')),
        to_jsonb(to_char(v_maintenance.application_history_retention_local_time, 'HH24:MI'))),
      (5, 'maintenance', 'statisticsRollupIntervalMs', 'statistics_rollup_interval_ms',
        to_jsonb(v_maintenance.statistics_rollup_interval_ms),
        to_jsonb(v_maintenance.application_statistics_rollup_interval_ms)),
      (6, 'maintenance', 'statisticsGroupLimit', 'statistics_group_limit',
        to_jsonb(v_maintenance.statistics_group_limit),
        to_jsonb(v_maintenance.application_statistics_group_limit)),
      (7, 'maintenance', 'statisticsRecomputeBuckets', 'statistics_recompute_buckets',
        to_jsonb(v_maintenance.statistics_recompute_buckets),
        to_jsonb(v_maintenance.application_statistics_recompute_buckets)),
      (8, 'retention', 'taskIdentityRetentionDays', 'task_identity_retention_days',
        to_jsonb(v_retention.task_identity_retention_days),
        to_jsonb(v_retention.application_task_identity_retention_days)),
      (9, 'retention', 'terminalOutcomeRetentionDays', 'terminal_outcome_retention_days',
        to_jsonb(v_retention.terminal_outcome_retention_days),
        to_jsonb(v_retention.application_terminal_outcome_retention_days)),
      (10, 'retention', 'taskEventRetentionDays', 'task_event_retention_days',
        to_jsonb(v_retention.task_event_retention_days),
        to_jsonb(v_retention.application_task_event_retention_days)),
      (11, 'retention', 'attemptHistoryRetentionDays', 'attempt_history_retention_days',
        to_jsonb(v_retention.attempt_history_retention_days),
        to_jsonb(v_retention.application_attempt_history_retention_days)),
      (12, 'retention', 'scheduleOccurrenceRetentionDays', 'schedule_occurrence_retention_days',
        to_jsonb(v_retention.schedule_occurrence_retention_days),
        to_jsonb(v_retention.application_schedule_occurrence_retention_days)),
      (13, 'retention', 'statisticsRetentionDays', 'statistics_retention_days',
        to_jsonb(v_retention.statistics_retention_days),
        to_jsonb(v_retention.application_statistics_retention_days)),
      (14, 'retention', 'terminalTaskPruneLimit', 'terminal_task_prune_limit',
        to_jsonb(v_retention.terminal_task_prune_limit),
        to_jsonb(v_retention.application_terminal_task_prune_limit)),
      (15, 'retention', 'historyPartitionsPerPass', 'history_partitions_per_pass',
        to_jsonb(v_retention.history_partitions_per_pass),
        to_jsonb(v_retention.application_history_partitions_per_pass)),
      (16, 'retention', 'defaultPartitionRowsPerPass', 'default_partition_rows_per_pass',
        to_jsonb(v_retention.default_partition_rows_per_pass),
        to_jsonb(v_retention.application_default_partition_rows_per_pass)),
      (17, 'retention', 'occurrenceRowsPerPass', 'occurrence_rows_per_pass',
        to_jsonb(v_retention.occurrence_rows_per_pass),
        to_jsonb(v_retention.application_occurrence_rows_per_pass)),
      (18, 'retention', 'statisticsRowsPerPass', 'statistics_rows_per_pass',
        to_jsonb(v_retention.statistics_rows_per_pass),
        to_jsonb(v_retention.application_statistics_rows_per_pass)),
      (19, 'queueHealth', 'promotionLagMs', 'promotion_lag_ms',
        to_jsonb(v_health.promotion_lag_ms), to_jsonb(v_health.application_promotion_lag_ms)),
      (20, 'queueHealth', 'rollupStalledLagMs', 'rollup_stalled_lag_ms',
        to_jsonb(v_health.rollup_stalled_lag_ms),
        to_jsonb(v_health.application_rollup_stalled_lag_ms)),
      (21, 'queueHealth', 'rowRetentionLagMs', 'row_retention_lag_ms',
        to_jsonb(v_health.row_retention_lag_ms),
        to_jsonb(v_health.application_row_retention_lag_ms)),
      (22, 'queueHealth', 'partitionRetentionLagMs', 'partition_retention_lag_ms',
        to_jsonb(v_health.partition_retention_lag_ms),
        to_jsonb(v_health.application_partition_retention_lag_ms)),
      (23, 'queueHealth', 'eligibleHistoryPartitions', 'eligible_history_partitions',
        to_jsonb(v_health.eligible_history_partitions),
        to_jsonb(v_health.application_eligible_history_partitions)),
      (24, 'queueHealth', 'terminalCleanupBacklogMs', 'terminal_cleanup_backlog_ms',
        to_jsonb(v_health.terminal_cleanup_backlog_ms),
        to_jsonb(v_health.application_terminal_cleanup_backlog_ms))
    ) field(position, policy, wire_name, column_name, value, application_value)
  ), sourced AS (
    SELECT field.*,
           CASE WHEN field.column_name = ANY(CASE field.policy
             WHEN 'maintenance' THEN v_maintenance.operator_overrides
             WHEN 'retention' THEN v_retention.operator_overrides
             ELSE v_health.operator_overrides END
           ) THEN 'operator' ELSE 'application' END AS source,
           CASE field.policy
             WHEN 'maintenance' THEN v_maintenance.operator_audit
             WHEN 'retention' THEN v_retention.operator_audit
           END -> field.column_name AS audit
      FROM field
  )
  SELECT jsonb_agg(jsonb_build_array(
           policy, wire_name, COALESCE(value, 'null'::jsonb), source,
           COALESCE(application_value, 'null'::jsonb),
           CASE WHEN audit->>'action' = CASE source WHEN 'operator' THEN 'override' ELSE 'revert' END
             THEN workhorse.dashboard_iso_v1((audit->>'changedAt')::timestamptz) END,
           CASE WHEN policy = 'queueHealth' THEN workhorse.dashboard_iso_v1(v_health.updated_at) END
         ) ORDER BY position)
    INTO v_policies
    FROM sourced;

  -- Column metadata of each table, in the order of the column fixture
  -- dashboard/v1/stats-export-v1.json.
  SELECT jsonb_object_agg(columns.table_name, columns.list)
    INTO v_columns
    FROM (
      SELECT spec.table_name, jsonb_agg(jsonb_build_object(
               'name', spec.name, 'type', spec.type, 'unit', spec.unit, 'grain', spec.grain,
               'nullable', spec.nullable
             ) ORDER BY spec.position) AS list
        FROM (VALUES
          ('pairs', 1, 'pairId', 'integer', 'none', 'none', false),
          ('pairs', 2, 'queue', 'text', 'none', 'none', true),
          ('pairs', 3, 'taskType', 'text', 'none', 'none', true),
          ('pairs', 4, 'pairKind', 'text', 'none', 'none', false),
          ('pairs', 5, 'queueId', 'integer', 'none', 'none', true),
          ('pairs', 6, 'taskTypeId', 'integer', 'none', 'none', true),
          ('stats', 1, 'bucketStart', 'timestamp', 'timestamp', 'none', false),
          ('stats', 2, 'pairId', 'integer', 'none', 'none', false),
          ('stats', 3, 'enqueued', 'integer', 'count', 'task', false),
          ('stats', 4, 'taskSucceeded', 'integer', 'count', 'task', false),
          ('stats', 5, 'taskFailed', 'integer', 'count', 'task', false),
          ('stats', 6, 'taskCanceled', 'integer', 'count', 'task', false),
          ('stats', 7, 'attempts', 'integer', 'count', 'attempt', false),
          ('stats', 8, 'attemptSucceeded', 'integer', 'count', 'attempt', false),
          ('stats', 9, 'attemptFailed', 'integer', 'count', 'attempt', false),
          ('stats', 10, 'attemptRetry', 'integer', 'count', 'attempt', false),
          ('stats', 11, 'attemptLeaseExpired', 'integer', 'count', 'attempt', false),
          ('stats', 12, 'attemptCanceled', 'integer', 'count', 'attempt', false),
          ('stats', 13, 'attemptDeadlineOrTimeout', 'integer', 'count', 'attempt', false),
          ('stats', 14, 'attemptDurationMeanMs', 'number', 'ms', 'attempt', true),
          ('stats', 15, 'retryRatio', 'number', 'ratio', 'attempt', true),
          ('stats', 16, 'waitP50Ms', 'number', 'ms', 'task', true),
          ('stats', 17, 'waitP95Ms', 'number', 'ms', 'task', true),
          ('stats', 18, 'waitP99Ms', 'number', 'ms', 'task', true),
          ('queues', 1, 'queueId', 'integer', 'none', 'none', false),
          ('queues', 2, 'queue', 'text', 'none', 'none', false),
          ('queues', 3, 'tier', 'text', 'none', 'none', false),
          ('queues', 4, 'tierInWindow', 'text', 'none', 'none', false),
          ('queues', 5, 'attemptCoverage', 'text', 'none', 'none', false),
          ('queues', 6, 'waitCoverage', 'text', 'none', 'none', false),
          ('queues', 7, 'paused', 'boolean', 'none', 'none', false),
          ('queues', 8, 'controlSource', 'text', 'none', 'none', false),
          ('queues', 9, 'controlUpdatedAt', 'timestamp', 'timestamp', 'none', true),
          ('queues', 10, 'recordAttempts', 'boolean', 'none', 'none', true),
          ('queues', 11, 'recordClaims', 'boolean', 'none', 'none', true),
          ('queues', 12, 'rateLimit', 'integer', 'count', 'task', true),
          ('queues', 13, 'rateIntervalMs', 'integer', 'ms', 'none', true),
          ('queues', 14, 'rateBurst', 'integer', 'count', 'task', true),
          ('queues', 15, 'perKeyLimit', 'integer', 'count', 'task', true),
          ('queues', 16, 'perKeyIntervalMs', 'integer', 'ms', 'none', true),
          ('queues', 17, 'perKeyBurst', 'integer', 'count', 'task', true),
          ('queues', 18, 'rateLimitSource', 'text', 'none', 'none', true),
          ('queues', 19, 'rateLimitUpdatedAt', 'timestamp', 'timestamp', 'none', true),
          ('queues', 20, 'availableTokens', 'number', 'count', 'task', true),
          ('queues', 21, 'maxActive', 'integer', 'count', 'task', true),
          ('queues', 22, 'maxActivePerKey', 'integer', 'count', 'task', true),
          ('queues', 23, 'concurrencySource', 'text', 'none', 'none', true),
          ('queues', 24, 'concurrencyUpdatedAt', 'timestamp', 'timestamp', 'none', true),
          ('queues', 25, 'liveWorkers', 'integer', 'count', 'none', false),
          ('queues', 26, 'liveWorkerSlots', 'integer', 'count', 'none', false),
          ('queues', 27, 'rateLimitNamespaceId', 'integer', 'none', 'none', true),
          ('queues', 28, 'concurrencyNamespaceId', 'integer', 'none', 'none', true),
          ('queues', 29, 'defaultRetryPolicy', 'json', 'none', 'none', true),
          ('queues', 30, 'defaultRetryPolicySource', 'text', 'none', 'none', true),
          ('queues', 31, 'defaultRetryPolicyUpdatedAt', 'timestamp', 'timestamp', 'none', true),
          ('backlog', 1, 'pairId', 'integer', 'none', 'none', false),
          ('backlog', 2, 'ready', 'integer', 'count', 'task', false),
          ('backlog', 3, 'scheduled', 'integer', 'count', 'task', false),
          ('backlog', 4, 'waiting', 'integer', 'count', 'task', false),
          ('backlog', 5, 'blocked', 'integer', 'count', 'task', false),
          ('backlog', 6, 'active', 'integer', 'count', 'task', false),
          ('backlog', 7, 'oldestReadyAgeMs', 'integer', 'ms', 'task', true),
          ('budgets', 1, 'budget', 'text', 'none', 'none', false),
          ('budgets', 2, 'maxActive', 'integer', 'count', 'task', true),
          ('budgets', 3, 'rateLimit', 'integer', 'count', 'task', true),
          ('budgets', 4, 'rateIntervalMs', 'integer', 'ms', 'none', true),
          ('budgets', 5, 'rateBurst', 'integer', 'count', 'task', true),
          ('budgets', 6, 'source', 'text', 'none', 'none', false),
          ('budgets', 7, 'updatedAt', 'timestamp', 'timestamp', 'none', false),
          ('budgets', 8, 'availableTokens', 'number', 'count', 'task', true),
          ('budgets', 9, 'activeNow', 'integer', 'count', 'task', true),
          ('budgets', 10, 'activeNowLowerBound', 'boolean', 'none', 'none', false),
          ('budgets', 11, 'statusAvailable', 'boolean', 'none', 'none', false),
          ('budgets', 12, 'budgetId', 'integer', 'none', 'none', false),
          ('budgets', 13, 'namespaceId', 'integer', 'none', 'none', false),
          ('policies', 1, 'policy', 'text', 'none', 'none', false),
          ('policies', 2, 'field', 'text', 'none', 'none', false),
          ('policies', 3, 'value', 'json', 'none', 'none', true),
          ('policies', 4, 'source', 'text', 'none', 'none', false),
          ('policies', 5, 'applicationValue', 'json', 'none', 'none', true),
          ('policies', 6, 'changedAt', 'timestamp', 'timestamp', 'none', true),
          ('policies', 7, 'rowUpdatedAt', 'timestamp', 'timestamp', 'none', true),
          ('taskSettings', 1, 'pairId', 'integer', 'none', 'none', false),
          ('taskSettings', 2, 'combination', 'text', 'none', 'none', false),
          ('taskSettings', 3, 'maxAttempts', 'integer', 'count', 'attempt', true),
          ('taskSettings', 4, 'retryPolicy', 'json', 'none', 'none', true),
          ('taskSettings', 5, 'executionTimeoutMs', 'integer', 'ms', 'attempt', true),
          ('taskSettings', 6, 'hasDeadline', 'boolean', 'none', 'task', true),
          ('taskSettings', 7, 'priority', 'integer', 'none', 'task', true),
          ('taskSettings', 8, 'budget', 'text', 'none', 'none', true),
          ('taskSettings', 9, 'tasks', 'integer', 'count', 'task', false),
          ('taskSettings', 10, 'source', 'text', 'none', 'none', false),
          ('taskSettings', 11, 'budgetId', 'integer', 'none', 'none', true),
          ('taskSettings', 12, 'budgetCost', 'integer', 'count', 'none', true),
          ('keySpread', 1, 'pairId', 'integer', 'none', 'none', false),
          ('keySpread', 2, 'tasks', 'integer', 'count', 'task', false),
          ('keySpread', 3, 'tasksWithoutKey', 'integer', 'count', 'task', false),
          ('keySpread', 4, 'distinctKeys', 'integer', 'count', 'none', false),
          ('keySpread', 5, 'topKeyShare', 'number', 'ratio', 'task', true),
          ('errorNames', 1, 'errorId', 'integer', 'none', 'none', false),
          ('errorNames', 2, 'errorKind', 'text', 'none', 'none', false),
          ('errorNames', 3, 'errorName', 'text', 'none', 'none', true),
          ('errors', 1, 'pairId', 'integer', 'none', 'none', false),
          ('errors', 2, 'errorId', 'integer', 'none', 'none', false),
          ('errors', 3, 'outcome', 'text', 'none', 'none', false),
          ('errors', 4, 'attempts', 'integer', 'count', 'attempt', false),
          ('errors', 5, 'firstAt', 'timestamp', 'timestamp', 'none', false),
          ('errors', 6, 'lastAt', 'timestamp', 'timestamp', 'none', false),
          ('errors', 7, 'message', 'text', 'none', 'none', true),
          ('errorsHourly', 1, 'hourStart', 'timestamp', 'timestamp', 'none', false),
          ('errorsHourly', 2, 'pairId', 'integer', 'none', 'none', false),
          ('errorsHourly', 3, 'errorId', 'integer', 'none', 'none', false),
          ('errorsHourly', 4, 'attempts', 'integer', 'count', 'attempt', false),
          ('workers', 1, 'worker', 'text', 'none', 'none', false),
          ('workers', 2, 'queueIds', 'integer[]', 'none', 'none', false),
          ('workers', 3, 'queuesTruncated', 'boolean', 'none', 'none', false),
          ('workers', 4, 'concurrency', 'integer', 'count', 'attempt', false),
          ('workers', 5, 'activeSlots', 'integer', 'count', 'attempt', false),
          ('workers', 6, 'draining', 'boolean', 'none', 'none', false),
          ('workers', 7, 'leaseMs', 'integer', 'ms', 'none', false),
          ('workers', 8, 'heartbeatMs', 'integer', 'ms', 'none', false),
          ('workers', 9, 'pollMs', 'integer', 'ms', 'none', false),
          ('workers', 10, 'lastSeenAt', 'timestamp', 'timestamp', 'none', false),
          ('workers', 11, 'reportSource', 'text', 'none', 'none', false),
          ('workers', 12, 'paused', 'boolean', 'none', 'none', false),
          ('workers', 13, 'pausedSource', 'text', 'none', 'none', false)
        ) spec(table_name, position, name, type, unit, grain, nullable)
       GROUP BY spec.table_name
    ) columns;

  -- Assembly. Pair identities get their export-local numbers, the size budget cuts rows in its
  -- fixed order, and the coverage follows the rows kept. Each row refers to its pair by one jsonb
  -- key [queue, pairKind, taskType], so every join to the pairs is a hash join on one column.
  WITH stat_in AS (
    SELECT (row->>'b')::timestamptz AS bucket,
           jsonb_build_array(row->>'q', row->>'k', row->>'t') AS key, row->'v' AS v
      FROM jsonb_array_elements(v_stats) row
  ), backlog_in AS (
    -- The live rows, already folded into one row for each export pair by the stats statement.
    SELECT jsonb_build_array(backlog.q, backlog.k, backlog.t) AS key,
           backlog.ready, backlog.scheduled, backlog.waiting, backlog.blocked, backlog.active,
           backlog.oldest
      FROM jsonb_to_recordset(v_backlog) AS backlog(
        q text, k text, t text, ready bigint, scheduled bigint, waiting bigint, blocked bigint,
        active bigint, oldest timestamptz
      )
  ), setting_in AS (
    SELECT jsonb_build_array(row->>'q', row->>'k', row->>'t') AS key, row->'v' AS v,
           row->>'bn' AS budget_name, row->'bc' AS budget_cost
      FROM jsonb_array_elements(v_settings) row
  ), spread_in AS (
    SELECT jsonb_build_array(row->>'q', row->>'k', row->>'t') AS key, row->'v' AS v
      FROM jsonb_array_elements(v_spread) row
  ), error_in AS (
    -- ROWS FROM reads each v_errors row with the message at the same place in v_error_messages.
    SELECT jsonb_build_array(row->>'q', row->>'k', row->>'t') AS key,
           (row->>'e')::bigint AS error_id, row->>'o' AS outcome,
           (row->>'a')::bigint AS attempts, (row->>'f')::timestamptz AS first_at,
           (row->>'l')::timestamptz AS last_at, message
      FROM ROWS FROM (
        jsonb_array_elements(v_errors), unnest(v_error_messages)
      ) AS error_row(row, message)
  ), hourly_in AS (
    SELECT (row->>'h')::timestamptz AS hour,
           jsonb_build_array(row->>'q', row->>'k', row->>'t') AS key,
           (row->>'e')::bigint AS error_id, (row->>'a')::bigint AS attempts
      FROM jsonb_array_elements(v_hourly) row
  ), pair_key AS (
    SELECT DISTINCT key FROM (
      SELECT key FROM stat_in
      UNION ALL SELECT key FROM backlog_in
      UNION ALL SELECT key FROM setting_in
      UNION ALL SELECT key FROM spread_in
      UNION ALL SELECT key FROM error_in
      UNION ALL SELECT key FROM hourly_in
    ) keys
  ), pair_label AS (
    SELECT key, key->>0 AS q, key->>1 AS k, key->>2 AS t FROM pair_key
  ), pair AS (
    SELECT pair_label.*,
           row_number() OVER (
             ORDER BY q COLLATE "C" NULLS LAST, k COLLATE "C", t COLLATE "C" NULLS FIRST
           ) AS id,
           (v_queue_ids ->> q)::bigint AS queue_id,
           CASE WHEN t IS NOT NULL THEN dense_rank() OVER (
             PARTITION BY t IS NULL ORDER BY t COLLATE "C"
           ) END AS type_id
      FROM pair_label
  ), budget_number AS (
    -- budgetId: export-local, in byte order of the key of the stored budget name, over the budgets
    -- and the taskSettings rows, before any cut. Two budgets that are equal after the label cut
    -- keep two ids.
    SELECT names.name, row_number() OVER (ORDER BY names.name COLLATE "C") AS id
      FROM (
        SELECT budget->>'n' AS name FROM jsonb_array_elements(v_budgets) budget
        UNION
        SELECT setting_in.budget_name FROM setting_in WHERE setting_in.budget_name IS NOT NULL
      ) names
  ), namespace_number AS (
    -- namespaceId: export-local, in byte order of the key of the stored namespace, over the budgets
    -- and the rate limit and concurrency policies of the kept queues, before any cut.
    SELECT names.name, row_number() OVER (ORDER BY names.name COLLATE "C") AS id
      FROM (
        SELECT budget->>'s' AS name FROM jsonb_array_elements(v_budgets) budget
        UNION
        SELECT queue->>'rn' FROM jsonb_array_elements(v_queues) queue WHERE queue->>'rn' IS NOT NULL
        UNION
        SELECT queue->>'cn' FROM jsonb_array_elements(v_queues) queue WHERE queue->>'cn' IS NOT NULL
      ) names
  ), queue_in AS (
    -- Each queue with its cells, the namespaceIds of its two policies, and its default retry policy.
    SELECT queue,
           (queue->'v') || jsonb_build_array(rate_ns.id, concurrency_ns.id) || (queue->'r') AS cells
      FROM jsonb_array_elements(v_queues) queue
      LEFT JOIN namespace_number rate_ns ON rate_ns.name = queue->>'rn'
      LEFT JOIN namespace_number concurrency_ns ON concurrency_ns.name = queue->>'cn'
  ), budget_out AS (
    SELECT (budget->'v') || jsonb_build_array(budget_ns.id, namespace_ns.id) AS cells,
           budget->>'n' AS name
      FROM jsonb_array_elements(v_budgets) budget
      JOIN budget_number budget_ns ON budget_ns.name = budget->>'n'
      JOIN namespace_number namespace_ns ON namespace_ns.name = budget->>'s'
  ), cut_unit AS (
    -- Each row that the size budget can cut, with its serialized size and its place in the cut
    -- order: error hours oldest first, stats buckets oldest first, errors with the fewest attempts
    -- first, then the other rows and the highest pairs of taskSettings and keySpread.
    SELECT 1 AS stage, extract(epoch FROM hourly_in.hour)::numeric AS unit,
           'errorsHourly' AS table_name,
           jsonb_build_array(
             workhorse.dashboard_iso_v1(hourly_in.hour), pair.id, hourly_in.error_id,
             hourly_in.attempts
           ) AS cells,
           hourly_in.hour AS at_time, pair.id AS pair_id
      FROM hourly_in
      JOIN pair ON pair.key = hourly_in.key
     UNION ALL
    SELECT 2, extract(epoch FROM stat_in.bucket)::numeric, 'stats',
           jsonb_build_array(workhorse.dashboard_iso_v1(stat_in.bucket), pair.id) || stat_in.v,
           stat_in.bucket, pair.id
      FROM stat_in
      JOIN pair ON pair.key = stat_in.key
     UNION ALL
    SELECT 3,
           error_in.attempts * 1000000000000 - pair.id * 1000000 - error_in.error_id, 'errors',
           jsonb_build_array(
             pair.id, error_in.error_id, error_in.outcome, error_in.attempts,
             workhorse.dashboard_iso_v1(error_in.first_at),
             workhorse.dashboard_iso_v1(error_in.last_at), error_in.message
           ),
           NULL, pair.id
      FROM error_in
      JOIN pair ON pair.key = error_in.key
     UNION ALL
    SELECT 4, CASE WHEN (setting_in.v->>0) = 'other' THEN 0 ELSE 1 END * 1000000000000
                - pair.id * 10 - 1,
           'taskSettings',
           jsonb_build_array(pair.id) || setting_in.v || jsonb_build_array(budget_number.id, setting_in.budget_cost),
           NULL, pair.id
      FROM setting_in
      JOIN pair ON pair.key = setting_in.key
      LEFT JOIN budget_number ON budget_number.name = setting_in.budget_name
     UNION ALL
    SELECT 4, 1000000000000 - pair.id * 10, 'keySpread', jsonb_build_array(pair.id) || spread_in.v,
           NULL, pair.id
      FROM spread_in
      JOIN pair ON pair.key = spread_in.key
  ), cut_size AS (
    SELECT cut_unit.*, octet_length(cut_unit.cells::text) + 2 AS bytes
      FROM cut_unit
  ), unit_size AS (
    SELECT stage, unit, sum(bytes) AS bytes
      FROM cut_size
     GROUP BY stage, unit
  ), unit_through AS (
    SELECT stage, unit,
           sum(bytes) OVER (ORDER BY stage, unit ROWS UNBOUNDED PRECEDING) - bytes AS before
      FROM unit_size
  ), backlog_out AS (
    SELECT pair.id, jsonb_build_array(
             pair.id, backlog_in.ready, backlog_in.scheduled, backlog_in.waiting,
             backlog_in.blocked, backlog_in.active,
             CASE WHEN NOT v_live_hit AND backlog_in.oldest IS NOT NULL
               THEN GREATEST(0, round(extract(epoch FROM v_now - backlog_in.oldest) * 1000))::bigint
             END
           ) AS cells
      FROM backlog_in
      JOIN pair ON pair.key = backlog_in.key
  ), pair_cells AS (
    SELECT pair.id, jsonb_build_array(
             pair.id,
             workhorse.stats_export_text_internal_v1(pair.q, c_label_bytes),
             workhorse.stats_export_text_internal_v1(pair.t, c_label_bytes),
             pair.k, pair.queue_id, pair.type_id
           ) AS cells
      FROM pair
  ), fixed_size AS (
    -- The size of everything that the budget never cuts, as jsonb writes it, which is larger than
    -- the compact form. A worker row holds at most 32 queue ids. The pairs and errorNames rows that
    -- no kept row refers to are counted too, although the function drops them later. A queue row
    -- counts 30 more bytes: its three coverage cells are null here and at most "unknown",
    -- "mayUndercount" and "missesLongDelays" at the end.
    SELECT c_size_reserve
           + COALESCE((SELECT sum(octet_length(cells::text) + 2 + 30) FROM queue_in), 0)
           + COALESCE((SELECT sum(octet_length(cells::text) + 2) FROM budget_out), 0)
           + octet_length(v_policies::text)
           + v_worker_rows * (c_worker_queues * 12 + 256)
           + octet_length(v_columns::text)
           + COALESCE((SELECT sum(octet_length(cells::text) + 2) FROM pair_cells), 0)
           + octet_length(v_error_names::text)
           + COALESCE((SELECT sum(octet_length(cells::text) + 2) FROM backlog_out), 0) AS bytes
  ), overflow AS (
    SELECT GREATEST(
             0,
             (SELECT bytes FROM fixed_size) + COALESCE((SELECT sum(bytes) FROM unit_size), 0)
               - c_budget_bytes
           ) AS bytes
  ), kept AS (
    SELECT cut_size.*,
           unit_through.before < (SELECT bytes FROM overflow) AS removed
      FROM cut_size
      JOIN unit_through ON unit_through.stage = cut_size.stage
       AND unit_through.unit = cut_size.unit
  ), truncated AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'table', table_name, 'rowsRemoved', removed_rows, 'stage', 'sql'
           ) ORDER BY min_stage, table_name), '[]'::jsonb) AS list
      FROM (
        SELECT table_name, min(stage) AS min_stage, count(*) AS removed_rows
          FROM kept WHERE removed GROUP BY table_name
      ) cuts
  ), kept_rows AS (
    SELECT * FROM kept WHERE NOT removed
  ), used_pair AS (
    SELECT DISTINCT pair_id FROM (
      SELECT pair_id FROM kept_rows
      UNION ALL SELECT id FROM backlog_out
    ) refs
  ), used_error AS (
    SELECT DISTINCT error_id FROM (
      SELECT (cells->>2)::bigint AS error_id FROM kept_rows WHERE table_name = 'errorsHourly'
      UNION ALL SELECT (cells->>1)::bigint FROM kept_rows WHERE table_name = 'errors'
    ) refs
  ), stats_cut AS (
    SELECT GREATEST(
             v_stat_cut,
             (SELECT max(at_time) FROM kept WHERE removed AND table_name = 'stats')
           ) AS bucket,
           v_stat_hit OR EXISTS (SELECT 1 FROM kept WHERE removed AND table_name = 'stats')
             AS any_cut,
           EXISTS (SELECT 1 FROM kept_rows WHERE table_name = 'stats') AS any_kept
  ), stats_window AS (
    SELECT CASE
             WHEN v_cutoff IS NOT NULL AND v_cutoff >= v_to THEN v_to
             ELSE LEAST(v_to, GREATEST(v_read_from, (SELECT bucket FROM stats_cut) + v_step))
           END AS from_at
  ), hours_window AS (
    SELECT LEAST(v_hour_to, GREATEST(
             v_hour_from,
             (SELECT max(at_time) FROM kept WHERE removed AND table_name = 'errorsHourly')
               + interval '1 hour'
           )) AS from_at
  ), table_rows AS (
    SELECT table_name, jsonb_agg(cells ORDER BY
             CASE table_name WHEN 'stats' THEN (cells->>0) ELSE NULL END,
             CASE table_name WHEN 'errorsHourly' THEN (cells->>0) ELSE NULL END,
             (cells->>CASE table_name WHEN 'stats' THEN 1 WHEN 'errorsHourly' THEN 1 ELSE 0 END)::bigint,
             CASE table_name WHEN 'errorsHourly' THEN (cells->>2)::bigint
                             WHEN 'errors' THEN (cells->>1)::bigint END,
             CASE table_name WHEN 'errors' THEN cells->>2 END COLLATE "C",
             CASE table_name WHEN 'taskSettings' THEN
               CASE cells->>1 WHEN 'top' THEN 0 ELSE 1 END END,
             CASE table_name WHEN 'taskSettings' THEN -(cells->>8)::bigint END,
             cells::text COLLATE "C"
           ) AS rows
      FROM kept_rows
     GROUP BY table_name
  ), queue_out AS (
    SELECT jsonb_agg(
             jsonb_set(jsonb_set(jsonb_set(cells, '{3}', to_jsonb(tier_in_window)),
               '{4}', to_jsonb(CASE tier_in_window
                 WHEN 'full' THEN 'complete' WHEN 'fast' THEN 'mayUndercount' ELSE 'unknown' END)),
               '{5}', to_jsonb(CASE tier_in_window
                 WHEN 'full' THEN 'missesLongDelays' WHEN 'fast' THEN 'mayUndercount'
                 ELSE 'unknown' END))
             ORDER BY (queue->>'id')::integer
           ) AS rows
      FROM (
        SELECT queue, cells,
               CASE
                 WHEN queue->>'controlAt' IS NULL THEN queue->>'tier'
                 WHEN (queue->>'controlAt')::timestamptz < (SELECT from_at FROM stats_window)
                   THEN queue->>'tier'
                 ELSE 'unknown'
               END AS tier_in_window
          FROM queue_in
      ) evaluated
  ), worker_live AS (
    -- The live workers, with the live rule and the order of the worker count above. This statement
    -- and the count use the same snapshot, so the rows are the counted rows. The first c_workers
    -- are the workers table.
    SELECT worker.queue_names, worker.concurrency, worker.active_slots, worker.draining,
           worker.lease_ms, worker.heartbeat_ms, worker.poll_ms, worker.last_heartbeat_at,
           worker.paused,
           row_number() OVER (
             ORDER BY worker.last_heartbeat_at DESC, worker.worker_id COLLATE "C"
           ) AS position
      FROM workhorse.worker_registry worker
     WHERE worker.last_heartbeat_at >= v_now - GREATEST(
             interval '30 seconds',
             worker.registry_interval_ms::bigint * 3 * interval '1 millisecond'
           )
  ), worker_queue AS (
    -- The first c_worker_queues queue names of each kept worker, in the stored array order, with
    -- the queueId of each kept queue, found by the label key of the name. WITH ORDINALITY counts
    -- from 1 for every array, also for an array with a lower bound that is not 1. The names stay
    -- text rows: only the queue ids go into the jsonb rows.
    SELECT worker.position, names.position AS queue_position,
           (v_queue_ids ->> workhorse.stats_export_label_key_internal_v1(names.name))::bigint
             AS queue_id
      FROM worker_live worker
     CROSS JOIN LATERAL unnest(worker.queue_names) WITH ORDINALITY names(name, position)
     WHERE worker.position <= c_workers
       AND names.position <= c_worker_queues
  ), worker_out AS (
    -- queueIds holds the kept queues among the first c_worker_queues of the worker. queuesTruncated
    -- is true when the worker has more than c_worker_queues queues or when the queue cap dropped one
    -- of the first c_worker_queues.
    SELECT jsonb_agg(jsonb_build_array(
             'w' || worker.position,
             COALESCE(ids.list, '[]'::jsonb),
             cardinality(worker.queue_names) > c_worker_queues OR COALESCE(ids.missing, false),
             worker.concurrency, worker.active_slots, worker.draining,
             worker.lease_ms, worker.heartbeat_ms, worker.poll_ms,
             workhorse.dashboard_iso_v1(worker.last_heartbeat_at),
             'worker-report', worker.paused, 'operator'
           ) ORDER BY worker.position) AS rows
      FROM worker_live worker
      LEFT JOIN (
        SELECT worker_queue.position,
               jsonb_agg(worker_queue.queue_id ORDER BY worker_queue.queue_position)
                 FILTER (WHERE worker_queue.queue_id IS NOT NULL) AS list,
               bool_or(worker_queue.queue_id IS NULL) AS missing
          FROM worker_queue
         GROUP BY worker_queue.position
      ) ids ON ids.position = worker.position
     WHERE worker.position <= c_workers
  ), pair_out AS (
    SELECT jsonb_agg(pair_cells.cells ORDER BY pair_cells.id) AS rows
      FROM pair_cells
     WHERE pair_cells.id IN (SELECT pair_id FROM used_pair)
  ), error_name_out AS (
    SELECT jsonb_agg(name_row ORDER BY (name_row->>0)::bigint) AS rows
      FROM jsonb_array_elements(v_error_names) name_row
     WHERE (name_row->>0)::bigint IN (SELECT error_id FROM used_error)
  ), table_doc AS (
    SELECT name, jsonb_build_object(
             'columns', v_columns->name,
             'rows', COALESCE(rows, '[]'::jsonb)
           ) AS doc
      FROM (
        SELECT 'pairs' AS name, (SELECT rows FROM pair_out) AS rows
        UNION ALL SELECT 'stats', (SELECT rows FROM table_rows WHERE table_name = 'stats')
        UNION ALL SELECT 'queues', (SELECT rows FROM queue_out)
        UNION ALL SELECT 'backlog', (SELECT jsonb_agg(cells ORDER BY id) FROM backlog_out)
        UNION ALL SELECT 'budgets',
          (SELECT jsonb_agg(cells ORDER BY name COLLATE "C") FROM budget_out)
        UNION ALL SELECT 'policies', v_policies
        UNION ALL SELECT 'taskSettings', (SELECT rows FROM table_rows WHERE table_name = 'taskSettings')
        UNION ALL SELECT 'keySpread', (SELECT rows FROM table_rows WHERE table_name = 'keySpread')
        UNION ALL SELECT 'errorNames', (SELECT rows FROM error_name_out)
        UNION ALL SELECT 'errors', (SELECT rows FROM table_rows WHERE table_name = 'errors')
        UNION ALL SELECT 'errorsHourly', (SELECT rows FROM table_rows WHERE table_name = 'errorsHourly')
        UNION ALL SELECT 'workers', (SELECT rows FROM worker_out)
      ) tables
  ), limits AS (
    SELECT * FROM (VALUES
      ('pairs', false), ('stats', v_stat_hit), ('queues', v_queue_dropped OR v_setting_hit),
      ('backlog', v_live_hit), ('budgets', v_budget_hit), ('policies', false),
      ('taskSettings', v_task_hit), ('keySpread', v_task_hit), ('errorNames', v_attempt_hit OR v_error_cap_hit),
      ('errors', v_attempt_hit), ('errorsHourly', v_attempt_hit), ('workers', v_worker_hit)
    ) limit_row(name, hit)
  )
  SELECT jsonb_build_object(
           'exportVersion', 1,
           'generatedAt', workhorse.dashboard_iso_v1(v_now),
           'schemaVersion', v_schema_version,
           'request', jsonb_build_object(
             'windowDays', v_window_days, 'grain', v_grain, 'pairLimit', v_pair_limit,
             'includeErrorMessages', v_messages
           ),
           'coverage', jsonb_build_object(
             'inputClamped', v_clamped,
             'rollup', jsonb_build_object(
               'enabled', v_maintenance.statistics_rollup_interval_ms <> 0,
               'minuteWatermark', workhorse.dashboard_iso_v1(v_state.rolled_up_through),
               'minuteLagMs', GREATEST(0, round(
                 extract(epoch FROM v_now - v_state.rolled_up_through) * 1000
               ))::bigint,
               'tierWatermark', workhorse.dashboard_iso_v1(v_to),
               'tierLagMs', GREATEST(0, round(extract(epoch FROM v_now - v_to) * 1000))::bigint
             ),
             'stats', jsonb_build_object(
               'from', workhorse.dashboard_iso_v1((SELECT from_at FROM stats_window)),
               'to', workhorse.dashboard_iso_v1(v_to),
               'requestedFrom', workhorse.dashboard_iso_v1(v_requested_from),
               'retentionCutoff', workhorse.dashboard_iso_v1(v_cutoff),
               'earliestBucket', workhorse.dashboard_iso_v1(v_earliest),
               -- cutBySize when no stats row is left and a cut removed a row: the row limit, the
               -- output row limit, or the size budget. A populated bucket that a cut removed before
               -- an idle tail gives cutBySize, not noRows.
               'emptyReason', CASE
                 WHEN v_cutoff IS NOT NULL AND v_cutoff >= v_to THEN 'rollupBehindRetention'
                 WHEN (SELECT from_at FROM stats_window) >= v_to THEN 'cutBySize'
                 WHEN NOT (SELECT any_kept FROM stats_cut) AND (SELECT any_cut FROM stats_cut)
                   THEN 'cutBySize'
                 WHEN NOT (SELECT any_kept FROM stats_cut) THEN 'noRows'
               END,
               'sourceRowsRead', v_stat_read,
               'limitHit', v_stat_hit,
               'namedPairs', v_named_pairs,
               'namedPairsExported', LEAST(v_named_pairs, v_pair_limit)
             ),
             'observed', jsonb_build_object(
               'from', workhorse.dashboard_iso_v1(v_obs_from),
               'to', workhorse.dashboard_iso_v1(v_now),
               'taskRowsRead', v_task_read,
               'taskLimitHit', v_task_hit,
               'taskRowsOldest', workhorse.dashboard_iso_v1(v_task_oldest),
               'attemptRowsRead', v_attempt_read,
               'attemptLimitHit', v_attempt_hit,
               'attemptRowsOldest', workhorse.dashboard_iso_v1(v_attempt_oldest),
               'errorHours', jsonb_build_object(
                 'from', workhorse.dashboard_iso_v1((SELECT from_at FROM hours_window)),
                 'to', workhorse.dashboard_iso_v1(v_hour_to)
               )
             ),
             'snapshot', jsonb_build_object(
               'at', workhorse.dashboard_iso_v1(v_now),
               'liveRowsRead', v_live_read,
               'liveLimitHit', v_live_hit
             ),
             'size', jsonb_build_object(
               'bytes', 0,
               'budgetBytes', c_budget_bytes,
               'truncated', (SELECT list FROM truncated)
             ),
             'tables', (
               SELECT jsonb_object_agg(table_doc.name, jsonb_build_object(
                        'rows', jsonb_array_length(table_doc.doc->'rows'),
                        'limitHit', limits.hit
                      ))
                 FROM table_doc JOIN limits ON limits.name = table_doc.name
             )
           ),
           'tables', (SELECT jsonb_object_agg(name, doc) FROM table_doc)
         )
    INTO v_result;

  -- The exact size of the document as jsonb writes it, the count included. The count replaces the
  -- one digit of 0, so the size is the size with 0, less one, plus the digits of the size. Two
  -- steps reach the fixed point. jsonb adds a space after each colon and comma, so the compact form
  -- that serializeExport writes is smaller.
  v_size_text := octet_length(v_result::text);
  v_size := v_size_text - 1 + length((v_size_text - 1 + length(v_size_text::text))::text);
  v_size := v_size_text - 1 + length(v_size::text);
  RETURN jsonb_set(v_result, '{coverage,size,bytes}', to_jsonb(v_size));
END;
$$;
