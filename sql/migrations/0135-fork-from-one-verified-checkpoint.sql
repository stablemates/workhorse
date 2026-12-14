-- workhorse-migration: {"kind":"additive"}

ALTER TABLE workhorse.task ADD COLUMN fork_history_tracked boolean;
ALTER TABLE workhorse.task ALTER COLUMN fork_history_tracked SET DEFAULT true;

CREATE TABLE IF NOT EXISTS workhorse.task_fork_barrier (
  task_id uuid PRIMARY KEY REFERENCES workhorse.task(id) ON DELETE CASCADE
);

CREATE OR REPLACE FUNCTION workhorse.exclude_checkpoint_fork_internal_v1()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_TABLE_NAME = 'task_runtime' THEN
    INSERT INTO workhorse.task_fork_barrier VALUES (OLD.task_id) ON CONFLICT DO NOTHING;
  ELSIF TG_TABLE_NAME = 'task_child' THEN
    INSERT INTO workhorse.task_fork_barrier
      SELECT parent_task_id FROM added UNION SELECT child_task_id FROM added
      ON CONFLICT DO NOTHING;
  ELSIF TG_TABLE_NAME = 'task_dependency' THEN
    INSERT INTO workhorse.task_fork_barrier SELECT DISTINCT dependent_task_id FROM added
      ON CONFLICT DO NOTHING;
  ELSE
    INSERT INTO workhorse.task_fork_barrier
      SELECT added.task_id FROM added JOIN workhorse.task task ON task.id = added.task_id
      ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER task_runtime_exclude_checkpoint_fork
  AFTER UPDATE OF fence_token ON workhorse.task_runtime
  FOR EACH ROW WHEN (OLD.fence_token > 0 AND OLD.fence_token <> NEW.fence_token AND NEW.current_attempt = 1)
  EXECUTE FUNCTION workhorse.exclude_checkpoint_fork_internal_v1();
CREATE OR REPLACE TRIGGER task_child_exclude_checkpoint_fork
  AFTER INSERT ON workhorse.task_child REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION workhorse.exclude_checkpoint_fork_internal_v1();
CREATE OR REPLACE TRIGGER task_dependency_exclude_checkpoint_fork
  AFTER INSERT ON workhorse.task_dependency REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION workhorse.exclude_checkpoint_fork_internal_v1();
CREATE OR REPLACE TRIGGER task_group_member_exclude_checkpoint_fork
  AFTER INSERT ON workhorse.task_group_member REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION workhorse.exclude_checkpoint_fork_internal_v1();
CREATE OR REPLACE TRIGGER task_group_callback_exclude_checkpoint_fork
  AFTER INSERT ON workhorse.task_group_callback REFERENCING NEW TABLE AS added
  FOR EACH STATEMENT EXECUTE FUNCTION workhorse.exclude_checkpoint_fork_internal_v1();

CREATE TABLE IF NOT EXISTS workhorse.task_checkpoint_fork (
  owner_task_id uuid PRIMARY KEY REFERENCES workhorse.task(id) ON DELETE CASCADE,
  source_task_id uuid NOT NULL,
  target_task_id uuid NOT NULL,
  checkpoint_name text NOT NULL,
  input_fingerprint text NOT NULL,
  source_fence_token bigint NOT NULL,
  source_worker_id text NOT NULL,
  confirmation text NOT NULL,
  request_id_hash bytea NOT NULL,
  requested_by text NOT NULL,
  reason text NOT NULL,
  requested_at timestamptz NOT NULL,
  CHECK (source_task_id <> target_task_id AND owner_task_id IN (source_task_id, target_task_id))
);

