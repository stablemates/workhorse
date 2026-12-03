-- workhorse-migration: {"kind":"additive"}

-- Fix SQL protocol lock orders, admission shard borrowing, validation guards, JIT settings,
-- cold export segment cleanup, and terminal timestamp consistency.
--
-- 1. add_task_group_members_v1 always takes idempotency key advisory locks before tier and row
--    locks, and locks non-blocked rows before blocked prerequisites when a running member adds
--    tasks.
-- 2. send_signal_v1, send_signal_v2, and complete_human_wait_v1 lock task_runtime and task before
--    locking the wait row, matching purge_queue_internal_v1 and
--    prune_full_terminal_tasks_internal_v1.
-- 3. claim_policy_batch_v1 borrows an admission shard whenever that shard adds positive capacity
--    for a dimension still short of the batch target, and clamps negative room contributions to 0.
-- 4. cancel_task_group_v1 serializes concurrent group cancellations with workhorse:cancel-task-group,
--    coordinates with add_task_group_members_v1 via workhorse:task-group:<id> before row locks,
--    and pre-locks live pending members in (state = 'blocked', task_id) order before locking
--    task_group_shard and task_group.
-- 5. create_children_v1 and create_children_v2 reject coalescing and dependency options on child
--    requests, matching create_single_child_v1 and create_single_child_v2.
-- 6. dashboard_task_facets_v1 sets jit = off.
-- 7. set_cold_export_policy_v1 deletes stale exporting segments below GREATEST(exported_through,
--    v_oldest), and claim_cold_export_segment_v1 filters exporting segments by
--    segment_start >= exported_through.
-- 8. Terminal transitions sample one post-lock timestamp for task_outcome, attempt_history, and
--    task_event, and rejected events on terminal tasks advance task_outcome.history_through_at.
-- 9. complete_v1 locks only task_runtime FOR UPDATE and reads task.result_max_bytes separately.
-- 10. dashboard_task_counts_v1 and dashboard_queues_v1 use bigint for planner estimates, and
--     queue_health_v1 uses its single v_now sample throughout.
--
-- Every replaced function keeps its argument list, return shape, and documented client guarantees,
-- so each body replacement keeps its suffix (ADR 0109). No stored data changes.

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
          ), boundaries AS (
            SELECT
              (SELECT task.created_at
                 FROM workhorse.task task
                 JOIN terminal_outcome outcome ON outcome.task_id = task.id
                ORDER BY task.created_at, task.id LIMIT 1)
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
                          FROM (
                            -- Each part takes five index rows first and then looks up the other
                            -- side, so a live task without an outcome is one of the five rows and
                            -- does not make the part read further.
                            SELECT first.created_at, terminal.finished_at
                              FROM (
                                SELECT task.id, task.created_at FROM workhorse.task task
                                 ORDER BY task.created_at, task.id LIMIT 5
                              ) first
                              CROSS JOIN LATERAL (
                                SELECT outcome.finished_at FROM workhorse.task_outcome outcome
                                 WHERE outcome.task_id = first.id
                                UNION ALL
                                SELECT fast.finished_at FROM workhorse.fast_task_outcome fast
                                 WHERE fast.task_id = first.id
                                LIMIT 1
                              ) terminal
                            UNION ALL
                            SELECT identity.created_at, first.finished_at
                              FROM (
                                (SELECT outcome.task_id, outcome.finished_at
                                   FROM workhorse.task_outcome outcome
                                  ORDER BY outcome.finished_at, outcome.task_id LIMIT 5)
                                UNION ALL
                                (SELECT outcome.task_id, outcome.finished_at
                                   FROM workhorse.fast_task_outcome outcome
                                  ORDER BY outcome.finished_at, outcome.task_id LIMIT 5)
                              ) first
                              CROSS JOIN LATERAL (
                                SELECT task.created_at FROM workhorse.task task
                                 WHERE task.id = first.task_id LIMIT 1
                              ) identity
                          ) owed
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
          SELECT * FROM workhorse.budget_status_v1(ARRAY[]::text[])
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
  v_fingerprint jsonb;
  v_stored_digest text;
  v_request_digest text;
  v_state text;
  v_sequence bigint;
BEGIN
  -- A request can return before its validation call to enqueue_batch_v1, so the queue name limit
  -- of that function is also checked here, before any lock or write.
  IF octet_length(p_request->>'queue') > 256 THEN
    RAISE EXCEPTION 'queue name must contain at most 256 UTF-8 bytes';
  END IF;
  IF cardinality(workhorse.lock_queue_tiers_v1(ARRAY[p_request->>'queue'])) > 0 THEN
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
         ELSE jsonb_build_object('budget', v_normalized->>'budget') END;
    v_stored_digest := workhorse.sha256_hex_v1(v_existing.request_fingerprint::text);
    v_request_digest := workhorse.sha256_hex_v1(v_fingerprint::text);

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
      budget_name = v_normalized->>'budget'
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

CREATE OR REPLACE FUNCTION workhorse.claim_policy_batch_v1(
  p_queue_name text,
  p_worker_id text,
  p_limit integer,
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
SET plan_cache_mode = force_generic_plan
AS $$
DECLARE
  v_claimed integer;
  v_policy workhorse.concurrency_policy%ROWTYPE;
  v_rate_policy workhorse.rate_limit_policy%ROWTYPE;
  v_budget_name text;
  v_budget_names text[] := '{}';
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
      FOR v_budget_name IN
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
      LOOP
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
    IF v_direct THEN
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
    ELSE
      -- The window reads without locking, and only the admitted rows are locked (SM-801). A null
      -- room means no rule limits that key or budget.
      WITH ready_window AS MATERIALIZED (
        SELECT runtime.task_id, runtime.concurrency_key, runtime.budget_name, runtime.priority,
               runtime.sequence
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
          WHEN NOT (names.budget_name = ANY(v_budget_names)) THEN 0
          WHEN budget.budget_name IS NULL THEN NULL
          ELSE LEAST(
            budget.max_active - (
              SELECT count(*)::integer
                FROM workhorse.task_runtime active
               WHERE active.state = 'active'
                 AND active.budget_name = names.budget_name
                 AND active.expires_at > v_now
            ),
            CASE WHEN budget.rate_limit IS NOT NULL THEN floor(LEAST(
              budget.rate_burst::numeric,
              COALESCE(
                bucket.tokens + GREATEST(
                  0::numeric,
                  extract(epoch FROM v_now - bucket.refilled_at) * 1000
                ) * budget.rate_limit::numeric / budget.rate_interval_ms::numeric,
                budget.rate_burst::numeric
              )
            ))::integer END
          )
        END AS room
          FROM (
            SELECT DISTINCT ready.budget_name FROM ready_window ready
             WHERE ready.budget_name IS NOT NULL
          ) names
          LEFT JOIN workhorse.budget budget ON budget.budget_name = names.budget_name
          LEFT JOIN workhorse.budget_bucket bucket ON bucket.budget_name = names.budget_name
      ), eligible AS (
        SELECT ready.task_id, ready.concurrency_key, ready.budget_name, ready.priority,
               ready.sequence, key_room.room AS key_room, budget_room.room AS budget_room
          FROM ready_window ready
          LEFT JOIN key_room ON key_room.concurrency_key = ready.concurrency_key
          LEFT JOIN budget_room ON budget_room.budget_name = ready.budget_name
         WHERE COALESCE(key_room.room, 1) >= 1 AND COALESCE(budget_room.room, 1) >= 1
      ), ranked AS (
        SELECT eligible.*,
               row_number() OVER (
                 PARTITION BY eligible.concurrency_key
                 ORDER BY eligible.priority DESC, eligible.sequence, eligible.task_id
               ) AS key_rank,
               row_number() OVER (
                 PARTITION BY eligible.budget_name
                 ORDER BY eligible.priority DESC, eligible.sequence, eligible.task_id
               ) AS budget_rank
          FROM eligible
      ), picked AS (
        SELECT runtime.task_id, ranked.priority, ranked.sequence
          FROM ranked
          JOIN workhorse.task_runtime runtime ON runtime.task_id = ranked.task_id
         WHERE runtime.state = 'ready'
           AND (ranked.key_room IS NULL OR ranked.key_rank <= ranked.key_room)
           AND (ranked.budget_room IS NULL OR ranked.budget_rank <= ranked.budget_room)
         ORDER BY ranked.priority DESC, ranked.sequence, ranked.task_id
         FOR NO KEY UPDATE OF runtime SKIP LOCKED
         LIMIT v_take
      )
      SELECT (SELECT array_agg(picked.task_id ORDER BY picked.priority DESC, picked.sequence,
                               picked.task_id)
                FROM picked),
             (SELECT count(*)::integer FROM ready_window),
             (SELECT COALESCE(bool_or(eligible.key_room IS NOT NULL
                                      AND eligible.budget_room IS NOT NULL), false)
                FROM eligible),
             (SELECT count(*)::integer FROM ranked
               WHERE (ranked.key_room IS NULL OR ranked.key_rank <= ranked.key_room)
                 AND (ranked.budget_room IS NULL OR ranked.budget_rank <= ranked.budget_room))
        INTO v_picked, v_window, v_mixed, v_fit;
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
                runtime.concurrency_key, runtime.budget_name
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
           array_agg(activated.budget_name ORDER BY activated.fence_token)
      INTO v_ids, v_keys, v_budgets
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
             ) - started.starts,
             refilled_at = GREATEST(v_lease_at, bucket.refilled_at)
        FROM workhorse.budget budget, (
          SELECT claimed.budget_name, count(*)::integer AS starts
            FROM unnest(v_budgets) AS claimed(budget_name)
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
    -- batch when its window held every ready row, no row had both a limited key and a limited
    -- budget, and it activated every row that fit.
    EXIT WHEN v_direct OR v_total >= p_limit OR v_capped_out
      OR (v_window < 100 AND NOT v_mixed AND v_claimed >= v_fit);
  END LOOP;
  -- Capacity this claim could not reach sat in a shard another claim held. Wake a worker for it,
  -- so a queue never waits with room for longer than one claim round.
  IF v_skipped AND v_short AND v_capped_out THEN
    PERFORM pg_notify('workhorse_tasks', p_queue_name);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.timeout_owned_v1(
  p_task_id uuid, p_worker_id text, p_fence_token bigint
) RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_task workhorse.task%ROWTYPE;
  v_error jsonb;
  v_retry record;
  v_state text;
  v_run_at timestamptz;
  v_now timestamptz;
BEGIN
  IF EXISTS (SELECT 1 FROM workhorse.fast_task_runtime fast WHERE fast.task_id = p_task_id) THEN
    RETURN workhorse.fast_timeout_owned_v1(p_task_id, p_worker_id, p_fence_token);
  END IF;
  SELECT * INTO v_runtime FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  v_now := clock_timestamp();
  IF NOT FOUND OR v_runtime.attempt_timeout_at IS NULL
     OR v_runtime.attempt_timeout_at > v_now THEN RETURN false; END IF;
  IF v_runtime.cancel_requested_at IS NOT NULL THEN RETURN false; END IF;
  SELECT * INTO STRICT v_task FROM workhorse.task task WHERE task.id = p_task_id;
  IF v_task.deadline_at IS NOT NULL
     AND v_task.deadline_at <= v_runtime.attempt_timeout_at
     AND v_task.deadline_at <= v_now THEN
    RETURN workhorse.terminalize_deadline_v1(p_task_id);
  END IF;
  v_error := workhorse.timeout_envelope_v1(
    v_task.execution_timeout_ms, v_runtime.attempt_timeout_at
  );
  IF v_runtime.current_attempt < v_task.max_attempts THEN
    SELECT * INTO STRICT v_retry FROM workhorse.retry_delay_v1(
      p_task_id, v_runtime.current_attempt, v_task.retry_policy,
      v_runtime.previous_retry_delay_ms, NULL, 'execution-timeout-immediate'
    );
    v_run_at := v_now +
      make_interval(secs => v_retry.delay_ms::double precision / 1000.0);
    v_state := CASE WHEN v_retry.delay_ms <= 0 THEN 'ready' ELSE 'scheduled' END;
    UPDATE workhorse.task_runtime runtime SET
      state = v_state,
      current_attempt = runtime.current_attempt + 1,
      fence_token = 0,
      run_at = v_run_at,
      ready_at = CASE WHEN v_state = 'ready' THEN v_now END,
      sequence = CASE WHEN v_state = 'ready' THEN nextval('workhorse.ready_sequence_seq') END,
      worker_id = NULL,
      acquired_at = NULL,
      heartbeat_at = NULL,
      expires_at = NULL,
      wait_name = NULL,
      attempt_started_at = NULL,
      execution_used_ms = 0,
      attempt_timeout_at = NULL,
      previous_retry_delay_ms = v_retry.next_previous_retry_delay_ms,
      error = v_error,
      updated_at = v_now
     WHERE runtime.task_id = p_task_id;
    IF v_state = 'ready' THEN PERFORM pg_notify('workhorse_tasks', v_task.queue_name); END IF;
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
      VALUES (
        p_task_id, v_runtime.current_attempt, 'execution_timed_out',
        jsonb_build_object(
          'fence_token', p_fence_token::text,
          'timeout_at', v_runtime.attempt_timeout_at,
          'execution_timeout_ms', v_task.execution_timeout_ms,
          'next_state', v_state,
          'next_attempt', v_runtime.current_attempt + 1,
          'retry_delay_ms', v_retry.delay_ms,
          'retry_delay_source', v_retry.source
        ),
        v_now
      );
  ELSE
    DELETE FROM workhorse.task_runtime runtime WHERE runtime.task_id = p_task_id;
    INSERT INTO workhorse.task_outcome(
      task_id, state, current_attempt, fence_token, run_at, error, finished_at, updated_at,
      history_through_at
    ) VALUES (
      p_task_id, 'failed', v_runtime.current_attempt, p_fence_token, v_runtime.run_at, v_error,
      v_now, v_now, v_now
    );
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
      VALUES (
        p_task_id, v_runtime.current_attempt, 'execution_timed_out',
        jsonb_build_object(
          'fence_token', p_fence_token::text,
          'timeout_at', v_runtime.attempt_timeout_at,
          'execution_timeout_ms', v_task.execution_timeout_ms,
          'next_state', 'failed'
        ),
        v_now
      );
  END IF;
  INSERT INTO workhorse.attempt_history(
    task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at, error,
    occurred_at
  ) VALUES (
    p_task_id, v_runtime.current_attempt, p_fence_token, p_worker_id, 'timeout',
    v_runtime.attempt_started_at, v_runtime.acquired_at, v_now, v_error, v_now
  );
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.acknowledge_cancel_v1(
  p_task_id uuid, p_worker_id text, p_fence_token bigint
) RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_envelope jsonb;
  v_now timestamptz;
BEGIN
  IF EXISTS (SELECT 1 FROM workhorse.fast_task_runtime fast WHERE fast.task_id = p_task_id) THEN
    RETURN workhorse.fast_acknowledge_cancel_v1(p_task_id, p_worker_id, p_fence_token);
  END IF;
  SELECT * INTO v_runtime
    FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  v_now := clock_timestamp();
  IF NOT FOUND OR v_runtime.expires_at <= v_now
     OR v_runtime.cancel_requested_at IS NULL THEN
    RETURN false;
  END IF;
  v_envelope := workhorse.cancellation_envelope_v1(
    v_runtime.cancel_requested_at, v_runtime.cancel_requested_by, v_runtime.cancel_reason
  );
  DELETE FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id AND runtime.fence_token = p_fence_token
     AND runtime.expires_at > v_now AND runtime.cancel_requested_at IS NOT NULL;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO workhorse.task_outcome(
    task_id, state, current_attempt, fence_token, run_at, error, finished_at, updated_at,
    history_through_at
  )
    VALUES (
      p_task_id, 'canceled', v_runtime.current_attempt, p_fence_token, v_runtime.run_at, v_envelope,
      v_now, v_now, v_now
    );
  INSERT INTO workhorse.attempt_history(
    task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at, error,
    occurred_at
  ) VALUES (
    p_task_id, v_runtime.current_attempt, p_fence_token, p_worker_id, 'canceled',
    v_runtime.attempt_started_at, v_runtime.acquired_at, v_now, v_envelope, v_now
  );
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
    VALUES (
      p_task_id,
      v_runtime.current_attempt,
      'canceled',
      jsonb_build_object(
        'requested_at', v_runtime.cancel_requested_at,
        'requested_by', v_runtime.cancel_requested_by,
        'reason', v_runtime.cancel_reason,
        'fence_token', p_fence_token::text,
        'source', 'acknowledged'
      ),
      v_now
    );
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.send_signal_v1(
  p_task_id uuid,
  p_signal_name text,
  p_payload jsonb,
  p_idempotency_key text,
  p_requested_by text
) RETURNS TABLE (
  status text,
  payload jsonb,
  delivered_at timestamptz,
  delivered_by text
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_wait workhorse.task_signal_wait%ROWTYPE;
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_has_runtime boolean;
  v_key_hash bytea;
  v_key_digest text;
  v_fingerprint jsonb;
  v_now timestamptz;
  v_event_at timestamptz;
  v_reason text;
BEGIN
  IF p_signal_name IS NULL OR p_signal_name = '' OR char_length(p_signal_name) > 200 THEN
    RAISE EXCEPTION 'signal_name must contain between 1 and 200 characters';
  END IF;
  IF p_signal_name <> btrim(p_signal_name) THEN
    RAISE EXCEPTION 'signal_name must not have leading or trailing whitespace';
  END IF;
  IF p_payload IS NULL THEN
    RAISE EXCEPTION 'signal payload must be JSON, including JSON null when appropriate';
  END IF;
  IF octet_length(p_payload::text) > 65536 THEN
    RAISE EXCEPTION 'signal payload must be at most 65536 bytes';
  END IF;
  IF p_idempotency_key IS NULL OR octet_length(p_idempotency_key) NOT BETWEEN 1 AND 512 THEN
    RAISE EXCEPTION 'signal idempotency key must contain between 1 and 512 UTF-8 bytes';
  END IF;
  IF p_requested_by IS NULL OR p_requested_by = '' OR char_length(p_requested_by) > 200 THEN
    RAISE EXCEPTION 'signal requested_by must contain between 1 and 200 characters';
  END IF;

  v_key_hash := workhorse.idempotency_key_hash_v1(
    'signal:' || p_task_id::text || ':' || p_signal_name, p_idempotency_key
  );
  v_key_digest := left(encode(v_key_hash, 'hex'), 12);
  v_fingerprint := jsonb_build_object('payload', p_payload, 'requestedBy', p_requested_by);
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'workhorse:signal:' || p_task_id::text || ':' || p_signal_name, 0
  ));

  -- Lock task_runtime, then task, before task_signal_wait so purge and terminal pruning cannot
  -- deadlock with signal delivery.
  SELECT * INTO v_runtime
    FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id
   FOR UPDATE;
  v_has_runtime := FOUND;
  PERFORM 1 FROM workhorse.task task
   WHERE task.id = p_task_id
   FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN QUERY VALUES ('not_found'::text, NULL::jsonb, NULL::timestamptz, NULL::text);
    RETURN;
  END IF;
  SELECT * INTO v_wait
    FROM workhorse.task_signal_wait stored
   WHERE stored.task_id = p_task_id AND stored.signal_name = p_signal_name
   FOR UPDATE;
  IF NOT FOUND THEN
    -- Take the transaction ID before the event reads its time, as the cold export frontier needs
    -- (ADR 0121).
    PERFORM pg_current_xact_id();
    v_event_at := clock_timestamp();
    INSERT INTO workhorse.task_event(task_id, event_type, details, occurred_at)
      VALUES (
        p_task_id, 'signal_rejected',
        jsonb_build_object(
          'name', p_signal_name, 'reason', 'not_waiting', 'requested_by', p_requested_by,
          'idempotency_key_digest', v_key_digest
        ),
        v_event_at
      );
    IF NOT v_has_runtime THEN
      UPDATE workhorse.task_outcome outcome
         SET history_through_at = GREATEST(outcome.history_through_at, v_event_at)
       WHERE outcome.task_id = p_task_id;
    END IF;
    RETURN QUERY VALUES ('not_waiting'::text, NULL::jsonb, NULL::timestamptz, NULL::text);
    RETURN;
  END IF;

  IF v_wait.delivered_at IS NOT NULL THEN
    IF v_wait.idempotency_key_hash = v_key_hash THEN
      IF v_wait.request_fingerprint IS DISTINCT FROM v_fingerprint THEN
        v_reason := 'idempotency_conflict';
        status := 'conflict';
      ELSE
        RETURN QUERY VALUES (
          'duplicate'::text, v_wait.payload, v_wait.delivered_at, v_wait.delivered_by
        );
        RETURN;
      END IF;
    ELSE
      v_reason := 'already_delivered';
      status := 'already_delivered';
    END IF;
    v_event_at := clock_timestamp();
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
      VALUES (
        p_task_id, v_wait.attempt, 'signal_rejected',
        jsonb_build_object(
          'name', p_signal_name, 'reason', v_reason, 'requested_by', p_requested_by,
          'idempotency_key_digest', v_key_digest
        ),
        v_event_at
      );
    IF NOT v_has_runtime THEN
      UPDATE workhorse.task_outcome outcome
         SET history_through_at = GREATEST(outcome.history_through_at, v_event_at)
       WHERE outcome.task_id = p_task_id;
    END IF;
    RETURN QUERY VALUES (status, v_wait.payload, v_wait.delivered_at, v_wait.delivered_by);
    RETURN;
  END IF;

  v_now := clock_timestamp();
  IF NOT v_has_runtime
     OR v_runtime.state <> 'scheduled'
     OR v_runtime.wait_name IS DISTINCT FROM p_signal_name
     OR v_runtime.current_attempt <> v_wait.attempt
     OR (v_runtime.deadline_at IS NOT NULL AND v_runtime.deadline_at <= v_now) THEN
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
      VALUES (
        p_task_id, v_wait.attempt, 'signal_rejected',
        jsonb_build_object(
          'name', p_signal_name, 'reason', 'stale', 'requested_by', p_requested_by,
          'idempotency_key_digest', v_key_digest
        ),
        v_now
      );
    IF NOT v_has_runtime THEN
      UPDATE workhorse.task_outcome outcome
         SET history_through_at = GREATEST(outcome.history_through_at, v_now)
       WHERE outcome.task_id = p_task_id;
    END IF;
    RETURN QUERY VALUES ('stale'::text, NULL::jsonb, NULL::timestamptz, NULL::text);
    RETURN;
  END IF;

  UPDATE workhorse.task_signal_wait stored
     SET payload = p_payload, idempotency_key_hash = v_key_hash,
         request_fingerprint = v_fingerprint, delivered_by = p_requested_by, delivered_at = v_now
   WHERE stored.task_id = p_task_id AND stored.signal_name = p_signal_name
   RETURNING * INTO v_wait;
  UPDATE workhorse.task_runtime runtime
     SET state = 'ready', run_at = v_now, ready_at = v_now,
         sequence = nextval('workhorse.ready_sequence_seq'), wait_name = NULL,
         deadline_at = (SELECT task.deadline_at FROM workhorse.task task WHERE task.id = p_task_id),
         updated_at = v_now
   WHERE runtime.task_id = p_task_id;
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
    VALUES (
      p_task_id, v_wait.attempt, 'signal_received',
      jsonb_build_object(
        'name', p_signal_name, 'requested_by', p_requested_by,
        'idempotency_key_digest', v_key_digest, 'payload_bytes', octet_length(p_payload::text)
      ),
      v_now
    );
  PERFORM pg_notify('workhorse_tasks', v_runtime.queue_name);
  RETURN QUERY VALUES ('delivered'::text, v_wait.payload, v_wait.delivered_at, v_wait.delivered_by);
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.send_signal_v2(
  p_task_id uuid,
  p_signal_name text,
  p_payload jsonb,
  p_idempotency_key text,
  p_requested_by text
) RETURNS TABLE (
  status text,
  payload jsonb,
  delivered_at timestamptz,
  delivered_by text
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_wait workhorse.task_signal_wait%ROWTYPE;
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_has_runtime boolean;
  v_has_fast_runtime boolean := false;
  v_key_hash bytea;
  v_key_digest text;
  v_fingerprint jsonb;
  v_now timestamptz;
  v_event_at timestamptz;
  v_reason text;
BEGIN
  IF p_signal_name IS NULL OR p_signal_name = '' OR char_length(p_signal_name) > 200 THEN
    RAISE EXCEPTION 'signal_name must contain between 1 and 200 characters';
  END IF;
  IF p_signal_name <> btrim(p_signal_name) THEN
    RAISE EXCEPTION 'signal_name must not have leading or trailing whitespace';
  END IF;
  IF p_payload IS NULL THEN
    RAISE EXCEPTION 'signal payload must be JSON, including JSON null when appropriate';
  END IF;
  IF octet_length(p_payload::text) > 65536 THEN
    RAISE EXCEPTION 'signal payload must be at most 65536 bytes';
  END IF;
  IF p_idempotency_key IS NULL OR octet_length(p_idempotency_key) NOT BETWEEN 1 AND 512 THEN
    RAISE EXCEPTION 'signal idempotency key must contain between 1 and 512 UTF-8 bytes';
  END IF;
  IF p_requested_by IS NULL OR p_requested_by = '' OR char_length(p_requested_by) > 200 THEN
    RAISE EXCEPTION 'signal requested_by must contain between 1 and 200 characters';
  END IF;

  v_key_hash := workhorse.idempotency_key_hash_v1(
    'signal:' || p_task_id::text || ':' || p_signal_name, p_idempotency_key
  );
  v_key_digest := left(encode(v_key_hash, 'hex'), 12);
  v_fingerprint := jsonb_build_object('payload', p_payload, 'requestedBy', p_requested_by);
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'workhorse:signal:' || p_task_id::text || ':' || p_signal_name, 0
  ));

  -- Lock task_runtime (or fast_task_runtime), then task, before task_signal_wait so purge and
  -- terminal pruning cannot deadlock with signal delivery.
  SELECT * INTO v_runtime
    FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id
   FOR UPDATE;
  v_has_runtime := FOUND;
  IF NOT v_has_runtime THEN
    PERFORM 1 FROM workhorse.fast_task_runtime runtime
     WHERE runtime.task_id = p_task_id
     FOR KEY SHARE;
    v_has_fast_runtime := FOUND;
  END IF;
  PERFORM 1 FROM workhorse.task task
   WHERE task.id = p_task_id
   FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN QUERY VALUES ('not_found'::text, NULL::jsonb, NULL::timestamptz, NULL::text);
    RETURN;
  END IF;
  SELECT * INTO v_wait
    FROM workhorse.task_signal_wait stored
   WHERE stored.task_id = p_task_id AND stored.signal_name = p_signal_name
   FOR UPDATE;
  IF NOT FOUND THEN
    IF NOT v_has_runtime AND NOT v_has_fast_runtime AND (
      EXISTS (SELECT 1 FROM workhorse.task_outcome outcome WHERE outcome.task_id = p_task_id)
      OR EXISTS (SELECT 1 FROM workhorse.fast_task_outcome outcome WHERE outcome.task_id = p_task_id)
    ) THEN
      RETURN QUERY VALUES ('stale'::text, NULL::jsonb, NULL::timestamptz, NULL::text);
      RETURN;
    END IF;
    -- Take the transaction ID before the event reads its time, as the cold export frontier needs
    -- (ADR 0121).
    PERFORM pg_current_xact_id();
    v_event_at := clock_timestamp();
    INSERT INTO workhorse.task_event(task_id, event_type, details, occurred_at)
      VALUES (
        p_task_id, 'signal_rejected',
        jsonb_build_object(
          'name', p_signal_name, 'reason', 'not_waiting', 'requested_by', p_requested_by,
          'idempotency_key_digest', v_key_digest
        ),
        v_event_at
      );
    RETURN QUERY VALUES ('not_waiting'::text, NULL::jsonb, NULL::timestamptz, NULL::text);
    RETURN;
  END IF;

  IF v_wait.delivered_at IS NOT NULL THEN
    IF v_wait.idempotency_key_hash = v_key_hash THEN
      IF v_wait.request_fingerprint IS DISTINCT FROM v_fingerprint THEN
        v_reason := 'idempotency_conflict';
        status := 'conflict';
      ELSE
        RETURN QUERY VALUES (
          'duplicate'::text, v_wait.payload, v_wait.delivered_at, v_wait.delivered_by
        );
        RETURN;
      END IF;
    ELSE
      v_reason := 'already_delivered';
      status := 'already_delivered';
    END IF;
    v_event_at := clock_timestamp();
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
      VALUES (
        p_task_id, v_wait.attempt, 'signal_rejected',
        jsonb_build_object(
          'name', p_signal_name, 'reason', v_reason, 'requested_by', p_requested_by,
          'idempotency_key_digest', v_key_digest
        ),
        v_event_at
      );
    IF NOT v_has_runtime THEN
      UPDATE workhorse.task_outcome outcome
         SET history_through_at = GREATEST(outcome.history_through_at, v_event_at)
       WHERE outcome.task_id = p_task_id;
    END IF;
    RETURN QUERY VALUES (status, v_wait.payload, v_wait.delivered_at, v_wait.delivered_by);
    RETURN;
  END IF;

  v_now := clock_timestamp();
  IF NOT v_has_runtime
     OR v_runtime.state <> 'scheduled'
     OR v_runtime.wait_name IS DISTINCT FROM p_signal_name
     OR v_runtime.current_attempt <> v_wait.attempt
     OR (v_runtime.deadline_at IS NOT NULL AND v_runtime.deadline_at <= v_now) THEN
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
      VALUES (
        p_task_id, v_wait.attempt, 'signal_rejected',
        jsonb_build_object(
          'name', p_signal_name, 'reason', 'stale', 'requested_by', p_requested_by,
          'idempotency_key_digest', v_key_digest
        ),
        v_now
      );
    IF NOT v_has_runtime THEN
      UPDATE workhorse.task_outcome outcome
         SET history_through_at = GREATEST(outcome.history_through_at, v_now)
       WHERE outcome.task_id = p_task_id;
    END IF;
    RETURN QUERY VALUES ('stale'::text, NULL::jsonb, NULL::timestamptz, NULL::text);
    RETURN;
  END IF;

  UPDATE workhorse.task_signal_wait stored
     SET payload = p_payload, idempotency_key_hash = v_key_hash,
         request_fingerprint = v_fingerprint, delivered_by = p_requested_by, delivered_at = v_now
   WHERE stored.task_id = p_task_id AND stored.signal_name = p_signal_name
   RETURNING * INTO v_wait;
  UPDATE workhorse.task_runtime runtime
     SET state = 'ready', run_at = v_now, ready_at = v_now,
         sequence = nextval('workhorse.ready_sequence_seq'), wait_name = NULL,
         deadline_at = (SELECT task.deadline_at FROM workhorse.task task WHERE task.id = p_task_id),
         updated_at = v_now
   WHERE runtime.task_id = p_task_id;
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
    VALUES (
      p_task_id, v_wait.attempt, 'signal_received',
      jsonb_build_object(
        'name', p_signal_name, 'requested_by', p_requested_by,
        'idempotency_key_digest', v_key_digest, 'payload_bytes', octet_length(p_payload::text)
      ),
      v_now
    );
  PERFORM pg_notify('workhorse_tasks', v_runtime.queue_name);
  RETURN QUERY VALUES ('delivered'::text, v_wait.payload, v_wait.delivered_at, v_wait.delivered_by);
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
      WHERE edge.child_task_id IS NULL OR edge.request_fingerprint <> item->'request'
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
      WHERE edge.child_task_id IS NULL OR edge.request_fingerprint <> item->'request'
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

