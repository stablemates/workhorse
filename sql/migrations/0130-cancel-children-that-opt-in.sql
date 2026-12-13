-- workhorse-migration: {"kind":"additive"}

ALTER TABLE workhorse.task_child ADD COLUMN IF NOT EXISTS cancel_with_parent boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS workhorse.pending_child_cancellation (
  child_task_id uuid PRIMARY KEY,
  requested_by text,
  reason text,
  queued_at timestamptz NOT NULL DEFAULT statement_timestamp()
);
CREATE INDEX IF NOT EXISTS pending_child_cancellation_order_idx
  ON workhorse.pending_child_cancellation (queued_at, child_task_id);

CREATE OR REPLACE FUNCTION workhorse.store_child_cancellation_policy_v1()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.request_fingerprint ? 'cancelWithParent'
     AND jsonb_typeof(NEW.request_fingerprint->'cancelWithParent') <> 'boolean' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'cancelWithParent must be a boolean';
  END IF;
  NEW.cancel_with_parent := COALESCE((NEW.request_fingerprint->>'cancelWithParent')::boolean, false);
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER task_child_store_cancellation_policy
  BEFORE INSERT ON workhorse.task_child
  FOR EACH ROW EXECUTE FUNCTION workhorse.store_child_cancellation_policy_v1();

CREATE OR REPLACE FUNCTION workhorse.queue_child_cancellations_v1()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM workhorse.task_child
     WHERE parent_task_id = NEW.task_id AND joined_at IS NULL AND cancel_with_parent
  ) THEN
    RETURN NULL;
  END IF;
  INSERT INTO workhorse.pending_child_cancellation(child_task_id, requested_by, reason)
    SELECT edge.child_task_id, NEW.error->>'requested_by', NEW.error->>'reason'
      FROM workhorse.task_child edge
      JOIN workhorse.task_runtime child ON child.task_id = edge.child_task_id
     WHERE edge.parent_task_id = NEW.task_id AND edge.joined_at IS NULL AND edge.cancel_with_parent
     ORDER BY edge.child_task_id
    ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER task_outcome_queue_child_cancellations
  AFTER INSERT ON workhorse.task_outcome
  FOR EACH ROW WHEN (NEW.state = 'canceled' AND NEW.error->>'name' = 'CancellationRequested')
  EXECUTE FUNCTION workhorse.queue_child_cancellations_v1();

CREATE OR REPLACE FUNCTION workhorse.queue_purged_parent_cancellation_v1()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM workhorse.task WHERE id = OLD.parent_task_id)
     AND EXISTS (SELECT 1 FROM workhorse.task_runtime WHERE task_id = OLD.child_task_id) THEN
    INSERT INTO workhorse.pending_child_cancellation(child_task_id, reason)
      VALUES (OLD.child_task_id, 'queue purge') ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER task_child_queue_purged_parent_cancellation
  AFTER DELETE ON workhorse.task_child
  FOR EACH ROW WHEN (OLD.cancel_with_parent AND OLD.joined_at IS NULL)
  EXECUTE FUNCTION workhorse.queue_purged_parent_cancellation_v1();

CREATE OR REPLACE FUNCTION workhorse.deliver_child_cancellations_internal_v1(p_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
SET lock_timeout = '50ms'
AS $$
DECLARE
  v_request workhorse.pending_child_cancellation%ROWTYPE;
  v_deadline timestamptz;
  v_error jsonb;
BEGIN
  FOR v_request IN
    SELECT * FROM workhorse.pending_child_cancellation
     ORDER BY queued_at, child_task_id LIMIT LEAST(32, GREATEST(1, p_limit))
     FOR UPDATE SKIP LOCKED
  LOOP
    SELECT deadline_at INTO v_deadline FROM workhorse.task_runtime
     WHERE task_id = v_request.child_task_id FOR UPDATE SKIP LOCKED;
    IF FOUND AND (v_deadline IS NULL OR v_deadline > clock_timestamp()) THEN
      BEGIN
        PERFORM workhorse.cancel_v1(v_request.child_task_id, v_request.requested_by, v_request.reason);
        DELETE FROM workhorse.pending_child_cancellation WHERE child_task_id = v_request.child_task_id;
        CONTINUE;
      EXCEPTION
        WHEN lock_not_available THEN NULL;
        WHEN OTHERS THEN
          v_error := COALESCE(v_error, jsonb_build_object('code', SQLSTATE, 'message', SQLERRM));
      END;
    ELSIF NOT EXISTS (SELECT 1 FROM workhorse.task_runtime WHERE task_id = v_request.child_task_id) THEN
      DELETE FROM workhorse.pending_child_cancellation WHERE child_task_id = v_request.child_task_id;
      CONTINUE;
    END IF;
    UPDATE workhorse.pending_child_cancellation SET queued_at = clock_timestamp()
     WHERE child_task_id = v_request.child_task_id;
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