CREATE OR REPLACE FUNCTION workhorse.checkpoint_permit_v1(
  p_task_id uuid, p_worker_id text, p_fence_token bigint,
  p_checkpoint_name text, p_input_fingerprint text, p_budget_name text, p_cost integer,
  p_suspend boolean
) RETURNS TABLE (
  status text, checkpoint_value jsonb, attempt integer, fence_token bigint,
  worker_id text, created_at timestamptz, input_fingerprint text
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_budget workhorse.budget%ROWTYPE;
  v_bucket workhorse.budget_bucket%ROWTYPE;
  v_previous workhorse.task_permit_suspension%ROWTYPE;
  v_checkpoint workhorse.task_checkpoint%ROWTYPE;
  v_now timestamptz;
  v_base timestamptz;
  v_balance numeric;
  v_count integer := 1;
  v_marker text;
  v_deficit_ms numeric;
  v_unit_ms numeric;
  v_window_ms numeric;
  v_jitter_ms integer;
  v_wake_at timestamptz;
BEGIN
  IF p_checkpoint_name IS NULL OR char_length(p_checkpoint_name) NOT BETWEEN 1 AND 200
     OR p_budget_name IS NULL OR octet_length(p_budget_name) NOT BETWEEN 1 AND 256
     OR p_cost IS NULL OR p_cost NOT BETWEEN 1 AND 1000000 OR p_suspend IS NULL
     OR p_input_fingerprint !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid checkpoint permit request';
  END IF;
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'Checkpoint permits require read committed isolation';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('workhorse:budget:' || p_budget_name, 0));
  SELECT runtime.* INTO v_runtime FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  SELECT budget.* INTO v_budget FROM workhorse.budget budget
   WHERE budget.budget_name = p_budget_name FOR KEY SHARE;
  SELECT bucket.* INTO v_bucket FROM workhorse.budget_bucket bucket
   WHERE bucket.budget_name = p_budget_name FOR UPDATE;
  IF v_runtime.task_id IS NULL THEN status := 'stale'; RETURN NEXT; RETURN; END IF;
  IF p_suspend THEN
    SELECT prior.* INTO v_previous FROM workhorse.task_permit_suspension prior
     WHERE prior.task_id = p_task_id FOR UPDATE;
  END IF;
  SELECT stored.* INTO v_checkpoint FROM workhorse.task_checkpoint stored
   WHERE stored.task_id = p_task_id AND stored.checkpoint_name = p_checkpoint_name;
  v_now := clock_timestamp();
  IF v_runtime.expires_at <= v_now
     OR v_runtime.deadline_at <= v_now OR v_runtime.attempt_timeout_at <= v_now
     OR v_runtime.cancel_requested_at IS NOT NULL THEN
    status := 'stale'; RETURN NEXT; RETURN;
  END IF;

  IF v_checkpoint.task_id IS NOT NULL THEN
    checkpoint_value := v_checkpoint.checkpoint_value;
    attempt := v_checkpoint.attempt;
    fence_token := v_checkpoint.fence_token;
    worker_id := v_checkpoint.worker_id;
    created_at := v_checkpoint.created_at;
    input_fingerprint := v_checkpoint.input_fingerprint;
    status := CASE WHEN input_fingerprint <> p_input_fingerprint THEN 'input_conflict'
                   ELSE 'existing' END;
  ELSIF v_runtime.budget_name = p_budget_name THEN status := 'own_budget';
  ELSIF v_budget.budget_name IS NULL THEN status := 'missing_budget';
  ELSIF v_budget.rate_limit IS NULL THEN status := 'no_rate';
  ELSIF p_cost > v_budget.rate_burst THEN status := 'over_burst';
  END IF;
  IF status IS NOT NULL THEN RETURN NEXT; RETURN; END IF;

  v_base := GREATEST(v_now, v_bucket.refilled_at);
  v_balance := LEAST(v_budget.rate_burst, COALESCE(v_bucket.tokens, v_budget.rate_burst)
    + GREATEST(0, extract(epoch FROM v_now - v_bucket.refilled_at) * 1000)
      * v_budget.rate_limit / v_budget.rate_interval_ms);
  IF v_balance >= p_cost THEN
    INSERT INTO workhorse.budget_bucket(budget_name, tokens, refilled_at)
      SELECT p_budget_name, v_balance - p_cost, v_base
       WHERE v_runtime.expires_at > clock_timestamp()
         AND (v_runtime.deadline_at IS NULL OR v_runtime.deadline_at > clock_timestamp())
         AND (v_runtime.attempt_timeout_at IS NULL OR v_runtime.attempt_timeout_at > clock_timestamp())
    ON CONFLICT (budget_name) DO UPDATE
       SET tokens = EXCLUDED.tokens, refilled_at = EXCLUDED.refilled_at;
    status := CASE WHEN FOUND THEN 'granted' ELSE 'stale' END;
    IF status = 'granted' THEN
      INSERT INTO workhorse.task_fork_barrier VALUES (p_task_id) ON CONFLICT DO NOTHING;
    END IF;
    RETURN NEXT; RETURN;
  END IF;
  IF NOT p_suspend THEN status := 'denied'; RETURN NEXT; RETURN; END IF;

  IF v_previous.attempt = v_runtime.current_attempt AND v_previous.checkpoint_name = p_checkpoint_name
     AND v_previous.budget_name = p_budget_name AND v_previous.cost = p_cost THEN
    v_count := LEAST(2147483647, v_previous.denial_count::bigint + 1);
  END IF;
  v_marker := 'permit:' || p_fence_token::text;
  FOR probe IN 1..2 LOOP
    EXIT WHEN NOT EXISTS (
      SELECT 1 FROM workhorse.task_wait timer
       WHERE timer.task_id = p_task_id AND timer.wait_name = v_marker
      UNION ALL
      SELECT 1 FROM workhorse.task_signal_wait signal
       WHERE signal.task_id = p_task_id AND signal.signal_name = v_marker
      UNION ALL
      SELECT 1 FROM workhorse.task_human_wait human_wait
       WHERE human_wait.task_id = p_task_id AND human_wait.token_name = v_marker
    );
    IF probe = 2 THEN RAISE EXCEPTION 'Checkpoint permit marker conflict'; END IF;
    v_marker := v_marker || ':' || gen_random_uuid()::text;
  END LOOP;

  v_wake_at := v_now + interval '1 hour';
  IF v_base < v_wake_at THEN
    v_deficit_ms := ceil((p_cost - v_balance) * v_budget.rate_interval_ms / v_budget.rate_limit);
    v_unit_ms := LEAST(30000, GREATEST(50,
      ceil(p_cost::numeric * v_budget.rate_interval_ms / v_budget.rate_limit)));
    v_window_ms := LEAST(30000, v_unit_ms * power(2::numeric, LEAST(v_count - 1, 10)));
    v_jitter_ms := floor(random() * (v_window_ms + 1));
    v_wake_at := LEAST(v_wake_at,
      v_base + LEAST(3600000, v_deficit_ms + v_jitter_ms) * interval '1 millisecond');
  END IF;

  UPDATE workhorse.task_runtime runtime
     SET state = 'scheduled', run_at = v_wake_at, fence_token = 0,
         ready_at = NULL, sequence = NULL, worker_id = NULL, acquired_at = NULL,
         heartbeat_at = NULL, expires_at = NULL, wait_name = v_marker,
         permit_wait_fence = p_fence_token, attempt_timeout_at = NULL,
         execution_used_ms = LEAST(31536000000, runtime.execution_used_ms + GREATEST(
           0, floor(extract(epoch FROM v_now - runtime.acquired_at) * 1000)::bigint)),
         error = NULL, updated_at = v_now
   WHERE runtime.task_id = p_task_id AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id AND runtime.fence_token = p_fence_token
     AND runtime.cancel_requested_at IS NULL AND runtime.expires_at > clock_timestamp()
     AND (runtime.deadline_at IS NULL OR runtime.deadline_at > clock_timestamp())
     AND (runtime.attempt_timeout_at IS NULL OR runtime.attempt_timeout_at > clock_timestamp());
  IF NOT FOUND THEN status := 'stale'; RETURN NEXT; RETURN; END IF;

  INSERT INTO workhorse.task_permit_suspension(
    task_id, checkpoint_name, budget_name, cost, denial_count, wait_name, wake_at,
    attempt, fence_token, worker_id, claimed_at, created_at
  ) VALUES (
    p_task_id, p_checkpoint_name, p_budget_name, p_cost, v_count, v_marker, v_wake_at,
    v_runtime.current_attempt, p_fence_token, p_worker_id, v_runtime.acquired_at, v_now
  ) ON CONFLICT (task_id) DO UPDATE SET
    checkpoint_name = EXCLUDED.checkpoint_name, budget_name = EXCLUDED.budget_name,
    cost = EXCLUDED.cost, denial_count = EXCLUDED.denial_count, wait_name = EXCLUDED.wait_name,
    wake_at = EXCLUDED.wake_at, attempt = EXCLUDED.attempt, fence_token = EXCLUDED.fence_token,
    worker_id = EXCLUDED.worker_id, claimed_at = EXCLUDED.claimed_at, created_at = EXCLUDED.created_at;
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
    VALUES (p_task_id, v_runtime.current_attempt, 'checkpoint_permit_scheduled',
      jsonb_build_object('name', p_checkpoint_name, 'budget', p_budget_name, 'cost', p_cost,
        'denial_count', v_count, 'wake_at', v_wake_at, 'fence_token', p_fence_token::text), v_now);
  status := 'scheduled'; RETURN NEXT;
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
  ELSIF (SELECT array_agg(version) FROM workhorse.schema_version) IS DISTINCT FROM ARRAY[134] THEN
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