CREATE OR REPLACE FUNCTION workhorse.settle_dependents_v1(
  p_now timestamptz, p_rejected_task_ids uuid[], p_released_task_ids uuid[],
  p_released_prerequisite_task_ids uuid[], p_released_prerequisite_states text[]
)
RETURNS integer
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
AS $$
DECLARE
  v_terminated integer := 0;
  v_released integer;
  v_repaired_task_ids uuid[];
  v_released_task_ids uuid[] := p_released_task_ids;
  v_released_prerequisite_task_ids uuid[] := p_released_prerequisite_task_ids;
  v_released_prerequisite_states text[] := p_released_prerequisite_states;
  v_deadline_task_ids uuid[];
  v_queue_names text[];
  v_task_id uuid;
  v_queue_name text;
  v_now timestamptz := p_now;
BEGIN
  -- A rejected dependent's fate is the first rejecting resolution in the order fail, cancel, with
  -- ties broken by prerequisite identity. The terminal outcomes are this statement's last write, so
  -- their trigger resolves the next level after this level's evidence exists.
  IF p_rejected_task_ids IS NOT NULL THEN
    PERFORM 1 FROM workhorse.task_runtime runtime
     WHERE runtime.task_id = ANY(p_rejected_task_ids)
     ORDER BY runtime.task_id FOR UPDATE;
    v_now := GREATEST(p_now, clock_timestamp());

    -- A rejection flag with no rejecting edge has drifted from the edges. The settlement recounts
    -- that dependent's pending edges and records a dependency_counter_repaired event. With no
    -- pending edge the dependent releases; otherwise it stays blocked with the recounted values.
    WITH unexplained AS MATERIALIZED (
      SELECT runtime.task_id, edges.pending_edges
        FROM workhorse.task_runtime runtime
        CROSS JOIN LATERAL (
          SELECT count(*)::integer AS pending_edges
            FROM workhorse.task_dependency dependency
           WHERE dependency.dependent_task_id = runtime.task_id
             AND dependency.released_at IS NULL
        ) edges
       WHERE runtime.task_id = ANY(p_rejected_task_ids)
         AND runtime.state = 'blocked'
         AND NOT EXISTS (
               SELECT 1 FROM workhorse.task_dependency dependency
                WHERE dependency.dependent_task_id = runtime.task_id
                  AND dependency.resolution IN ('fail', 'cancel')
             )
    ), recounted AS (
      UPDATE workhorse.task_runtime runtime
         SET pending_prerequisites = unexplained.pending_edges, dependency_rejected = false,
             updated_at = v_now
        FROM unexplained
       WHERE runtime.task_id = unexplained.task_id
         AND unexplained.pending_edges <> 0
    ), repairs AS (
      INSERT INTO workhorse.task_event(task_id, event_type, details)
      SELECT unexplained.task_id, 'dependency_counter_repaired', jsonb_build_object(
               'source', 'settlement',
               'pending_edges', unexplained.pending_edges,
               'dependency_rejected', false
             )
        FROM unexplained
       ORDER BY unexplained.task_id
    )
    SELECT array_agg(unexplained.task_id ORDER BY unexplained.task_id)
             FILTER (WHERE unexplained.pending_edges = 0)
      INTO v_repaired_task_ids
      FROM unexplained;
    IF v_repaired_task_ids IS NOT NULL THEN
      v_released_task_ids := v_released_task_ids || v_repaired_task_ids;
      v_released_prerequisite_task_ids := v_released_prerequisite_task_ids
        || array_fill(NULL::uuid, ARRAY[cardinality(v_repaired_task_ids)]);
      v_released_prerequisite_states := v_released_prerequisite_states
        || array_fill(NULL::text, ARRAY[cardinality(v_repaired_task_ids)]);
    END IF;

    WITH settled AS (
      SELECT rejected.task_id,
             CASE WHEN final.resolution = 'fail' THEN 'failed' ELSE 'canceled' END AS state,
             CASE WHEN final.resolution = 'fail'
               THEN 'dependency_failed' ELSE 'dependency_canceled' END AS event_type,
             jsonb_build_object(
               'name', CASE WHEN final.resolution = 'fail'
                 THEN 'DependencyFailed' ELSE 'DependencyCanceled' END,
               'message', CASE WHEN final.resolution = 'fail'
                 THEN 'a prerequisite reached a terminal outcome rejected by dependency policy'
                 ELSE 'a prerequisite reached a terminal outcome that canceled its dependent' END,
               'prerequisite_task_id', final.prerequisite_task_id,
               'prerequisite_state', final.prerequisite_state,
               'policy_action', final.resolution
             ) AS error
        FROM unnest(p_rejected_task_ids) rejected(task_id)
        CROSS JOIN LATERAL (
          SELECT dependency.resolution, dependency.prerequisite_task_id,
                 outcome.state AS prerequisite_state
            FROM workhorse.task_dependency dependency
            LEFT JOIN workhorse.task_outcome outcome
              ON outcome.task_id = dependency.prerequisite_task_id
           WHERE dependency.dependent_task_id = rejected.task_id
             AND dependency.resolution IN ('fail', 'cancel')
           ORDER BY CASE dependency.resolution WHEN 'fail' THEN 0 ELSE 1 END,
                    dependency.prerequisite_task_id
           LIMIT 1
        ) final
    ), removed AS (
      DELETE FROM workhorse.task_runtime runtime
       USING settled
       WHERE runtime.task_id = settled.task_id
         AND runtime.state = 'blocked'
      RETURNING runtime.task_id, runtime.current_attempt, runtime.run_at
    ), events AS (
      INSERT INTO workhorse.task_event(task_id, event_type, details, occurred_at)
      SELECT removed.task_id, settled.event_type, settled.error, v_now
        FROM removed
        JOIN settled USING (task_id)
       ORDER BY removed.task_id
    )
    INSERT INTO workhorse.task_outcome(
      task_id, state, current_attempt, fence_token, run_at, error, finished_at, updated_at,
      history_through_at
    )
    SELECT removed.task_id, settled.state, removed.current_attempt, 0, removed.run_at,
           settled.error, v_now, v_now, v_now
      FROM removed
      JOIN settled USING (task_id)
     ORDER BY removed.task_id;
    GET DIAGNOSTICS v_terminated = ROW_COUNT;
  END IF;
  IF v_released_task_ids IS NULL THEN
    RETURN v_terminated;
  END IF;

  -- Ready dependents take FIFO sequence numbers in identity order. A release that no prerequisite
  -- state explains comes from a counter repair.
  WITH releasing AS (
    SELECT settled.task_id, settled.prerequisite_task_id, settled.prerequisite_state
      FROM unnest(
        v_released_task_ids, v_released_prerequisite_task_ids, v_released_prerequisite_states
      ) settled(task_id, prerequisite_task_id, prerequisite_state)
  ), ready AS (
    SELECT ordered.task_id, nextval('workhorse.ready_sequence_seq') AS sequence
      FROM (
        SELECT runtime.task_id
          FROM workhorse.task_runtime runtime
          JOIN releasing USING (task_id)
         WHERE runtime.run_at <= v_now
         ORDER BY runtime.task_id
        OFFSET 0
      ) ordered
  ), released AS (
    UPDATE workhorse.task_runtime runtime
       SET state = CASE WHEN ready.task_id IS NULL THEN 'scheduled' ELSE 'ready' END,
           ready_at = CASE WHEN ready.task_id IS NOT NULL THEN v_now END,
           sequence = ready.sequence,
           pending_prerequisites = 0,
           dependency_rejected = false,
           updated_at = v_now
      FROM releasing
      LEFT JOIN ready ON ready.task_id = releasing.task_id
     WHERE runtime.task_id = releasing.task_id
       AND runtime.state = 'blocked'
    RETURNING runtime.task_id, runtime.state, runtime.queue_name, runtime.deadline_at
  ), events AS (
    INSERT INTO workhorse.task_event(task_id, event_type, details)
    SELECT released.task_id, 'dependency_released', jsonb_build_object(
             'prerequisite_task_id', releasing.prerequisite_task_id,
             'state', released.state,
             'reason', CASE releasing.prerequisite_state
               WHEN 'succeeded' THEN 'prerequisite_succeeded'
               WHEN 'failed' THEN 'prerequisite_failed_policy'
               WHEN 'canceled' THEN 'prerequisite_canceled_policy'
               ELSE 'dependency_counter_repaired'
             END
           )
      FROM released
      JOIN releasing USING (task_id)
     ORDER BY released.task_id
  )
  SELECT count(*),
         array_agg(released.task_id ORDER BY released.task_id)
           FILTER (WHERE released.deadline_at <= v_now),
         array_agg(DISTINCT released.queue_name ORDER BY released.queue_name)
           FILTER (
             WHERE released.state = 'ready'
               AND (released.deadline_at IS NULL OR released.deadline_at > v_now)
           )
    INTO v_released, v_deadline_task_ids, v_queue_names
    FROM released;
  FOREACH v_task_id IN ARRAY coalesce(v_deadline_task_ids, '{}') LOOP
    PERFORM workhorse.terminalize_deadline_v1(v_task_id);
  END LOOP;
  FOREACH v_queue_name IN ARRAY coalesce(v_queue_names, '{}') LOOP
    PERFORM pg_notify('workhorse_tasks', v_queue_name);
  END LOOP;
  RETURN v_terminated + v_released;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.complete_v1(
  p_task_id uuid, p_worker_id text, p_fence_token bigint, p_result jsonb DEFAULT 'null'::jsonb
) RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_result_max_bytes integer;
  v_now timestamptz;
