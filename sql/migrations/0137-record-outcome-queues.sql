-- workhorse-migration: {"kind":"additive"}

ALTER TABLE workhorse.task_outcome ADD COLUMN IF NOT EXISTS queue_name text;

CREATE OR REPLACE FUNCTION workhorse.fill_outcome_queue_internal_v1()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  SELECT task.queue_name INTO STRICT NEW.queue_name
    FROM workhorse.task task WHERE task.id = NEW.task_id;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER task_outcome_fill_queue
BEFORE INSERT ON workhorse.task_outcome
FOR EACH ROW WHEN (NEW.queue_name IS NULL)
EXECUTE FUNCTION workhorse.fill_outcome_queue_internal_v1();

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
    task_id, queue_name, state, current_attempt, fence_token, run_at, result, finished_at, updated_at,
    history_through_at
  ) VALUES (
    p_task_id, v_runtime.queue_name, 'succeeded', v_runtime.current_attempt, p_fence_token, v_runtime.run_at, p_result,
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
  ELSIF ARRAY(SELECT version FROM workhorse.schema_version) NOT IN (ARRAY[136], ARRAY[137]) THEN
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
