-- workhorse-migration: {"kind":"additive","execution":"nontransactional"}

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM pg_index WHERE indexrelid = to_regclass('workhorse.task_group_callback_retry_idx')
      AND NOT (indisvalid AND indisready)
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'object_not_in_prerequisite_state',
      MESSAGE = 'Invalid callback retry index. Run DROP INDEX CONCURRENTLY IF EXISTS '
        || 'workhorse.task_group_callback_retry_idx, then run the migration again.';
  END IF;
  SET LOCAL lock_timeout = '5s';
  ALTER TABLE workhorse.task_group
    ADD COLUMN IF NOT EXISTS callback_failures smallint,
    ADD COLUMN IF NOT EXISTS callback_retry_at timestamptz;
END;
$$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS task_group_callback_retry_idx
  ON workhorse.task_group (callback_retry_at, id) WHERE callback_retry_at IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_index WHERE indexrelid = to_regclass('workhorse.task_group_callback_retry_idx')
      AND indisvalid AND indisready
  ) THEN
    RAISE EXCEPTION USING ERRCODE = 'object_not_in_prerequisite_state',
      MESSAGE = 'Missing or invalid callback retry index. Run DROP INDEX CONCURRENTLY IF EXISTS '
        || 'workhorse.task_group_callback_retry_idx, then run the migration again.';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.maintain_task_groups_v1(
  p_outcome_before timestamptz, p_limit integer
) RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  v_group_id uuid;
  v_shard_count integer;
  v_finished_at timestamptz;
  v_members uuid[];
  v_locked integer;
  v_repaired integer := 0;
  v_deleted integer := 0;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100000 THEN
    RAISE EXCEPTION 'task group maintenance limit must be between 1 and 100000';
  END IF;
  -- The phase selects the oldest sealed groups, and repairs them in identity order: the order of
  -- repair_task_group_drift_v1 and of the apply step. A repair keeps the locks of each group until
  -- the transaction ends, so another order could deadlock with an operator repair.
  FOR v_group_id IN
    SELECT oldest.id
      FROM (
        SELECT task_group.id
          FROM workhorse.task_group task_group
         WHERE task_group.state = 'sealed'
           AND NOT EXISTS (
                 SELECT 1
                   FROM workhorse.task_group_member member
                   JOIN workhorse.task_runtime runtime ON runtime.task_id = member.task_id
                  WHERE member.group_id = task_group.id AND member.outcome IS NULL
               )
         ORDER BY task_group.sealed_at, task_group.id
         LIMIT p_limit
      ) oldest
     ORDER BY oldest.id
  LOOP
    v_repaired := v_repaired + (
      SELECT count(*)::integer FROM workhorse.repair_task_group_internal_v1(
        v_group_id, jsonb_build_object('requested_by', 'maintenance')
      )
    );
  END LOOP;

  IF p_outcome_before IS NOT NULL THEN
    FOR v_group_id, v_shard_count, v_finished_at IN
      SELECT task_group.id, task_group.shard_count, task_group.finished_at
        FROM workhorse.task_group task_group
       WHERE task_group.state = 'finished'
         AND task_group.callback_retry_at IS NULL
         AND task_group.finished_at < p_outcome_before
         AND NOT EXISTS (
               SELECT 1
                 FROM workhorse.task_group_callback callback
                WHERE callback.group_id = task_group.id
                  AND (
                    EXISTS (SELECT 1 FROM workhorse.task_runtime runtime
                             WHERE runtime.task_id = callback.task_id)
                    OR EXISTS (SELECT 1 FROM workhorse.fast_task_runtime runtime
                                WHERE runtime.task_id = callback.task_id)
                  )
             )
       ORDER BY task_group.finished_at, task_group.id
       LIMIT p_limit
    LOOP
      PERFORM 1 FROM workhorse.task_group_shard shard
       WHERE shard.group_id = v_group_id
       ORDER BY shard.shard FOR UPDATE SKIP LOCKED;
      GET DIAGNOSTICS v_locked = ROW_COUNT;
      CONTINUE WHEN v_locked < v_shard_count;
      PERFORM 1 FROM workhorse.task_group task_group
       WHERE task_group.id = v_group_id
         AND task_group.callback_retry_at IS NULL
       FOR UPDATE SKIP LOCKED;
      CONTINUE WHEN NOT FOUND;
      CONTINUE WHEN EXISTS (
        SELECT FROM workhorse.task_group_callback callback
         WHERE callback.group_id = v_group_id
           AND (EXISTS (SELECT FROM workhorse.task_runtime WHERE task_id = callback.task_id)
             OR EXISTS (SELECT FROM workhorse.fast_task_runtime WHERE task_id = callback.task_id))
      );
      -- The membership rows go with the group, and they hold each member that stays until the
      -- group finished. The delete saves that finish on those members first (ADR 0122). The write
      -- never waits. If another transaction holds the outcome of a member, the group stays for a
      -- later pass, and health counts the member from the finish of the group.
      v_members := ARRAY(
        SELECT member.task_id FROM workhorse.task_group_member member
         WHERE member.group_id = v_group_id
      );
      CONTINUE WHEN cardinality(workhorse.record_terminal_hold_ends_internal_v1(
        v_members, array_fill(v_finished_at, ARRAY[cardinality(v_members)]), false
      )) > 0;
      DELETE FROM workhorse.task_group task_group WHERE task_group.id = v_group_id;
      v_deleted := v_deleted + 1;
    END LOOP;
  END IF;
  RETURN v_repaired + v_deleted;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.retry_due_task_group_callbacks_internal_v1(p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
SET lock_timeout = '50ms'
AS $$
DECLARE
  v_group_id uuid;
  v_now timestamptz := clock_timestamp();
  v_error jsonb;
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RETURN NULL;
  END IF;
  FOR v_group_id IN
    SELECT id FROM workhorse.task_group
     WHERE callback_retry_at <= v_now
     ORDER BY callback_retry_at, id
     LIMIT LEAST(8, GREATEST(1, p_limit)) FOR UPDATE SKIP LOCKED
  LOOP
    BEGIN
      PERFORM workhorse.finish_task_group_internal_v1(v_group_id);
    EXCEPTION WHEN OTHERS THEN
      v_error := COALESCE(v_error, jsonb_build_object('code', SQLSTATE, 'message', SQLERRM));
      UPDATE workhorse.task_group SET callback_retry_at = clock_timestamp() + interval '5 seconds'
       WHERE id = v_group_id;
    END;
  END LOOP;
  RETURN v_error;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.tick_v1(
  p_promote_limit integer DEFAULT 1000, p_recover_limit integer DEFAULT 1000
) RETURNS TABLE (
  phase text, rows_affected integer, duration_ms integer, skipped_lock boolean, error jsonb,
  expired_leases integer, retried integer, retry_dimensions jsonb
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_started_at timestamptz;
  v_tick_started_at timestamptz;
  v_tick_completed_at timestamptz;
  v_had_error boolean := false;
  v_rows_affected integer := 0;
  v_phases jsonb := '[]'::jsonb;
  v_gate_ms integer;
  v_lease_recovery_started_at timestamptz;
  v_scan_leases boolean;
  v_delivery_error jsonb;
  v_callback_error jsonb;
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtextextended('workhorse:tick', 0)) THEN
    RETURN QUERY VALUES
      ('promote'::text, 0, 0, true, NULL::jsonb, 0, 0, '[]'::jsonb),
      ('recover'::text, 0, 0, true, NULL::jsonb, 0, 0, '[]'::jsonb);
    RETURN;
  END IF;

  v_tick_started_at := clock_timestamp();
  -- Every worker ticks once per interval, and the lock stops only overlapping ticks. Promotion and
  -- the deadline and timeout scans seek indexes, so a tick that finds nothing due costs little. The
  -- expired-lease scan reads every active lease, because an index on expires_at would cost every
  -- heartbeat its HOT update. That scan therefore runs only when no tick ran it within half the
  -- gate interval. The gate interval is the shortest maintenance interval of the live registered
  -- workers, but never less than 1,000 ms, the default maintenance interval of each SDK (SM-1960).
  -- Thus one worker with a short interval cannot make the scan run more often than once in 500 ms,
  -- and a fleet whose shortest interval is longer scans as before. A tick of any caller records
  -- its scan, also a tick of an unregistered worker, so it can reset the spacing. Thus a lease
  -- waits at most half the gate interval plus one interval of the fastest registered worker,
  -- not one gate interval. A worker is live while its last heartbeat is within its own lease, as
  -- in worker_client_protocols_v1. With no live registration, as for a direct caller, every tick
  -- runs the scan.
  SELECT min(registry.maintenance_interval_ms) INTO v_gate_ms
    FROM workhorse.worker_registry registry
   WHERE registry.last_heartbeat_at
         >= clock_timestamp() - make_interval(secs => registry.lease_ms / 1000.0);
  -- GREATEST ignores a null, so the floor applies only when a live worker sets a gate.
  IF v_gate_ms IS NOT NULL THEN
    v_gate_ms := GREATEST(v_gate_ms, 1000);
  END IF;
  SELECT state.lease_recovery_started_at INTO v_lease_recovery_started_at
    FROM workhorse.maintenance_state state
   WHERE state.routine_name = 'tick';
  v_scan_leases := NOT COALESCE(
    v_lease_recovery_started_at <= v_tick_started_at
      AND v_lease_recovery_started_at
        > v_tick_started_at - make_interval(secs => v_gate_ms / 2000.0),
    false
  );
  UPDATE workhorse.maintenance_state
     SET last_started_at = v_tick_started_at, updated_at = v_tick_started_at
   WHERE routine_name = 'tick';

  phase := 'promote';
  rows_affected := 0;
  skipped_lock := false;
  error := NULL;
  expired_leases := 0;
  retried := 0;
  retry_dimensions := '[]'::jsonb;
  v_started_at := clock_timestamp();
  BEGIN
    rows_affected := workhorse.promote_v1(p_promote_limit);
  EXCEPTION WHEN OTHERS THEN
    error := jsonb_build_object('code', SQLSTATE, 'message', SQLERRM);
    v_had_error := true;
  END;
  duration_ms := GREATEST(
    0, round(extract(epoch FROM clock_timestamp() - v_started_at) * 1000)::integer
  );
  v_rows_affected := v_rows_affected + rows_affected;
  v_phases := v_phases || jsonb_build_array(jsonb_build_object(
    'phase', phase, 'rowsAffected', rows_affected, 'durationMs', duration_ms,
    'error', error
  ));
  RETURN NEXT;

  phase := 'recover';
  rows_affected := 0;
  error := NULL;
  v_started_at := clock_timestamp();
  PERFORM set_config('workhorse.recovery_skip_expired_leases', (NOT v_scan_leases)::text, true);
  BEGIN
    SELECT recovery.rows_affected, recovery.expired_leases, recovery.retried,
           recovery.retry_dimensions
      INTO rows_affected, expired_leases, retried, retry_dimensions
      FROM workhorse.recover_expired_telemetry_v1(p_recover_limit) recovery;
  EXCEPTION WHEN OTHERS THEN
    error := jsonb_build_object('code', SQLSTATE, 'message', SQLERRM);
    v_had_error := true;
  END;
  PERFORM set_config('workhorse.recovery_skip_expired_leases', 'false', true);
  -- Only a completed scan spaces the next one. Recovery skips the scan when deadline, timeout, or
  -- fast-tier work fills its limit. A scan that fills the rest of the limit leaves a backlog, so
  -- the next tick scans again. A failed phase rolls the scan back with this setting.
  IF error IS NULL
     AND current_setting('workhorse.recovery_scanned_expired_leases', true) = 'true' THEN
    UPDATE workhorse.maintenance_state
       SET lease_recovery_started_at = v_tick_started_at
     WHERE routine_name = 'tick';
  END IF;
  BEGIN
    v_delivery_error := workhorse.deliver_child_cancellations_internal_v1(p_recover_limit);
  EXCEPTION WHEN OTHERS THEN
    v_delivery_error := jsonb_build_object('code', SQLSTATE, 'message', SQLERRM);
  END;
  BEGIN
    v_callback_error := workhorse.retry_due_task_group_callbacks_internal_v1(p_recover_limit);
  EXCEPTION WHEN OTHERS THEN
    v_callback_error := jsonb_build_object('code', SQLSTATE, 'message', SQLERRM);
  END;
  duration_ms := GREATEST(
    0, round(extract(epoch FROM clock_timestamp() - v_started_at) * 1000)::integer
  );
  v_rows_affected := v_rows_affected + rows_affected;
  v_phases := v_phases || jsonb_build_array(jsonb_build_object(
    'phase', phase, 'rowsAffected', rows_affected, 'durationMs', duration_ms,
    'error', error, 'expiredLeases', expired_leases, 'retried', retried
  ));
  IF v_delivery_error IS NOT NULL THEN
    v_had_error := true;
    v_phases := jsonb_set(v_phases, '{-1,deliveryError}', v_delivery_error);
  END IF;
  IF v_callback_error IS NOT NULL THEN
    v_had_error := true;
    v_phases := jsonb_set(v_phases, '{-1,callbackError}', v_callback_error);
  END IF;
  RETURN NEXT;

  v_tick_completed_at := clock_timestamp();
  IF NOT v_had_error THEN
    UPDATE workhorse.maintenance_state
       SET last_completed_at = v_tick_completed_at, updated_at = v_tick_completed_at
     WHERE routine_name = 'tick';
  END IF;
  IF v_had_error OR (
    v_rows_affected > 0
    AND NOT EXISTS (
      SELECT 1
        FROM workhorse.maintenance_run recent
       WHERE recent.routine_name = 'tick'
         AND recent.outcome = 'succeeded'
         AND recent.started_at > v_tick_started_at - interval '1 minute'
    )
  ) THEN
    PERFORM workhorse.record_maintenance_run_internal_v1(
      'tick', v_tick_started_at, v_tick_completed_at,
      CASE WHEN v_had_error THEN 'failed' ELSE 'succeeded' END,
      v_rows_affected, v_phases
    );
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.finish_task_group_internal_v1(p_group_id uuid)
RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
  v_group workhorse.task_group%ROWTYPE;
  v_now timestamptz := clock_timestamp();
  v_kinds text[];
  v_requests jsonb[];
  v_index integer;
  v_task_id uuid;
  v_failed boolean := false;
  v_busy boolean := false;
BEGIN
  UPDATE workhorse.task_group task_group
     SET state = 'finished',
         result = CASE WHEN sums.succeeded = sums.total THEN 'succeeded' ELSE 'failed' END,
         total_count = sums.total,
         succeeded_count = sums.succeeded,
         failed_count = sums.failed,
         canceled_count = sums.canceled,
         finished_at = v_now,
         updated_at = v_now
    FROM (
      SELECT COALESCE(sum(shard.total_count), 0)::integer AS total,
             COALESCE(sum(shard.succeeded_count), 0)::integer AS succeeded,
             COALESCE(sum(shard.failed_count), 0)::integer AS failed,
             COALESCE(sum(shard.canceled_count), 0)::integer AS canceled
        FROM workhorse.task_group_shard shard
       WHERE shard.group_id = p_group_id
    ) sums
   WHERE task_group.id = p_group_id
     AND task_group.state = 'sealed'
     AND task_group.pending_shard_count = 0
     AND sums.succeeded + sums.failed + sums.canceled = sums.total
  RETURNING task_group.* INTO v_group;
  IF FOUND THEN
    INSERT INTO workhorse.task_group_event(group_id, event_type, details, occurred_at)
    VALUES (p_group_id, 'finished', jsonb_build_object(
      'result', v_group.result, 'total', v_group.total_count,
      'succeeded', v_group.succeeded_count, 'failed', v_group.failed_count,
      'canceled', v_group.canceled_count
    ), v_now);
  ELSE
    IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
      RETURN;
    END IF;
    SELECT * INTO v_group FROM workhorse.task_group
     WHERE id = p_group_id AND state = 'finished' AND callback_retry_at <= v_now
     FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN RETURN; END IF;
  END IF;

  v_kinds := ARRAY['on_finish', CASE WHEN v_group.result = 'succeeded'
    THEN 'on_success' ELSE 'on_failure' END];
  v_requests := ARRAY[v_group.on_finish, CASE WHEN v_group.result = 'succeeded'
    THEN v_group.on_success ELSE v_group.on_failure END];
  FOR v_index IN 1..2 LOOP
    CONTINUE WHEN v_requests[v_index] IS NULL;
    CONTINUE WHEN v_group.callback_retry_at IS NOT NULL AND EXISTS (
      SELECT FROM workhorse.task_group_callback
       WHERE group_id = p_group_id AND kind = v_kinds[v_index]
    );
    BEGIN
      SELECT enqueued.task_id INTO STRICT v_task_id
        FROM workhorse.enqueue_batch_v1(jsonb_build_array(v_requests[v_index])) enqueued;
      INSERT INTO workhorse.task_group_callback(task_id, group_id, kind, enqueued_at)
      VALUES (v_task_id, p_group_id, v_kinds[v_index], v_now);
      INSERT INTO workhorse.task_group_event(group_id, event_type, details)
      VALUES (p_group_id, 'callback_enqueued', jsonb_build_object(
        'kind', v_kinds[v_index], 'taskId', v_task_id
      ));
    EXCEPTION WHEN OTHERS THEN
      -- A lost race or a canceled statement belongs to the whole transaction.
      IF SQLSTATE LIKE '40%' OR SQLSTATE LIKE '57%' THEN RAISE; END IF;
      IF SQLSTATE = '55P03' AND v_group.callback_retry_at IS NOT NULL THEN
        v_busy := true;
        CONTINUE;
      END IF;
      v_failed := true;
      INSERT INTO workhorse.task_group_event(group_id, event_type, details)
      VALUES (p_group_id, 'callback_failed', jsonb_build_object(
        'kind', v_kinds[v_index], 'code', SQLSTATE, 'message', SQLERRM
      ));
    END;
  END LOOP;
  IF v_failed THEN
    UPDATE workhorse.task_group
       SET callback_failures = COALESCE(callback_failures, 0) + 1,
           callback_retry_at = CASE WHEN COALESCE(callback_failures, 0) < 10 THEN
             clock_timestamp() + make_interval(secs => LEAST(3600, 5 * 4 ^ COALESCE(callback_failures, 0)))
           END
     WHERE id = p_group_id;
  ELSIF v_busy THEN
    UPDATE workhorse.task_group SET callback_retry_at = clock_timestamp() + interval '5 seconds'
     WHERE id = p_group_id;
  ELSIF v_group.callback_retry_at IS NOT NULL THEN
    UPDATE workhorse.task_group SET callback_failures = NULL, callback_retry_at = NULL
     WHERE id = p_group_id;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.retry_task_group_callbacks_v1(p_group_id uuid)
RETURNS boolean
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM 1 FROM workhorse.task_group
   WHERE id = p_group_id AND state = 'finished' AND callback_retry_at IS NULL
   FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE workhorse.task_group
     SET callback_failures = 1, callback_retry_at = clock_timestamp()
   WHERE id = p_group_id AND EXISTS (
     SELECT FROM workhorse.task_group_event event
      WHERE event.group_id = p_group_id AND event.event_type = 'callback_failed'
        AND NOT EXISTS (
          SELECT FROM workhorse.task_group_callback callback
           WHERE callback.group_id = p_group_id AND callback.kind = event.details->>'kind'
        )
   );
  RETURN FOUND;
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
  ELSIF ARRAY(SELECT version FROM workhorse.schema_version) <> ARRAY[139] THEN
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