BEGIN
  IF EXISTS (SELECT 1 FROM workhorse.fast_task_runtime fast WHERE fast.task_id = p_task_id) THEN
    RETURN workhorse.fast_complete_v1(p_task_id, p_worker_id, p_fence_token, p_result);
  END IF;
  SELECT * INTO v_runtime
    FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  v_now := clock_timestamp();
  IF NOT FOUND OR v_runtime.expires_at <= v_now
     OR (v_runtime.deadline_at IS NOT NULL AND v_runtime.deadline_at <= v_now)
     OR (v_runtime.attempt_timeout_at IS NOT NULL AND v_runtime.attempt_timeout_at <= v_now)
     OR v_runtime.cancel_requested_at IS NOT NULL THEN
    RETURN false;
  END IF;
  SELECT task.result_max_bytes INTO STRICT v_result_max_bytes
    FROM workhorse.task task WHERE task.id = p_task_id;
  IF octet_length(COALESCE(p_result, 'null'::jsonb)::text) > v_result_max_bytes THEN
    RAISE EXCEPTION 'result exceeds its configured size limit';
  END IF;
  DELETE FROM workhorse.task_runtime r
   WHERE r.task_id = p_task_id AND r.state = 'active' AND r.worker_id = p_worker_id
     AND r.fence_token = p_fence_token AND r.expires_at > v_now
     AND (r.deadline_at IS NULL OR r.deadline_at > v_now)
     AND (r.attempt_timeout_at IS NULL OR r.attempt_timeout_at > v_now)
     AND r.cancel_requested_at IS NULL
  RETURNING * INTO v_runtime;
  IF NOT FOUND THEN RETURN false; END IF;

  INSERT INTO workhorse.task_outcome(
    task_id, state, current_attempt, fence_token, run_at, result, finished_at, updated_at,
    history_through_at
  ) VALUES (
    p_task_id, 'succeeded', v_runtime.current_attempt, p_fence_token, v_runtime.run_at, p_result,
    v_now, v_now, v_now
  );
  INSERT INTO workhorse.attempt_history(
    task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at,
    occurred_at
  ) VALUES (
    p_task_id, v_runtime.current_attempt, p_fence_token, p_worker_id, 'succeeded',
    v_runtime.attempt_started_at, v_runtime.acquired_at, v_now, v_now
  );
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
    VALUES (
      p_task_id, v_runtime.current_attempt, 'succeeded',
      jsonb_build_object('fence_token', p_fence_token::text), v_now
    );
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.fail_v1(
  p_task_id uuid, p_worker_id text, p_fence_token bigint, p_error jsonb,
  p_retry_delay_ms integer DEFAULT NULL
) RETURNS text
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_task workhorse.task%ROWTYPE;
  v_run_at timestamptz;
  v_state text;
  v_started_at timestamptz;
  v_claimed_at timestamptz;
  v_retry record;
  v_error jsonb;
  v_now timestamptz;