CREATE OR REPLACE FUNCTION workhorse.fork_checkpoint_v1(
  p_source_task_id uuid, p_checkpoint_name text, p_confirmation text,
  p_requested_by text, p_reason text, p_request_id text
) RETURNS TABLE (status text, target_task_id uuid)
LANGUAGE plpgsql
AS $$
DECLARE
  v_existing workhorse.task_checkpoint_fork%ROWTYPE;
  v_task workhorse.task%ROWTYPE;
  v_preview record;
  v_checkpoint workhorse.task_checkpoint%ROWTYPE;
  v_request_hash bytea := sha256(convert_to(p_request_id, 'UTF8'));
  v_now timestamptz;
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'checkpoint fork requires read committed isolation';
  END IF;
  IF p_source_task_id IS NULL OR p_checkpoint_name IS NULL
     OR char_length(p_checkpoint_name) NOT BETWEEN 1 AND 200
     OR p_confirmation IS NULL OR p_confirmation COLLATE "C" !~ '^[0-9a-f]{64}$'
     OR p_requested_by IS NULL OR char_length(p_requested_by) NOT BETWEEN 1 AND 200
     OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 2000
     OR p_request_id IS NULL OR octet_length(p_request_id) NOT BETWEEN 1 AND 512 THEN
    RAISE EXCEPTION 'invalid checkpoint fork request';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('workhorse:checkpoint-fork:' || p_source_task_id::text, 0));
  SELECT * INTO v_task FROM workhorse.task WHERE id = p_source_task_id FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY VALUES ('not_found'::text, NULL::uuid);
    RETURN;
  END IF;
  SELECT * INTO v_existing FROM workhorse.task_checkpoint_fork WHERE owner_task_id = p_source_task_id;
  IF FOUND THEN
    IF v_existing.source_task_id <> p_source_task_id OR v_existing.request_id_hash <> v_request_hash THEN
      status := 'already_forked';
    ELSIF v_existing.checkpoint_name <> p_checkpoint_name COLLATE "C"
       OR v_existing.confirmation <> p_confirmation COLLATE "C"
       OR v_existing.requested_by <> p_requested_by COLLATE "C" OR v_existing.reason <> p_reason COLLATE "C" THEN
      status := 'request_conflict';
    ELSE
      status := 'replayed';
      target_task_id := v_existing.target_task_id;
    END IF;
    RETURN NEXT;
    RETURN;
  END IF;
  PERFORM 1 FROM workhorse.task_outcome WHERE task_id = p_source_task_id AND state = 'failed' FOR SHARE;
  IF NOT FOUND THEN
    RETURN QUERY VALUES ('not_full_failed'::text, NULL::uuid);
    RETURN;
  END IF;
  PERFORM workhorse.lock_queue_tiers_v1(ARRAY[v_task.queue_name]);
  SELECT * INTO STRICT v_preview FROM workhorse.preview_checkpoint_fork_v1(p_source_task_id, p_checkpoint_name);
  IF v_preview.status <> 'eligible' OR v_preview.confirmation IS DISTINCT FROM p_confirmation THEN
    RETURN QUERY VALUES (CASE WHEN v_preview.status = 'eligible' THEN 'confirmation_mismatch'
                              ELSE v_preview.status END, NULL::uuid);
    RETURN;
  END IF;
  SELECT * INTO STRICT v_checkpoint FROM workhorse.task_checkpoint
   WHERE task_id = p_source_task_id AND checkpoint_name = p_checkpoint_name COLLATE "C";
  v_now := clock_timestamp();
  target_task_id := gen_random_uuid();
  INSERT INTO workhorse.task(
    id, queue_name, task_type, concurrency_key, priority, payload, contract_version,
    payload_max_bytes, result_max_bytes, payload_redact_keys, result_redact_keys, tags,
    max_attempts, retry_policy, execution_timeout_ms, budget_name, budget_cost, handler_version
  ) VALUES (
    target_task_id, v_task.queue_name, v_task.task_type, v_task.concurrency_key, v_task.priority,
    v_task.payload, v_task.contract_version, v_task.payload_max_bytes, v_task.result_max_bytes,
    v_task.payload_redact_keys, v_task.result_redact_keys, v_task.tags, v_task.max_attempts,
    v_task.retry_policy, v_task.execution_timeout_ms, v_task.budget_name, v_task.budget_cost, v_task.handler_version
  );
  INSERT INTO workhorse.task_runtime(
    task_id, queue_name, concurrency_key, priority, state, current_attempt, run_at, ready_at, sequence,
    budget_name, budget_cost, handler_route
  ) VALUES (
    target_task_id, v_task.queue_name, v_task.concurrency_key, v_task.priority, 'ready', 1,
    v_now, v_now, nextval('workhorse.ready_sequence_seq'), v_task.budget_name, v_task.budget_cost,
    CASE WHEN v_task.handler_version IS NOT NULL THEN ARRAY[v_task.task_type, v_task.handler_version] END
  );
  INSERT INTO workhorse.task_checkpoint(
    task_id, checkpoint_name, checkpoint_value, attempt, fence_token, worker_id, created_at, input_fingerprint
  ) VALUES (
    target_task_id, p_checkpoint_name, v_checkpoint.checkpoint_value, v_checkpoint.attempt,
    v_checkpoint.fence_token, v_checkpoint.worker_id, v_checkpoint.created_at, v_checkpoint.input_fingerprint
  );
  INSERT INTO workhorse.task_checkpoint_fork(
    owner_task_id, source_task_id, target_task_id, checkpoint_name, input_fingerprint,
    source_fence_token, source_worker_id, confirmation, request_id_hash, requested_by, reason, requested_at
  )
  SELECT owner_id, p_source_task_id, target_task_id, p_checkpoint_name, v_checkpoint.input_fingerprint,
         v_checkpoint.fence_token, v_checkpoint.worker_id, p_confirmation, v_request_hash, p_requested_by, p_reason, v_now
    FROM unnest(ARRAY[p_source_task_id, target_task_id]) owner_id;
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
  VALUES (target_task_id, 1, 'checkpoint_fork_created', jsonb_build_object(
    'source_task_id', p_source_task_id, 'checkpoint_name', p_checkpoint_name,
    'source_attempt', v_checkpoint.attempt, 'source_fence_token', v_checkpoint.fence_token::text,
    'source_worker_id', v_checkpoint.worker_id,
    'requested_by', p_requested_by, 'reason', p_reason, 'request_id_digest', left(encode(v_request_hash, 'hex'), 12)
  ));
  PERFORM pg_notify('workhorse_tasks', v_task.queue_name);
  status := 'forked';
  RETURN NEXT;
END;
$$;