BEGIN
  IF EXISTS (SELECT 1 FROM workhorse.fast_task_runtime fast WHERE fast.task_id = p_task_id) THEN
    RETURN workhorse.fast_fail_v1(p_task_id, p_worker_id, p_fence_token, p_error, p_retry_delay_ms);
  END IF;
  SELECT * INTO v_runtime FROM workhorse.task_runtime r
   WHERE r.task_id = p_task_id AND r.state = 'active' AND r.worker_id = p_worker_id
     AND r.fence_token = p_fence_token
   FOR UPDATE;
  v_now := clock_timestamp();
  IF NOT FOUND OR v_runtime.expires_at <= v_now THEN RETURN 'stale'; END IF;
  IF v_runtime.cancel_requested_at IS NOT NULL THEN RETURN 'cancel_requested'; END IF;
  IF v_runtime.deadline_at IS NOT NULL AND v_runtime.deadline_at <= v_now THEN
    RETURN workhorse.expire_owned_v1(p_task_id, p_worker_id, p_fence_token);
  END IF;
  IF v_runtime.attempt_timeout_at IS NOT NULL
     AND v_runtime.attempt_timeout_at <= v_now THEN
    RETURN workhorse.expire_owned_v1(p_task_id, p_worker_id, p_fence_token);
  END IF;
  SELECT * INTO STRICT v_task FROM workhorse.task j WHERE j.id = p_task_id;
  v_error := workhorse.redact_error_details_v1(
    p_error,
    cardinality(v_task.payload_redact_keys) > 0 OR cardinality(v_task.result_redact_keys) > 0
  );

  IF v_runtime.current_attempt < v_task.max_attempts AND p_retry_delay_ms IS DISTINCT FROM -1 THEN
    v_started_at := v_runtime.attempt_started_at;
    v_claimed_at := v_runtime.acquired_at;
    SELECT * INTO STRICT v_retry FROM workhorse.retry_delay_v1(
      p_task_id, v_runtime.current_attempt, v_task.retry_policy,
      v_runtime.previous_retry_delay_ms, p_retry_delay_ms, 'legacy-handler'
    );
    v_run_at := v_now + make_interval(secs => v_retry.delay_ms::double precision / 1000.0);
    v_state := CASE WHEN v_retry.delay_ms <= 0 THEN 'ready' ELSE 'scheduled' END;
    UPDATE workhorse.task_runtime r
       SET state = v_state, current_attempt = r.current_attempt + 1, fence_token = 0,
           run_at = v_run_at,
           ready_at = CASE WHEN v_state = 'ready' THEN v_now END,
           sequence = CASE WHEN v_state = 'ready' THEN nextval('workhorse.ready_sequence_seq') END,
           worker_id = NULL, acquired_at = NULL, heartbeat_at = NULL, expires_at = NULL,
           wait_name = NULL, attempt_started_at = NULL, execution_used_ms = 0,
           attempt_timeout_at = NULL,
           previous_retry_delay_ms = v_retry.next_previous_retry_delay_ms,
           error = v_error, updated_at = v_now
     WHERE r.task_id = p_task_id AND r.state = 'active' AND r.worker_id = p_worker_id
       AND r.fence_token = p_fence_token AND r.expires_at > v_now
       AND (r.deadline_at IS NULL OR r.deadline_at > v_now)
       AND (r.attempt_timeout_at IS NULL OR r.attempt_timeout_at > v_now)
    RETURNING * INTO v_runtime;
    IF NOT FOUND THEN RETURN 'stale'; END IF;
    IF v_state = 'ready' THEN PERFORM pg_notify('workhorse_tasks', v_task.queue_name); END IF;
    INSERT INTO workhorse.attempt_history(
      task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at, error,
      occurred_at
    )
      VALUES (p_task_id, v_runtime.current_attempt - 1, p_fence_token, p_worker_id, 'retry',
        v_started_at, v_claimed_at, v_now, v_error, v_now);
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
      VALUES (p_task_id, v_runtime.current_attempt - 1, 'retry_scheduled',
        jsonb_build_object('next_attempt', v_runtime.current_attempt, 'run_at', v_run_at,
          'error', v_error, 'retry_policy', v_task.retry_policy,
          'retry_delay_ms', v_retry.delay_ms, 'retry_delay_source', v_retry.source),
        v_now);
  ELSE
    DELETE FROM workhorse.task_runtime r
     WHERE r.task_id = p_task_id AND r.state = 'active' AND r.worker_id = p_worker_id
       AND r.fence_token = p_fence_token AND r.expires_at > v_now
       AND (r.deadline_at IS NULL OR r.deadline_at > v_now)
       AND (r.attempt_timeout_at IS NULL OR r.attempt_timeout_at > v_now)
    RETURNING * INTO v_runtime;
    IF NOT FOUND THEN RETURN 'stale'; END IF;
    v_state := 'failed';
    INSERT INTO workhorse.task_outcome(
      task_id, state, current_attempt, fence_token, run_at, error, finished_at, updated_at,
      history_through_at
    ) VALUES (
      p_task_id, 'failed', v_runtime.current_attempt, p_fence_token, v_runtime.run_at, v_error,
      v_now, v_now, v_now
    );
    INSERT INTO workhorse.attempt_history(
      task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at, error,
      occurred_at
    ) VALUES (
      p_task_id, v_runtime.current_attempt, p_fence_token, p_worker_id, 'failed',
      v_runtime.attempt_started_at, v_runtime.acquired_at, v_now, v_error, v_now
    );
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
      VALUES (
        p_task_id, v_runtime.current_attempt, 'failed', jsonb_build_object('error', v_error), v_now
      );
  END IF;
  RETURN v_state;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.recover_expired_v1(
  p_limit integer DEFAULT 100, p_retry_delay_ms integer DEFAULT NULL
) RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_task workhorse.task%ROWTYPE;
  v_state text;
  v_run_at timestamptz;
  v_error jsonb := jsonb_build_object('name', 'LeaseExpired', 'message', 'worker lease expired');
  v_count integer := 0;
  v_retry record;
  v_retry_delay_ms bigint;
  v_retry_source text;
  v_envelope jsonb;
  v_expired_leases integer := 0;
  v_retried integer := 0;
  v_retry_dimensions jsonb := '[]'::jsonb;
  v_notify_queues text[] := '{}';
  v_notify_queue text;
  -- The three scans compare against one stable time so the deadline and timeout comparisons
  -- seek their partial indexes, and the three scans agree on which work is due.
  v_now timestamptz := clock_timestamp();
  v_limit integer := GREATEST(1, LEAST(p_limit, 10000));
  v_fast record;
  -- tick_v1 sets this when another tick ran the expired-lease scan within half an interval.
  v_skip_expired_leases boolean := COALESCE(
    NULLIF(current_setting('workhorse.recovery_skip_expired_leases', true), ''), 'false'
  )::boolean;
  v_scan_limit integer;
  v_scanned integer := 0;
  v_event_at timestamptz;
BEGIN
  PERFORM set_config('workhorse.recovery_scanned_expired_leases', 'false', true);
  PERFORM set_config('workhorse.recovery_expired_leases', '0', true);
  PERFORM set_config('workhorse.recovery_retried', '0', true);
  PERFORM set_config('workhorse.recovery_retry_dimensions', '[]', true);
  -- Fast-tier rows share this call's limit and counters, so one recovery pass covers both tiers.
  SELECT * INTO STRICT v_fast
    FROM workhorse.fast_recover_expired_v1(v_limit, p_retry_delay_ms, v_now);
  v_count := v_fast.recovered;
  v_expired_leases := v_fast.expired_leases;
  v_retried := v_fast.retried;
  v_retry_dimensions := v_fast.retry_dimensions;
  v_notify_queues := v_fast.queues;
  FOR v_runtime IN
    SELECT runtime.* FROM workhorse.task_runtime runtime
     WHERE runtime.deadline_at IS NOT NULL AND runtime.deadline_at <= v_now
       AND (
         runtime.state <> 'active'
         OR runtime.attempt_timeout_at IS NULL
         OR runtime.attempt_timeout_at > v_now
         OR runtime.deadline_at <= runtime.attempt_timeout_at
       )
     ORDER BY runtime.deadline_at, runtime.task_id FOR UPDATE SKIP LOCKED
     LIMIT GREATEST(0, v_limit - v_count)
  LOOP
    IF workhorse.terminalize_deadline_v1(v_runtime.task_id) THEN
      v_count := v_count + 1;
      v_notify_queues := array_append(v_notify_queues, v_runtime.queue_name);
    END IF;
  END LOOP;

  IF v_count < v_limit THEN
    -- A pending cancellation wins over the timeout, so timeout_owned_v1 settles nothing for it.
    -- The scan skips such a row while its lease is live and its deadline is ahead, as the fast
    -- tier does: a lock that settles nothing makes the heartbeat of its worker busy, and it uses
    -- the limit that real timeouts behind it need (SM-1866).
    FOR v_runtime IN
      SELECT runtime.* FROM workhorse.task_runtime runtime
       WHERE runtime.state = 'active' AND runtime.attempt_timeout_at IS NOT NULL
         AND runtime.attempt_timeout_at <= v_now
         AND (
           runtime.deadline_at IS NULL
           OR runtime.deadline_at > v_now
           OR runtime.attempt_timeout_at < runtime.deadline_at
         )
         AND (runtime.cancel_requested_at IS NULL OR runtime.deadline_at <= v_now)
       ORDER BY runtime.attempt_timeout_at, runtime.task_id FOR UPDATE SKIP LOCKED
       LIMIT GREATEST(0, v_limit - v_count)
    LOOP
      -- The deadline of this row passed after its timeout. The pending cancellation then closes
      -- the task, as terminalize_deadline_v1 does for each cancellation behind a passed deadline.
      IF v_runtime.cancel_requested_at IS NOT NULL THEN
        IF workhorse.terminalize_deadline_v1(v_runtime.task_id) THEN
          v_count := v_count + 1;
          v_notify_queues := array_append(v_notify_queues, v_runtime.queue_name);
        END IF;
        CONTINUE;
      END IF;
      SELECT * INTO STRICT v_task FROM workhorse.task task WHERE task.id = v_runtime.task_id;
      IF workhorse.timeout_owned_v1(
        v_runtime.task_id, v_runtime.worker_id, v_runtime.fence_token
      ) THEN
        v_count := v_count + 1;
        v_notify_queues := array_append(v_notify_queues, v_task.queue_name);
        IF v_runtime.current_attempt < v_task.max_attempts THEN
          v_retried := v_retried + 1;
          v_retry_dimensions := v_retry_dimensions || jsonb_build_array(jsonb_build_object(
            'queue', v_task.queue_name, 'type', v_task.task_type
          ));
        END IF;
      END IF;
    END LOOP;
  END IF;

  IF v_count >= v_limit THEN
    PERFORM set_config('workhorse.recovery_expired_leases', v_expired_leases::text, true);
    PERFORM set_config('workhorse.recovery_retried', v_retried::text, true);
    PERFORM set_config('workhorse.recovery_retry_dimensions', v_retry_dimensions::text, true);
    FOR v_notify_queue IN
      SELECT DISTINCT affected.queue_name
        FROM unnest(v_notify_queues) AS affected(queue_name)
       ORDER BY affected.queue_name
    LOOP
      PERFORM pg_notify('workhorse_tasks', v_notify_queue);
    END LOOP;
    RETURN v_count;
  END IF;

  -- tick_v1 records only a scan that returned fewer rows than its share of the limit. An early
  -- return above, or a scan that fills its share, leaves expired leases behind, so it never spaces
  -- the next scan (SM-1665).
  v_scan_limit := v_limit - v_count;
  FOR v_runtime IN
    SELECT r.* FROM workhorse.task_runtime r
     WHERE NOT v_skip_expired_leases
       AND r.state = 'active' AND r.expires_at <= v_now
       AND (
         r.cancel_requested_at IS NOT NULL
         OR r.deadline_at IS NULL OR r.deadline_at > v_now
       )
       AND (
         r.cancel_requested_at IS NOT NULL
         OR r.attempt_timeout_at IS NULL OR r.attempt_timeout_at > v_now
       )
     ORDER BY r.expires_at, r.task_id FOR UPDATE SKIP LOCKED
     LIMIT v_scan_limit
  LOOP
    v_scanned := v_scanned + 1;
    v_event_at := clock_timestamp();
    SELECT * INTO STRICT v_task FROM workhorse.task j WHERE j.id = v_runtime.task_id;
    IF v_runtime.cancel_requested_at IS NOT NULL THEN
      v_envelope := workhorse.cancellation_envelope_v1(
        v_runtime.cancel_requested_at, v_runtime.cancel_requested_by, v_runtime.cancel_reason
      );
      DELETE FROM workhorse.task_runtime r
       WHERE r.task_id = v_runtime.task_id AND r.state = 'active'
         AND r.fence_token = v_runtime.fence_token AND r.expires_at <= v_event_at
         AND r.cancel_requested_at IS NOT NULL;
      IF NOT FOUND THEN CONTINUE; END IF;
      INSERT INTO workhorse.task_outcome(
        task_id, state, current_attempt, fence_token, run_at, error, finished_at, updated_at,
        history_through_at
      )
        VALUES (
          v_runtime.task_id, 'canceled', v_runtime.current_attempt, v_runtime.fence_token,
          v_runtime.run_at, v_envelope, v_event_at, v_event_at, v_event_at
        );
      INSERT INTO workhorse.attempt_history(
        task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at,
        error, occurred_at
      ) VALUES (
        v_runtime.task_id, v_runtime.current_attempt, v_runtime.fence_token,
        v_runtime.worker_id, 'canceled', v_runtime.attempt_started_at,
        v_runtime.acquired_at, v_event_at, v_envelope, v_event_at
      );
      INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
        VALUES (
          v_runtime.task_id,
          v_runtime.current_attempt,
          'canceled',
          jsonb_build_object(
            'requested_at', v_runtime.cancel_requested_at,
            'requested_by', v_runtime.cancel_requested_by,
            'reason', v_runtime.cancel_reason,
            'fence_token', v_runtime.fence_token::text,
            'source', 'recovered'
          ),
          v_event_at
        );
      v_count := v_count + 1;
      v_expired_leases := v_expired_leases + 1;
      v_notify_queues := array_append(v_notify_queues, v_task.queue_name);
      CONTINUE;
    END IF;
    IF v_runtime.current_attempt < v_task.max_attempts THEN
      SELECT * INTO STRICT v_retry FROM workhorse.retry_delay_v1(
        v_runtime.task_id, v_runtime.current_attempt, v_task.retry_policy,
        v_runtime.previous_retry_delay_ms, p_retry_delay_ms, 'lease-recovery-immediate'
      );
      v_retry_delay_ms := v_retry.delay_ms;
      v_retry_source := v_retry.source;
      v_run_at := v_event_at + make_interval(secs => v_retry_delay_ms::double precision / 1000.0);
      v_state := CASE WHEN v_retry_delay_ms <= 0 THEN 'ready' ELSE 'scheduled' END;
      UPDATE workhorse.task_runtime r
         SET state = v_state, current_attempt = r.current_attempt + 1, fence_token = 0,
             run_at = v_run_at,
             ready_at = CASE WHEN v_state = 'ready' THEN v_event_at END,
             sequence = CASE WHEN v_state = 'ready' THEN nextval('workhorse.ready_sequence_seq') END,
             worker_id = NULL, acquired_at = NULL, heartbeat_at = NULL, expires_at = NULL,
             wait_name = NULL, attempt_started_at = NULL, execution_used_ms = 0,
             attempt_timeout_at = NULL,
             previous_retry_delay_ms = v_retry.next_previous_retry_delay_ms,
             error = v_error, updated_at = v_event_at
       WHERE r.task_id = v_runtime.task_id AND r.state = 'active'
         AND r.fence_token = v_runtime.fence_token AND r.expires_at <= v_event_at;
      IF NOT FOUND THEN CONTINUE; END IF;
      v_retried := v_retried + 1;
      v_retry_dimensions := v_retry_dimensions || jsonb_build_array(jsonb_build_object(
        'queue', v_task.queue_name, 'type', v_task.task_type
      ));
    ELSE
      v_state := 'failed';
      v_retry_delay_ms := NULL;
      v_retry_source := 'terminal';
      DELETE FROM workhorse.task_runtime r
       WHERE r.task_id = v_runtime.task_id AND r.state = 'active'
         AND r.fence_token = v_runtime.fence_token AND r.expires_at <= v_event_at;
      IF NOT FOUND THEN CONTINUE; END IF;
      INSERT INTO workhorse.task_outcome(
        task_id, state, current_attempt, fence_token, run_at, error, finished_at, updated_at,
        history_through_at
      ) VALUES (
        v_runtime.task_id, 'failed', v_runtime.current_attempt, v_runtime.fence_token,
        v_runtime.run_at, v_error, v_event_at, v_event_at, v_event_at
      );
    END IF;
    INSERT INTO workhorse.attempt_history(
      task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at, error,
      occurred_at
    )
      VALUES (v_runtime.task_id, v_runtime.current_attempt, v_runtime.fence_token, v_runtime.worker_id,
        'lease_expired', v_runtime.attempt_started_at, v_runtime.acquired_at, v_event_at, v_error,
        v_event_at);
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
      VALUES (v_runtime.task_id, v_runtime.current_attempt, 'lease_expired',
        jsonb_build_object('fence_token', v_runtime.fence_token::text, 'next_state', v_state,
          'retry_policy', v_task.retry_policy, 'retry_delay_ms', v_retry_delay_ms,
          'retry_delay_source', v_retry_source),
        v_event_at);
    v_count := v_count + 1;
    v_expired_leases := v_expired_leases + 1;
    v_notify_queues := array_append(v_notify_queues, v_task.queue_name);
  END LOOP;
  PERFORM set_config(
    'workhorse.recovery_scanned_expired_leases',
    (NOT v_skip_expired_leases AND v_scanned < v_scan_limit)::text, true
  );
  PERFORM set_config('workhorse.recovery_expired_leases', v_expired_leases::text, true);
  PERFORM set_config('workhorse.recovery_retried', v_retried::text, true);
  PERFORM set_config('workhorse.recovery_retry_dimensions', v_retry_dimensions::text, true);
  FOR v_notify_queue IN
    SELECT DISTINCT affected.queue_name
      FROM unnest(v_notify_queues) AS affected(queue_name)
     ORDER BY affected.queue_name
  LOOP
    PERFORM pg_notify('workhorse_tasks', v_notify_queue);
  END LOOP;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.complete_human_wait_v1(
  p_task_id uuid,
  p_token_name text,
  p_result jsonb,
  p_idempotency_key text,
  p_completed_by text
) RETURNS TABLE (
  status text,
  result jsonb,
  completed_at timestamptz,
  completed_by text
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_wait workhorse.task_human_wait%ROWTYPE;
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_has_runtime boolean;
  v_key_hash bytea;
  v_key_digest text;
  v_fingerprint jsonb;
  v_now timestamptz;
  v_event_at timestamptz;
  v_reason text;
BEGIN
  IF p_token_name IS NULL OR p_token_name = '' OR char_length(p_token_name) > 200 THEN
    RAISE EXCEPTION 'token_name must contain between 1 and 200 characters';
  END IF;
  IF p_token_name <> btrim(p_token_name) THEN
    RAISE EXCEPTION 'token_name must not have leading or trailing whitespace';
  END IF;
  IF p_result IS NULL OR octet_length(p_result::text) > 65536 THEN
    RAISE EXCEPTION 'human wait result must be JSON and at most 65536 bytes';
  END IF;
  IF p_idempotency_key IS NULL OR octet_length(p_idempotency_key) NOT BETWEEN 1 AND 512 THEN
    RAISE EXCEPTION 'human wait idempotency key must contain between 1 and 512 UTF-8 bytes';
  END IF;
  IF p_completed_by IS NULL OR p_completed_by = '' OR char_length(p_completed_by) > 200 THEN
    RAISE EXCEPTION 'human wait completed_by must contain between 1 and 200 characters';
  END IF;

  v_key_hash := workhorse.idempotency_key_hash_v1(
    'human-wait:' || p_task_id::text || ':' || p_token_name, p_idempotency_key
  );
  v_key_digest := left(encode(v_key_hash, 'hex'), 12);
  v_fingerprint := jsonb_build_object('result', p_result, 'completedBy', p_completed_by);
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'workhorse:human-wait:' || p_task_id::text || ':' || p_token_name, 0
  ));

  -- Lock task_runtime, then task, before task_human_wait so purge and terminal pruning cannot
  -- deadlock with human wait completion.
  SELECT * INTO v_runtime
    FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id
   FOR UPDATE;
  v_has_runtime := FOUND;
  PERFORM 1 FROM workhorse.task task
   WHERE task.id = p_task_id
   FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN QUERY VALUES ('not_found'::text, NULL::jsonb, NULL::timestamptz, NULL::text);
    RETURN;
  END IF;
  SELECT * INTO v_wait
    FROM workhorse.task_human_wait stored
   WHERE stored.task_id = p_task_id AND stored.token_name = p_token_name
   FOR UPDATE;
  IF NOT FOUND THEN
    -- Take the transaction ID before the event reads its time, as the cold export frontier needs
    -- (ADR 0121).
    PERFORM pg_current_xact_id();
    v_event_at := clock_timestamp();
    INSERT INTO workhorse.task_event(task_id, event_type, details, occurred_at)
      VALUES (
        p_task_id, 'human_wait_rejected',
        jsonb_build_object(
          'name', p_token_name, 'reason', 'not_waiting', 'completed_by', p_completed_by,
          'idempotency_key_digest', v_key_digest
        ),
        v_event_at
      );
    IF NOT v_has_runtime THEN
      UPDATE workhorse.task_outcome outcome
         SET history_through_at = GREATEST(outcome.history_through_at, v_event_at)
       WHERE outcome.task_id = p_task_id;
    END IF;
    RETURN QUERY VALUES ('not_waiting'::text, NULL::jsonb, NULL::timestamptz, NULL::text);
    RETURN;
  END IF;

  IF v_wait.completed_at IS NOT NULL THEN
    IF v_wait.idempotency_key_hash = v_key_hash THEN
      IF v_wait.request_fingerprint IS DISTINCT FROM v_fingerprint THEN
        v_reason := 'idempotency_conflict';
        status := 'conflict';
      ELSE
        RETURN QUERY VALUES (
          'duplicate'::text, v_wait.result, v_wait.completed_at, v_wait.completed_by
        );
        RETURN;
      END IF;
    ELSE
      v_reason := 'already_completed';
      status := 'already_completed';
    END IF;
    v_event_at := clock_timestamp();
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
      VALUES (
        p_task_id, v_wait.attempt, 'human_wait_rejected',
        jsonb_build_object(
          'name', p_token_name, 'reason', v_reason, 'completed_by', p_completed_by,
          'idempotency_key_digest', v_key_digest
        ),
        v_event_at
      );
    IF NOT v_has_runtime THEN
      UPDATE workhorse.task_outcome outcome
         SET history_through_at = GREATEST(outcome.history_through_at, v_event_at)
       WHERE outcome.task_id = p_task_id;
    END IF;
    RETURN QUERY VALUES (status, v_wait.result, v_wait.completed_at, v_wait.completed_by);
    RETURN;
  END IF;

  v_now := clock_timestamp();
  IF NOT v_has_runtime
     OR v_runtime.state <> 'scheduled'
     OR v_runtime.wait_name IS DISTINCT FROM p_token_name
     OR v_runtime.current_attempt <> v_wait.attempt
     OR (v_runtime.deadline_at IS NOT NULL AND v_runtime.deadline_at <= v_now) THEN
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
      VALUES (
        p_task_id, v_wait.attempt, 'human_wait_rejected',
        jsonb_build_object(
          'name', p_token_name, 'reason', 'stale', 'completed_by', p_completed_by,
          'idempotency_key_digest', v_key_digest
        ),
        v_now
      );
    IF NOT v_has_runtime THEN
      UPDATE workhorse.task_outcome outcome
         SET history_through_at = GREATEST(outcome.history_through_at, v_now)
       WHERE outcome.task_id = p_task_id;
    END IF;
    RETURN QUERY VALUES ('stale'::text, NULL::jsonb, NULL::timestamptz, NULL::text);
    RETURN;
  END IF;

  UPDATE workhorse.task_human_wait stored
     SET result = p_result, idempotency_key_hash = v_key_hash,
         request_fingerprint = v_fingerprint, completed_by = p_completed_by, completed_at = v_now
   WHERE stored.task_id = p_task_id AND stored.token_name = p_token_name
   RETURNING * INTO v_wait;
  UPDATE workhorse.task_runtime runtime
     SET state = 'ready', run_at = v_now, ready_at = v_now,
         sequence = nextval('workhorse.ready_sequence_seq'), wait_name = NULL,
         deadline_at = (SELECT task.deadline_at FROM workhorse.task task WHERE task.id = p_task_id),
         updated_at = v_now
   WHERE runtime.task_id = p_task_id;
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
    VALUES (
      p_task_id, v_wait.attempt, 'human_wait_completed',
      jsonb_build_object(
        'name', p_token_name, 'completed_by', p_completed_by,
        'idempotency_key_digest', v_key_digest, 'result_bytes', octet_length(p_result::text)
      ),
      v_now
    );
  PERFORM pg_notify('workhorse_tasks', v_runtime.queue_name);
  RETURN QUERY VALUES ('completed'::text, v_wait.result, v_wait.completed_at, v_wait.completed_by);
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.terminalize_deadline_v1(p_task_id uuid)
RETURNS boolean
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_error jsonb;
  v_worker_id text;
  v_fence_token bigint := 0;
  v_claimed_at timestamptz;
  v_attributed boolean := false;
  v_now timestamptz;
BEGIN
  IF EXISTS (SELECT 1 FROM workhorse.fast_task_runtime fast WHERE fast.task_id = p_task_id) THEN
    RETURN workhorse.fast_terminalize_deadline_v1(p_task_id);
  END IF;
  SELECT * INTO v_runtime FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id FOR UPDATE;
  v_now := clock_timestamp();
  IF NOT FOUND OR v_runtime.deadline_at IS NULL
     OR v_runtime.deadline_at > v_now THEN RETURN false; END IF;
  IF v_runtime.cancel_requested_at IS NOT NULL THEN
    v_error := workhorse.cancellation_envelope_v1(
      v_runtime.cancel_requested_at, v_runtime.cancel_requested_by, v_runtime.cancel_reason
    );
    DELETE FROM workhorse.task_runtime runtime WHERE runtime.task_id = p_task_id;
    INSERT INTO workhorse.task_outcome(
      task_id, state, current_attempt, fence_token, run_at, error, finished_at, updated_at,
      history_through_at
    ) VALUES (
      p_task_id, 'canceled', v_runtime.current_attempt, v_runtime.fence_token,
      v_runtime.run_at, v_error, v_now, v_now, v_now
    );
    INSERT INTO workhorse.attempt_history(
      task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at,
      error, occurred_at
    ) VALUES (
      p_task_id, v_runtime.current_attempt, v_runtime.fence_token, v_runtime.worker_id,
      'canceled', v_runtime.attempt_started_at, v_runtime.acquired_at, v_now, v_error, v_now
    );
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
      VALUES (
        p_task_id, v_runtime.current_attempt, 'canceled',
        jsonb_build_object(
          'requested_at', v_runtime.cancel_requested_at,
          'requested_by', v_runtime.cancel_requested_by,
          'reason', v_runtime.cancel_reason,
          'fence_token', v_runtime.fence_token::text,
          'source', 'deadline_reaper'
        ),
        v_now
      );
    RETURN true;
  END IF;
  v_error := workhorse.deadline_envelope_v1(v_runtime.deadline_at);
  IF v_runtime.state = 'active' THEN
    v_worker_id := v_runtime.worker_id;
    v_fence_token := v_runtime.fence_token;
    v_claimed_at := v_runtime.acquired_at;
    v_attributed := true;
  ELSIF v_runtime.attempt_started_at IS NOT NULL THEN
    -- A suspension retains the attribution of the worker that ran the handler. A task an owner
    -- released through release_owned_v1 keeps attempt_started_at but retains none, because no
    -- worker reached the handler; it closes like never-started work.
    SELECT provenance.worker_id, provenance.fence_token, provenance.claimed_at
      INTO v_worker_id, v_fence_token, v_claimed_at
      FROM (
        SELECT wait_row.worker_id, wait_row.fence_token, wait_row.claimed_at,
               wait_row.created_at, wait_row.wait_name AS name
          FROM workhorse.task_wait wait_row
         WHERE wait_row.task_id = p_task_id AND wait_row.attempt = v_runtime.current_attempt
        UNION ALL
        SELECT signal.worker_id, signal.fence_token, signal.claimed_at,
               signal.created_at, signal.signal_name AS name
          FROM workhorse.task_signal_wait signal
         WHERE signal.task_id = p_task_id AND signal.attempt = v_runtime.current_attempt
        UNION ALL
        SELECT human_wait.worker_id, human_wait.fence_token, human_wait.claimed_at,
               human_wait.created_at, human_wait.token_name AS name
          FROM workhorse.task_human_wait human_wait
         WHERE human_wait.task_id = p_task_id
           AND human_wait.attempt = v_runtime.current_attempt
      ) provenance
     ORDER BY provenance.created_at DESC, provenance.name DESC LIMIT 1;
    v_attributed := FOUND;
    IF NOT v_attributed THEN v_fence_token := 0; END IF;
  END IF;
  DELETE FROM workhorse.task_runtime runtime WHERE runtime.task_id = p_task_id;
  INSERT INTO workhorse.task_outcome(
    task_id, state, current_attempt, fence_token, run_at, error, finished_at, updated_at,
    history_through_at
  ) VALUES (
    p_task_id, 'failed', v_runtime.current_attempt, v_fence_token, v_runtime.run_at, v_error,
    v_now, v_now, v_now
  );
  IF v_attributed THEN
    INSERT INTO workhorse.attempt_history(
      task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at,
      error, occurred_at
    ) VALUES (
      p_task_id, v_runtime.current_attempt, v_fence_token, v_worker_id,
      'deadline_exceeded', v_runtime.attempt_started_at, v_claimed_at, v_now, v_error, v_now
    );
  END IF;
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
    VALUES (
      p_task_id,
      CASE WHEN v_attributed THEN v_runtime.current_attempt END,
      'deadline_exceeded',
      jsonb_build_object(
        'deadline_at', v_runtime.deadline_at,
        'fence_token', v_fence_token::text,
        'started', v_attributed
      ),
      v_now
    );
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.cancel_v1(
  p_task_id uuid, p_requested_by text DEFAULT NULL, p_reason text DEFAULT NULL
) RETURNS TABLE (
  status text, state text, current_attempt integer, requested_at timestamptz,
  requested_by text, reason text, finished_at timestamptz
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_outcome workhorse.task_outcome%ROWTYPE;
  v_now timestamptz;
  v_fence_token bigint := 0;
  v_worker_id text;
  v_claimed_at timestamptz;
  v_attempt integer;
  v_envelope jsonb;
  v_fast_outcome workhorse.fast_task_outcome%ROWTYPE;
BEGIN
  IF p_task_id IS NULL THEN RAISE EXCEPTION 'task_id is required'; END IF;
  IF p_requested_by IS NOT NULL
     AND (p_requested_by = '' OR char_length(p_requested_by) > 200) THEN
    RAISE EXCEPTION 'requested_by must contain between 1 and 200 characters';
  END IF;
  IF p_reason IS NOT NULL AND (p_reason = '' OR char_length(p_reason) > 2000) THEN
    RAISE EXCEPTION 'reason must contain between 1 and 2000 characters';
  END IF;

  -- A fast-tier task that settles between this check and its lock falls through to the outcome
  -- lookup below, which reads both outcome tables.
  IF EXISTS (SELECT 1 FROM workhorse.fast_task_runtime fast WHERE fast.task_id = p_task_id) THEN
    RETURN QUERY SELECT * FROM workhorse.fast_cancel_v1(p_task_id, p_requested_by, p_reason);
    IF FOUND THEN RETURN; END IF;
  END IF;

  SELECT * INTO v_runtime
    FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id
   FOR UPDATE;
  IF FOUND THEN
    v_now := clock_timestamp();
    IF v_runtime.state = 'active' THEN
      IF v_runtime.cancel_requested_at IS NULL THEN
        UPDATE workhorse.task_runtime runtime
           SET cancel_requested_at = v_now,
               cancel_requested_by = p_requested_by,
               cancel_reason = p_reason,
               updated_at = v_now
         WHERE runtime.task_id = p_task_id AND runtime.state = 'active'
           AND runtime.cancel_requested_at IS NULL
        RETURNING * INTO v_runtime;
        IF FOUND THEN
          INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
            VALUES (
              p_task_id,
              v_runtime.current_attempt,
              'cancel_requested',
              jsonb_build_object(
                'requested_at', v_now,
                'requested_by', p_requested_by,
                'reason', p_reason,
                'fence_token', v_runtime.fence_token::text
              ),
              v_now
            );
        END IF;
      END IF;
      RETURN QUERY VALUES (
        'cancel_requested'::text,
        'active'::text,
        v_runtime.current_attempt,
        v_runtime.cancel_requested_at,
        v_runtime.cancel_requested_by,
        v_runtime.cancel_reason,
        NULL::timestamptz
      );
      RETURN;
    END IF;

    -- A suspended logical attempt retains its original worker/fence attribution in its timer or
    -- signal or human boundary even though scheduled runtime ownership has been released. A task an
    -- owner released through release_owned_v1 keeps attempt_started_at but retains none, because
    -- no worker reached the handler; it closes like never-started work.
    IF v_runtime.attempt_started_at IS NOT NULL THEN
      SELECT provenance.fence_token, provenance.worker_id, provenance.attempt,
             provenance.claimed_at
        INTO v_fence_token, v_worker_id, v_attempt, v_claimed_at
        FROM (
          SELECT wait_row.fence_token, wait_row.worker_id, wait_row.attempt,
                 wait_row.claimed_at, wait_row.created_at, wait_row.wait_name AS name
            FROM workhorse.task_wait wait_row
           WHERE wait_row.task_id = p_task_id AND wait_row.attempt = v_runtime.current_attempt
          UNION ALL
          SELECT signal.fence_token, signal.worker_id, signal.attempt,
                 signal.claimed_at, signal.created_at, signal.signal_name AS name
            FROM workhorse.task_signal_wait signal
           WHERE signal.task_id = p_task_id AND signal.attempt = v_runtime.current_attempt
          UNION ALL
          SELECT human_wait.fence_token, human_wait.worker_id, human_wait.attempt,
                 human_wait.claimed_at, human_wait.created_at, human_wait.token_name AS name
            FROM workhorse.task_human_wait human_wait
           WHERE human_wait.task_id = p_task_id
             AND human_wait.attempt = v_runtime.current_attempt
        ) provenance
       ORDER BY provenance.created_at DESC, provenance.name DESC
       LIMIT 1;
      IF NOT FOUND THEN v_fence_token := 0; END IF;
    END IF;
    v_envelope := workhorse.cancellation_envelope_v1(v_now, p_requested_by, p_reason);
    DELETE FROM workhorse.task_runtime runtime WHERE runtime.task_id = p_task_id;
    INSERT INTO workhorse.task_outcome(
      task_id, state, current_attempt, fence_token, run_at, error, finished_at, updated_at,
      history_through_at
    ) VALUES (
      p_task_id, 'canceled', v_runtime.current_attempt, v_fence_token, v_runtime.run_at,
      v_envelope, v_now, v_now, v_now
    ) RETURNING * INTO v_outcome;
    IF v_attempt IS NOT NULL THEN
      INSERT INTO workhorse.attempt_history(
        task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at,
        error, occurred_at
      ) VALUES (
        p_task_id, v_attempt, v_fence_token, v_worker_id, 'canceled',
        v_runtime.attempt_started_at, v_claimed_at, v_now, v_envelope, v_now
      );
    END IF;
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
      VALUES (
        p_task_id,
        v_attempt,
        'canceled',
        jsonb_build_object(
          'requested_at', v_now,
          'requested_by', p_requested_by,
          'reason', p_reason,
          'fence_token', v_fence_token::text,
          'source', 'immediate'
        ),
        v_now
      );
    RETURN QUERY VALUES (
      'canceled'::text, 'canceled'::text, v_runtime.current_attempt,
      v_now, p_requested_by, p_reason, v_outcome.finished_at
    );
    RETURN;
  END IF;

  SELECT * INTO v_outcome FROM workhorse.task_outcome outcome WHERE outcome.task_id = p_task_id;
  IF FOUND THEN
    IF v_outcome.state = 'canceled' THEN
      RETURN QUERY VALUES (
        'canceled'::text,
        v_outcome.state,
        v_outcome.current_attempt,
        NULLIF(v_outcome.error->>'requested_at', '')::timestamptz,
        v_outcome.error->>'requested_by',
        v_outcome.error->>'reason',
        v_outcome.finished_at
      );
    ELSE
      RETURN QUERY VALUES (
        'already_terminal'::text, v_outcome.state, v_outcome.current_attempt,
        NULL::timestamptz, NULL::text, NULL::text, v_outcome.finished_at
      );
    END IF;
    RETURN;
  END IF;

  SELECT * INTO v_fast_outcome FROM workhorse.fast_task_outcome outcome
   WHERE outcome.task_id = p_task_id;
  IF FOUND THEN
    IF v_fast_outcome.state = 'canceled' THEN
      RETURN QUERY VALUES (
        'canceled'::text, v_fast_outcome.state, v_fast_outcome.attempt,
        NULLIF(v_fast_outcome.error->>'requested_at', '')::timestamptz,
        v_fast_outcome.error->>'requested_by', v_fast_outcome.error->>'reason',
        v_fast_outcome.finished_at
      );
    ELSE
      RETURN QUERY VALUES (
        'already_terminal'::text, v_fast_outcome.state, v_fast_outcome.attempt,
        NULL::timestamptz, NULL::text, NULL::text, v_fast_outcome.finished_at
      );
    END IF;
    RETURN;
  END IF;

  RETURN QUERY VALUES (
    'not_found'::text, NULL::text, NULL::integer, NULL::timestamptz,
    NULL::text, NULL::text, NULL::timestamptz
  );
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.add_task_group_members_v1(
  p_group_id uuid,
  p_requests jsonb,
  p_member_task_id uuid DEFAULT NULL,
  p_worker_id text DEFAULT NULL,
  p_fence_token bigint DEFAULT NULL
) RETURNS TABLE (ordinal integer, task_id uuid, outcome text, reason text)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_diagnostic text;
  v_group workhorse.task_group%ROWTYPE;
  v_member workhorse.task_runtime%ROWTYPE;
  v_refusal text;
  v_fast_queue text;
  v_fast_ordinal integer;
  v_row record;
  v_member_group_id uuid;
  v_lock record;
  v_new_task_ids uuid[] := '{}';
  v_total integer;
  v_opened integer;
  v_counted_task_ids uuid[];
  v_counted_states text[];
  v_now timestamptz := clock_timestamp();
BEGIN
  IF p_group_id IS NULL THEN RAISE EXCEPTION 'task group identity is required'; END IF;
  IF p_requests IS NULL OR jsonb_typeof(p_requests) <> 'array' THEN
    RAISE EXCEPTION 'requests must be a JSON array';
  END IF;
  IF jsonb_array_length(p_requests) > 1000 THEN
    RAISE EXCEPTION 'a task group add accepts at most 1000 tasks';
  END IF;
  IF (p_member_task_id IS NULL) <> (p_worker_id IS NULL)
     OR (p_member_task_id IS NULL) <> (p_fence_token IS NULL) THEN
    RAISE EXCEPTION 'a member add requires the member task, worker, and fence token';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_requests) input(request)
     WHERE jsonb_typeof(input.request) = 'object'
       AND (input.request ? 'debounce' OR input.request ? 'throttle')
  ) THEN
    RAISE EXCEPTION 'a task group add cannot use debounce or throttle';
  END IF;

  -- Every enqueue call takes its key locks, then its tier locks, then its row locks (SM-2006).
  -- Always take the idempotency key advisory locks in canonical order before tier and row locks,
  -- including under read committed, so concurrent enqueues and group adds cannot deadlock on key
  -- vs. group/row lock order.
  FOR v_lock IN
    SELECT ordered.scope, ordered.key
      FROM (
        SELECT DISTINCT
               COALESCE(input.request->'idempotency'->>'scope', 'default') COLLATE "C" AS scope,
               (input.request->'idempotency'->>'key') COLLATE "C" AS key
          FROM jsonb_array_elements(p_requests) input(request)
         WHERE jsonb_typeof(input.request) = 'object' AND input.request ? 'idempotency'
      ) ordered
     WHERE ordered.key IS NOT NULL
     ORDER BY ordered.scope, ordered.key
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(v_lock.scope || chr(31) || v_lock.key, 0));
  END LOOP;

  -- A purge creates the row of its queue before it locks the tasks of that queue, so the add
  -- takes the tier locks before any row lock. Otherwise it could hold a prerequisite that the purge
  -- waits for while it waits for the uncommitted row of the purge.
  PERFORM workhorse.lock_queue_tiers_v1(ARRAY(
    SELECT DISTINCT candidate->>'queue' FROM jsonb_array_elements(p_requests) candidate
  ));

  -- Serialize group adds against cancel_task_group_v1 on the same group before taking any
  -- task_runtime row lock, so an add cannot hold FOR KEY SHARE on a blocked dependent while
  -- waiting for the group shards that cancel_task_group_v1 holds during dependent settlement.
  PERFORM pg_advisory_xact_lock(hashtextextended('workhorse:task-group:' || p_group_id::text, 0));

  -- Completion, cancellation, and purge lock a runtime row before the shard and group rows. Lock
  -- the prerequisites of the requests first, so an add that names a member as a prerequisite takes
  -- the same order and cannot deadlock with that member's completion. A member add also locks the
  -- member's runtime row in this pass. Non-blocked rows (including the member) come before blocked
  -- prerequisite rows, in identity order inside each part, matching
  -- lock_enqueue_prerequisites_internal_v1 and cancel_task_group_v1.
  IF p_member_task_id IS NOT NULL THEN
    FOR v_lock IN
      SELECT locked.task_id,
             bool_or(locked.task_id <> p_member_task_id AND EXISTS (
               SELECT 1 FROM workhorse.task_runtime runtime
                WHERE runtime.task_id = locked.task_id AND runtime.state = 'blocked'
             )) AS blocked
        FROM unnest(
          workhorse.enqueue_prerequisite_task_ids_internal_v1(p_requests) || p_member_task_id
        ) locked(task_id)
       GROUP BY locked.task_id
       ORDER BY blocked, locked.task_id
    LOOP
      IF v_lock.task_id = p_member_task_id THEN
        SELECT * INTO v_member FROM workhorse.task_runtime runtime
         WHERE runtime.task_id = p_member_task_id FOR NO KEY UPDATE;
      ELSE
        PERFORM 1 FROM workhorse.task_runtime runtime
         WHERE runtime.task_id = v_lock.task_id FOR KEY SHARE;
      END IF;
    END LOOP;
  END IF;
  PERFORM workhorse.lock_enqueue_prerequisites_internal_v1(p_requests);
  PERFORM 1 FROM workhorse.task_group_shard shard
   WHERE shard.group_id = p_group_id
   ORDER BY shard.shard FOR UPDATE;
  SELECT * INTO v_group FROM workhorse.task_group task_group
   WHERE task_group.id = p_group_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'task group % does not exist', p_group_id; END IF;
  v_refusal := CASE
    WHEN v_group.canceled_at IS NOT NULL THEN 'canceled'
    WHEN v_group.state = 'finished' THEN 'finished'
    WHEN p_member_task_id IS NOT NULL AND NOT COALESCE(
      v_member.state = 'active'
        AND v_member.worker_id = p_worker_id
        AND v_member.fence_token = p_fence_token
        AND v_member.expires_at > clock_timestamp()
        AND (v_member.deadline_at IS NULL OR v_member.deadline_at > clock_timestamp())
        AND (v_member.attempt_timeout_at IS NULL
          OR v_member.attempt_timeout_at > clock_timestamp())
        AND v_member.cancel_requested_at IS NULL
        AND EXISTS (
          SELECT 1 FROM workhorse.task_group_member member
           WHERE member.task_id = p_member_task_id AND member.group_id = p_group_id
        ),
      false
    ) THEN 'not_running_member'
    WHEN v_group.state = 'sealed' AND p_member_task_id IS NULL THEN 'sealed'
  END;
  IF v_refusal IS NOT NULL THEN
    v_diagnostic := jsonb_build_object(
      'groupId', p_group_id, 'state', v_group.state, 'reason', v_refusal
    )::text;
    RAISE EXCEPTION USING
      ERRCODE = 'P1008',
      MESSAGE = 'the task group does not accept tasks',
      DETAIL = v_diagnostic,
      HINT = v_diagnostic;
  END IF;

  -- A fast-tier task records no outcome row that a group could count (ADR 0077).
  SELECT input.request->>'queue', input.ordinality::integer
    INTO v_fast_queue, v_fast_ordinal
    FROM jsonb_array_elements(p_requests) WITH ORDINALITY input(request, ordinality)
   WHERE input.request->>'queue' = ANY(workhorse.lock_queue_tiers_v1(ARRAY(
     SELECT DISTINCT candidate->>'queue' FROM jsonb_array_elements(p_requests) candidate
   )))
   ORDER BY input.ordinality
   LIMIT 1;
  IF FOUND THEN
    PERFORM workhorse.reject_fast_feature_v1(v_fast_queue, 'task groups', v_fast_ordinal);
  END IF;

  FOR v_row IN SELECT * FROM workhorse.enqueue_many_v1(p_requests) enqueued
                ORDER BY enqueued.ordinal LOOP
    IF v_row.outcome = 'contract_mismatch' THEN
      -- Nothing was enqueued. The caller refreshes its contracts and calls again.
      ordinal := v_row.ordinal;
      task_id := NULL;
      outcome := v_row.outcome;
      reason := v_row.reason;
      RETURN NEXT;
      RETURN;
    END IF;
    IF v_row.outcome = 'accepted' THEN
      v_new_task_ids := array_append(v_new_task_ids, v_row.task_id);
    ELSIF NOT v_row.task_id = ANY(v_new_task_ids) THEN
      SELECT member.group_id INTO v_member_group_id
        FROM workhorse.task_group_member member WHERE member.task_id = v_row.task_id;
      IF v_member_group_id IS DISTINCT FROM p_group_id THEN
        v_diagnostic := jsonb_build_object(
          'groupId', p_group_id, 'taskId', v_row.task_id, 'ordinal', v_row.ordinal,
          'memberOf', v_member_group_id
        )::text;
        RAISE EXCEPTION USING
          ERRCODE = 'P1010',
          MESSAGE = 'enqueue idempotency returned a task that is not a member of the task group',
          DETAIL = v_diagnostic,
          HINT = v_diagnostic;
      END IF;
    END IF;
    ordinal := v_row.ordinal;
    task_id := v_row.task_id;
    outcome := v_row.outcome;
    reason := v_row.reason;
    RETURN NEXT;
  END LOOP;

  IF cardinality(v_new_task_ids) = 0 THEN RETURN; END IF;
  SELECT COALESCE(sum(shard.total_count), 0)::integer INTO v_total
    FROM workhorse.task_group_shard shard WHERE shard.group_id = p_group_id;
  IF v_total + cardinality(v_new_task_ids) > workhorse.task_group_member_limit_v1() THEN
    v_diagnostic := jsonb_build_object(
      'groupId', p_group_id, 'limit', workhorse.task_group_member_limit_v1(),
      'total', v_total, 'requested', cardinality(v_new_task_ids)
    )::text;
    RAISE EXCEPTION USING
      ERRCODE = 'P1009',
      MESSAGE = 'a task group accepts at most 100000 member tasks',
      DETAIL = v_diagnostic,
      HINT = v_diagnostic;
  END IF;
  INSERT INTO workhorse.task_group_member(task_id, group_id, position, added_at)
  SELECT added.task_id, p_group_id, v_total + added.ordinality::integer, v_now
    FROM unnest(v_new_task_ids) WITH ORDINALITY added(task_id, ordinality);
  -- A member task uses the shard (position - 1) mod shard_count. A shard whose pending count
  -- changes from 0 to more than 0 increases pending_shard_count.
  WITH added AS (
    SELECT ((v_total + slot.ordinality - 1) % v_group.shard_count)::smallint AS shard,
           count(*)::integer AS members
      FROM generate_series(1, cardinality(v_new_task_ids)) slot(ordinality)
     GROUP BY 1
  ), changed AS (
    UPDATE workhorse.task_group_shard shard
       SET total_count = shard.total_count + added.members
      FROM added
     WHERE shard.group_id = p_group_id AND shard.shard = added.shard
    RETURNING shard.total_count - added.members - shard.succeeded_count - shard.failed_count
                - shard.canceled_count AS pending_before
  )
  SELECT count(*) FILTER (WHERE changed.pending_before = 0)::integer INTO v_opened FROM changed;
  UPDATE workhorse.task_group task_group
     SET pending_shard_count = task_group.pending_shard_count + v_opened,
         updated_at = v_now
   WHERE task_group.id = p_group_id;

  -- An enqueue can write an outcome at once, for example for a deadline in the past or a rejected
  -- prerequisite. That outcome came before the membership row, so the trigger did not record it.
  SELECT array_agg(task_outcome.task_id ORDER BY task_outcome.task_id),
         array_agg(task_outcome.state ORDER BY task_outcome.task_id)
    INTO v_counted_task_ids, v_counted_states
    FROM workhorse.task_outcome task_outcome
   WHERE task_outcome.task_id = ANY(v_new_task_ids);
  IF v_counted_task_ids IS NOT NULL THEN
    PERFORM workhorse.count_task_group_outcomes_internal_v1(v_counted_task_ids, v_counted_states);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.cancel_task_group_v1(
  p_group_id uuid,
  p_requested_by text,
  p_reason text,
  p_request_id text
) RETURNS TABLE (
  group_id uuid, state text, result text, total integer, succeeded integer, failed integer,
  canceled integer, pending integer, created_at timestamptz, sealed_at timestamptz,
  finished_at timestamptz, canceled_at timestamptz, canceled_by text, cancel_reason text,
  callbacks jsonb
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_group workhorse.task_group%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_request_id_length integer;
  v_request_id_preview text;
  v_task_id uuid;
  v_canceled integer := 0;
BEGIN
  IF p_group_id IS NULL THEN RAISE EXCEPTION 'task group identity is required'; END IF;
  IF p_requested_by IS NULL OR p_requested_by = '' OR char_length(p_requested_by) > 200 THEN
    RAISE EXCEPTION 'requested_by must contain between 1 and 200 characters';
  END IF;
  IF p_reason IS NULL OR p_reason = '' OR char_length(p_reason) > 2000 THEN
    RAISE EXCEPTION 'reason must contain between 1 and 2000 characters';
  END IF;
  IF p_request_id IS NULL OR p_request_id = '' OR octet_length(p_request_id) > 512 THEN
    RAISE EXCEPTION 'request_id must contain between 1 and 512 UTF-8 bytes';
  END IF;
  v_request_id_length := char_length(p_request_id);
  v_request_id_preview := CASE
    WHEN v_request_id_length <= 4 THEN repeat('•', v_request_id_length)
    WHEN v_request_id_length <= 8 THEN left(p_request_id, 2) || '…' || right(p_request_id, 2)
    ELSE left(p_request_id, 8) || '…' || right(p_request_id, 4)
  END;

  -- Serialize concurrent group cancellations before taking tier or row locks. Two groups whose
  -- members share diamond dependents can otherwise assign different relative depths to the same
  -- blocked tasks and deadlock on task_runtime.
  PERFORM pg_advisory_xact_lock(hashtextextended('workhorse:cancel-task-group', 0));

  -- The cancel can finish the group, and the finish enqueues the callbacks. Every enqueue call
  -- takes its tier locks before its row locks (SM-2006), so the cancel locks the tiers of the
  -- callback queues first. The callbacks of a group never change after its creation, so a read
  -- without a lock finds them. Outside read committed this creates the queue_control row of each
  -- callback queue before the member locks. A purge of that queue creates the same row before it
  -- locks its tasks, so the cancel cannot hold a member that the purge waits for while it waits
  -- for the uncommitted row of the purge. A queue name that the callback enqueue rejects is left
  -- to that rejection, which records a callback_failed event. At read committed a tier lock takes
  -- no row lock, so the cancel takes the tier locks in the callback enqueue as before.
  --
  -- A completion of the last member outside read committed still locks the member before the tier
  -- of a callback queue, so it can deadlock with this cancel. Before, the cancel waited for the
  -- member and failed with SQLSTATE 40001 instead.
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    PERFORM workhorse.lock_queue_tiers_v1(ARRAY(
      SELECT DISTINCT callback.request->>'queue'
        FROM workhorse.task_group task_group
        CROSS JOIN LATERAL (
          VALUES (task_group.on_finish), (task_group.on_success), (task_group.on_failure)
        ) callback(request)
       WHERE task_group.id = p_group_id
         AND task_group.state <> 'finished'
         AND jsonb_typeof(callback.request) = 'object'
         AND COALESCE(callback.request->>'queue', '') <> ''
         AND octet_length(callback.request->>'queue') <= 256
    ));
  END IF;

  -- Serialize against add_task_group_members_v1 on the same group before taking any task_runtime
  -- row lock, so an add cannot hold FOR KEY SHARE on a blocked dependent while waiting for this
  -- group's shards during dependent settlement.
  PERFORM pg_advisory_xact_lock(hashtextextended('workhorse:task-group:' || p_group_id::text, 0));

  -- Pre-lock live pending members of this group (non-blocked first, then blocked, in task_id
  -- order) before locking shard and group rows, matching the non-blocked-first order of
  -- add_task_group_members_v1 and lock_enqueue_prerequisites_internal_v1 without pre-locking
  -- outside descendants that could invert failure settlement order.
  FOR v_task_id IN
    SELECT runtime.task_id
      FROM workhorse.task_group_member member
      JOIN workhorse.task_runtime runtime ON runtime.task_id = member.task_id
     WHERE member.group_id = p_group_id AND member.outcome IS NULL
     ORDER BY (runtime.state = 'blocked'), runtime.task_id
  LOOP
    PERFORM 1 FROM workhorse.task_runtime runtime
     WHERE runtime.task_id = v_task_id
     FOR UPDATE;
  END LOOP;
  PERFORM 1 FROM workhorse.task_group_shard shard
   WHERE shard.group_id = p_group_id
   ORDER BY shard.shard FOR UPDATE;
  SELECT * INTO v_group FROM workhorse.task_group task_group
   WHERE task_group.id = p_group_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF v_group.state = 'finished' THEN
    RETURN QUERY SELECT * FROM workhorse.get_task_group_v1(p_group_id);
    RETURN;
  END IF;

  IF v_group.state = 'open' THEN
    UPDATE workhorse.task_group task_group
       SET state = 'sealed', sealed_at = v_now, updated_at = v_now
     WHERE task_group.id = p_group_id;
    INSERT INTO workhorse.task_group_event(group_id, event_type, details, occurred_at)
    VALUES (p_group_id, 'sealed', jsonb_build_object('total', (
      SELECT COALESCE(sum(shard.total_count), 0)::integer
        FROM workhorse.task_group_shard shard WHERE shard.group_id = p_group_id
    )), v_now);
  END IF;
  IF v_group.canceled_at IS NULL THEN
    UPDATE workhorse.task_group task_group
       SET canceled_at = v_now, canceled_by = p_requested_by, cancel_reason = p_reason,
           updated_at = v_now
     WHERE task_group.id = p_group_id;
  END IF;

  FOR v_task_id IN
    SELECT member.task_id
      FROM workhorse.task_group_member member
     WHERE member.group_id = p_group_id
       AND member.outcome IS NULL
       AND EXISTS (
             SELECT 1 FROM workhorse.task_runtime runtime WHERE runtime.task_id = member.task_id
           )
     ORDER BY member.task_id
  LOOP
    PERFORM workhorse.cancel_v1(v_task_id, p_requested_by, p_reason);
    v_canceled := v_canceled + 1;
    IF v_canceled % 100 = 0 THEN
      PERFORM workhorse.apply_task_group_outcomes_internal_v1(ARRAY[p_group_id]);
    END IF;
  END LOOP;
  PERFORM workhorse.apply_task_group_outcomes_internal_v1(ARRAY[p_group_id]);

  INSERT INTO workhorse.task_group_event(group_id, event_type, details)
  VALUES (p_group_id, 'canceled', jsonb_build_object(
    'requested_by', p_requested_by,
    'request_reason', p_reason,
    'request_id_preview', v_request_id_preview,
    'request_id_digest', left(encode(sha256(convert_to(p_request_id, 'UTF8')), 'hex'), 12),
    'request_id_length', v_request_id_length,
    'members', v_canceled
  ));
  -- An empty group, or a group whose members were all finished, finishes here. Otherwise the last
  -- canceled member finishes it, possibly after its handler acknowledges the cancellation.
  PERFORM workhorse.finish_task_group_internal_v1(p_group_id);
  RETURN QUERY SELECT * FROM workhorse.get_task_group_v1(p_group_id);
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_task_counts_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET jit = off
AS $$
DECLARE
  v_estimate bigint;
  v_live record;
  v_state text;
  v_plan jsonb;
  v_completed bigint;
  v_discarded bigint;
  v_canceled bigint;
  v_retried_terminal bigint;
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

  -- task_runtime stays small by design (live tasks only), so live states are always counted
  -- exactly; task and task_outcome grow without bound and switch to planner estimates.
  SELECT count(*) FILTER (WHERE state = 'blocked')::integer AS blocked,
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

  FOREACH v_state IN ARRAY ARRAY['succeeded', 'failed', 'canceled'] LOOP
    EXECUTE 'EXPLAIN (FORMAT JSON) SELECT 1 '
            'FROM workhorse.dashboard_task_outcome_v1 WHERE state=$1'
      INTO v_plan USING v_state;
    CASE v_state
      WHEN 'succeeded' THEN
        v_completed := GREATEST(0, round((v_plan->0->'Plan'->>'Plan Rows')::numeric));
      WHEN 'failed' THEN
        v_discarded := GREATEST(0, round((v_plan->0->'Plan'->>'Plan Rows')::numeric));
      WHEN 'canceled' THEN
        v_canceled := GREATEST(0, round((v_plan->0->'Plan'->>'Plan Rows')::numeric));
    END CASE;
  END LOOP;
  EXECUTE 'EXPLAIN (FORMAT JSON) SELECT 1 '
          'FROM workhorse.dashboard_task_outcome_v1 WHERE current_attempt>1'
    INTO v_plan;
  v_retried_terminal := GREATEST(0, round((v_plan->0->'Plan'->>'Plan Rows')::numeric));

  RETURN jsonb_build_object(
    'all', v_estimate, 'blocked', v_live.blocked, 'waiting', v_live.waiting,
    'scheduled', v_live.scheduled, 'retried', v_live.retried + v_retried_terminal,
    'queued', v_live.queued, 'running', v_live.running, 'completed', v_completed,
    'discarded', v_discarded, 'canceled', v_canceled);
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
BEGIN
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

CREATE OR REPLACE FUNCTION workhorse.dashboard_queues_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SET jit = off
AS $$
DECLARE
  v_approximate boolean;
  v_health jsonb;
  v_queues jsonb := '[]'::jsonb;
  v_row record;
  v_plan jsonb;
  v_state text;
  v_estimate bigint;
  v_succeeded bigint;
  v_failed bigint;
  v_canceled bigint;
  v_concurrency jsonb;
  v_rate_limit jsonb;
BEGIN
  SELECT estimate >= 50000 INTO v_approximate
    FROM workhorse.dashboard_task_estimate_v1();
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
       WHERE NOT v_approximate GROUP BY task.queue_name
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
    v_succeeded := v_row.succeeded;
    v_failed := v_row.failed;
    v_canceled := v_row.canceled;
    IF v_approximate THEN
      FOREACH v_state IN ARRAY ARRAY['succeeded', 'failed', 'canceled'] LOOP
        EXECUTE 'EXPLAIN (FORMAT JSON) SELECT 1 '
                'FROM workhorse.dashboard_task_outcome_v1 outcome '
                'JOIN workhorse.dashboard_task_v1 task ON task.id=outcome.task_id '
                'WHERE task.queue_name=$1 AND outcome.state=$2'
          INTO v_plan USING v_row.queue, v_state;
        v_estimate := GREATEST(0, round((v_plan->0->'Plan'->>'Plan Rows')::numeric));
        CASE v_state
          WHEN 'succeeded' THEN v_succeeded := v_estimate;
          WHEN 'failed' THEN v_failed := v_estimate;
          WHEN 'canceled' THEN v_canceled := v_estimate;
        END CASE;
      END LOOP;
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

    v_queues := v_queues || jsonb_build_array(jsonb_build_object(
      'queue', v_row.queue, 'paused', v_row.paused, 'scheduled', v_row.scheduled,
      'ready', v_row.ready, 'active', v_row.active, 'succeeded', v_succeeded,
      'failed', v_failed, 'canceled', v_canceled,
      'terminalCountsApproximate', v_approximate,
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

CREATE OR REPLACE FUNCTION workhorse.set_cold_export_policy_v1(
  p_enabled boolean,
  p_from timestamptz DEFAULT NULL
) RETURNS TABLE (
  enabled boolean,
  dataset text,
  exported_through timestamptz,
  exportable_through timestamptz,
  complete_segments bigint,
  exporting_segment_start timestamptz,
  exporting_attempts integer,
  last_error jsonb,
  updated_at timestamptz
)
LANGUAGE plpgsql
AS $$
DECLARE v_policy workhorse.cold_export_policy%ROWTYPE;
DECLARE v_dataset text;
DECLARE v_existing timestamptz;
DECLARE v_oldest timestamptz;
DECLARE v_start timestamptz;
BEGIN
  IF p_enabled IS NULL THEN RAISE EXCEPTION 'cold export enabled flag is required'; END IF;
  IF p_from IS NOT NULL AND NOT isfinite(p_from) THEN
    RAISE EXCEPTION 'cold export start must be a finite timestamp';
  END IF;
  IF p_from IS NOT NULL AND NOT p_enabled THEN
    RAISE EXCEPTION 'cold export start applies only when enabling export';
  END IF;
  INSERT INTO workhorse.cold_export_policy(singleton) VALUES (true)
  ON CONFLICT (singleton) DO NOTHING;
  SELECT * INTO STRICT v_policy FROM workhorse.cold_export_policy WHERE singleton FOR UPDATE;
  IF p_enabled THEN
    FOREACH v_dataset IN ARRAY ARRAY['task_event', 'attempt_history', 'fast_task_outcome'] LOOP
      v_oldest := COALESCE(
        workhorse.cold_export_oldest_history_day_internal_v1(v_dataset),
        date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
      );
      SELECT exported.exported_through INTO v_existing
        FROM workhorse.cold_export_dataset exported
       WHERE exported.dataset = v_dataset
         FOR UPDATE;
      IF FOUND THEN
        IF p_from IS NOT NULL
           AND date_trunc('day', p_from AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' <> v_existing THEN
          RAISE EXCEPTION 'cold export of % already started at %; the start cannot move',
            v_dataset, v_existing;
        END IF;
        UPDATE workhorse.cold_export_dataset exported
           SET exported_through = GREATEST(exported.exported_through, v_oldest),
               updated_at = clock_timestamp()
         WHERE exported.dataset = v_dataset
           AND exported.exported_through < v_oldest;
        DELETE FROM workhorse.cold_export_segment segment
         WHERE segment.dataset = v_dataset
           AND segment.status = 'exporting'
           AND segment.segment_start < GREATEST(v_existing, v_oldest);
      ELSE
        v_start := COALESCE(
          date_trunc('day', p_from AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', v_oldest
        );
        INSERT INTO workhorse.cold_export_dataset(dataset, exported_through)
        VALUES (v_dataset, v_start);
      END IF;
    END LOOP;
  END IF;
  UPDATE workhorse.cold_export_policy policy
     SET enabled = p_enabled,
         updated_at = CASE WHEN policy.enabled = p_enabled THEN policy.updated_at
                           ELSE clock_timestamp() END
   WHERE policy.singleton;
  RETURN QUERY SELECT * FROM workhorse.get_cold_export_status_v1();
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.claim_cold_export_segment_v1(
  p_dataset text,
  p_exporter_id text,
  p_lease_ms integer,
  p_now timestamptz DEFAULT clock_timestamp()
) RETURNS TABLE (
  dataset text,
  segment_start timestamptz,
  segment_end timestamptz,
  attempts integer,
  exportable_through timestamptz
)
LANGUAGE plpgsql
AS $$
DECLARE v_enabled boolean;
DECLARE v_exported_through timestamptz;
DECLARE v_limit timestamptz;
DECLARE v_segment workhorse.cold_export_segment%ROWTYPE;
DECLARE v_fresh boolean;
DECLARE v_clock timestamptz;
DECLARE v_xid xid8;
DECLARE v_day_end timestamptz;
DECLARE v_frontier_day_end timestamptz;
DECLARE v_frontier_xid xid8;
DECLARE v_release boolean;
BEGIN
  IF p_dataset NOT IN ('task_event', 'attempt_history', 'fast_task_outcome') THEN
    RAISE EXCEPTION 'cold export dataset must be task_event, attempt_history or fast_task_outcome';
  END IF;
  IF p_exporter_id IS NULL OR p_exporter_id = '' OR octet_length(p_exporter_id) > 256 THEN
    RAISE EXCEPTION 'cold export exporter id must contain 1 through 256 bytes';
  END IF;
  IF p_lease_ms IS NULL OR p_lease_ms NOT BETWEEN 1000 AND 86400000 THEN
    RAISE EXCEPTION 'cold export lease must be between 1000 and 86400000 milliseconds';
  END IF;
  IF p_now IS NULL OR NOT isfinite(p_now) THEN RAISE EXCEPTION 'claim time is required'; END IF;
  SELECT policy.enabled INTO v_enabled
    FROM workhorse.cold_export_policy policy WHERE policy.singleton;
  IF NOT COALESCE(v_enabled, false) THEN RETURN; END IF;
  -- Read the clock before the transaction gets its ID: the row lock below assigns one anyway, and
  -- an ID assigned after this reading is greater than each ID assigned before it.
  v_fresh := pg_current_xact_id_if_assigned() IS NULL;
  v_clock := clock_timestamp();
  v_xid := pg_current_xact_id();
  SELECT exported.exported_through, exported.frontier_day_end, exported.frontier_xid
    INTO v_exported_through, v_frontier_day_end, v_frontier_xid
    FROM workhorse.cold_export_dataset exported
   WHERE exported.dataset = p_dataset
     FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  v_limit := workhorse.cold_export_exportable_through_internal_v1(p_now);

  SELECT * INTO v_segment
    FROM workhorse.cold_export_segment segment
   WHERE segment.dataset = p_dataset
     AND segment.status = 'exporting'
     AND segment.segment_start >= v_exported_through
   ORDER BY segment.segment_start
   LIMIT 1
     FOR UPDATE;
  v_release := FOUND;
  IF v_release THEN
    IF v_segment.lease_expires_at IS NOT NULL AND v_segment.lease_expires_at > p_now THEN
      RETURN;
    END IF;
    v_day_end := v_segment.segment_end;
  ELSE
    -- A fixed 24 hours, not '1 day': timestamptz plus a day interval steps a calendar day in the
    -- session TimeZone, which is 23 or 25 hours across a daylight-saving transition.
    v_day_end := v_exported_through + interval '24 hours';
    IF v_day_end > v_limit THEN RETURN; END IF;
  END IF;
  -- A re-leased day passes the same frontier as a new day. A day given out after its frontier
  -- passed finds the frontier again, and a segment from before migration 0096 waits for one.
  -- A stored frontier above the new ID of this claim cannot come from this server, for example
  -- after a restore from a dump onto another server, so the claim records a new one.
  IF v_frontier_day_end IS DISTINCT FROM v_day_end OR v_frontier_xid > v_xid THEN
    IF NOT v_fresh OR v_clock < v_day_end + make_interval(
      secs => workhorse.cold_export_frontier_margin_ms_v1() / 1000.0
    ) THEN
      RETURN;
    END IF;
    UPDATE workhorse.cold_export_dataset exported
       SET frontier_day_end = v_day_end, frontier_xid = v_xid
     WHERE exported.dataset = p_dataset;
    v_frontier_xid := v_xid;
  END IF;
  -- The update above commits with this call, so a later claim finds the frontier.
  IF pg_snapshot_xmin(pg_current_snapshot()) < v_frontier_xid THEN RETURN; END IF;
  IF v_release THEN
    UPDATE workhorse.cold_export_segment segment
       SET attempts = segment.attempts + 1,
           exporter_id = p_exporter_id,
           lease_expires_at = p_now + make_interval(secs => p_lease_ms / 1000.0),
           started_at = p_now,
           updated_at = clock_timestamp()
     WHERE segment.dataset = v_segment.dataset
       AND segment.segment_start = v_segment.segment_start
    RETURNING * INTO v_segment;
  ELSE
    INSERT INTO workhorse.cold_export_segment(
      dataset, segment_start, segment_end, status, attempts, exporter_id, lease_expires_at,
      started_at
    ) VALUES (
      p_dataset, v_exported_through, v_day_end, 'exporting', 1,
      p_exporter_id, p_now + make_interval(secs => p_lease_ms / 1000.0), p_now
    )
    RETURNING * INTO v_segment;
  END IF;
  dataset := v_segment.dataset;
  segment_start := v_segment.segment_start;
  segment_end := v_segment.segment_end;
  attempts := v_segment.attempts;
  exportable_through := v_limit;
  RETURN NEXT;
END;
$$;
