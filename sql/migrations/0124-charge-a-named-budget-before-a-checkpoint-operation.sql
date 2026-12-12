-- workhorse-migration: {"kind":"additive"}

-- ADR 0137 and ADR 0109. Only the new function starts a permit suspension. Existing functions
-- keep their signatures, results and behavior for earlier tasks. Promotion and settlement also
-- recognize the new suspension. The dashboard adds an optional detail only for this state.

ALTER TABLE workhorse.task_runtime ADD COLUMN permit_wait_fence bigint;

CREATE TABLE workhorse.task_permit_suspension (
  task_id uuid PRIMARY KEY REFERENCES workhorse.task(id) ON DELETE CASCADE,
  checkpoint_name text NOT NULL CHECK (char_length(checkpoint_name) BETWEEN 1 AND 200),
  budget_name text NOT NULL CHECK (octet_length(budget_name) BETWEEN 1 AND 256),
  cost integer NOT NULL CHECK (cost BETWEEN 1 AND 1000000),
  denial_count integer NOT NULL CHECK (denial_count > 0),
  wait_name text NOT NULL CHECK (char_length(wait_name) BETWEEN 1 AND 200),
  wake_at timestamptz NOT NULL CHECK (isfinite(wake_at)),
  attempt integer NOT NULL CHECK (attempt BETWEEN 1 AND 100),
  fence_token bigint NOT NULL CHECK (fence_token > 0),
  worker_id text NOT NULL CHECK (worker_id <> ''),
  claimed_at timestamptz NOT NULL CHECK (isfinite(claimed_at)),
  created_at timestamptz NOT NULL CHECK (isfinite(created_at))
);

CREATE OR REPLACE VIEW workhorse.dashboard_checkpoint_permit_v1 AS
  SELECT permit.task_id, permit.checkpoint_name, permit.budget_name, permit.cost,
         permit.denial_count, permit.wake_at, permit.worker_id
    FROM workhorse.task_permit_suspension permit
    JOIN workhorse.task_runtime runtime ON runtime.task_id = permit.task_id
     AND runtime.state = 'scheduled' AND runtime.current_attempt = permit.attempt
     AND runtime.wait_name = permit.wait_name AND runtime.permit_wait_fence = permit.fence_token;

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

CREATE OR REPLACE FUNCTION workhorse.promote_v1(p_limit integer DEFAULT 100)
RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE
  -- One stable time lets the comparison seek task_runtime_scheduled_idx; the volatile
  -- clock_timestamp() would filter every scheduled row instead.
  v_now timestamptz := clock_timestamp();
  v_count integer;
  v_notify_queues text[];
  v_notify_queue text;
BEGIN
  WITH due AS (
    SELECT r.task_id, r.wait_name, r.run_at AS wake_at, r.permit_wait_fence
      FROM workhorse.task_runtime r
     WHERE r.state = 'scheduled' AND r.run_at <= v_now
     ORDER BY r.run_at, r.task_id FOR UPDATE SKIP LOCKED
     LIMIT GREATEST(1, LEAST(p_limit, 10000))
  ), promoted AS (
    UPDATE workhorse.task_runtime r
       SET state = 'ready', ready_at = clock_timestamp(),
           sequence = nextval('workhorse.ready_sequence_seq'), wait_name = NULL, permit_wait_fence = NULL,
           updated_at = clock_timestamp()
      FROM due d WHERE r.task_id = d.task_id AND r.state = 'scheduled'
    RETURNING r.task_id, r.queue_name, r.current_attempt, d.wait_name, d.wake_at, d.permit_wait_fence
  ), events AS (
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
      SELECT task_id, current_attempt, 'promoted', '{}'::jsonb FROM promoted
      UNION ALL
      SELECT task_id, current_attempt, 'wait_elapsed',
             jsonb_build_object('name', wait_name, 'wake_at', wake_at, 'reason', 'due')
        FROM promoted WHERE wait_name IS NOT NULL AND permit_wait_fence IS NULL
      UNION ALL
      SELECT permit.task_id, permit.attempt, 'checkpoint_permit_elapsed',
             jsonb_build_object('name', permit.checkpoint_name, 'budget', permit.budget_name,
               'cost', permit.cost, 'denial_count', permit.denial_count, 'wake_at', permit.wake_at,
               'fence_token', permit.fence_token::text, 'reason', 'due')
        FROM promoted
        JOIN workhorse.task_permit_suspension permit ON permit.task_id = promoted.task_id
         AND permit.attempt = promoted.current_attempt AND permit.wait_name = promoted.wait_name
         AND permit.fence_token = promoted.permit_wait_fence
    RETURNING 1
  )
  SELECT count(*)::integer, array_agg(DISTINCT queue_name)
    INTO v_count, v_notify_queues
    FROM promoted
   WHERE (SELECT count(*) FROM events) >= 0;
  FOR v_notify_queue IN
    SELECT unnest(COALESCE(v_notify_queues, '{}'::text[]))
  LOOP
    PERFORM pg_notify('workhorse_tasks', v_notify_queue);
  END LOOP;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.suspension_owner_v1(
  p_task_id uuid, p_attempt integer, p_permit_wait_fence bigint, p_wait_name text
) RETURNS TABLE (worker_id text, fence_token bigint, claimed_at timestamptz)
LANGUAGE sql STABLE
AS $$
  WITH permit AS (
    SELECT evidence.* FROM workhorse.task_permit_suspension evidence
     WHERE evidence.task_id = p_task_id AND evidence.attempt = p_attempt
  ), provenance AS (
    SELECT timer.worker_id, timer.fence_token, timer.claimed_at, timer.created_at,
           timer.wait_name AS name, false AS current_permit
      FROM workhorse.task_wait timer WHERE timer.task_id = p_task_id AND timer.attempt = p_attempt
    UNION ALL
    SELECT signal.worker_id, signal.fence_token, signal.claimed_at, signal.created_at,
           signal.signal_name, false
      FROM workhorse.task_signal_wait signal WHERE signal.task_id = p_task_id AND signal.attempt = p_attempt
    UNION ALL
    SELECT human_wait.worker_id, human_wait.fence_token, human_wait.claimed_at, human_wait.created_at,
           human_wait.token_name, false
      FROM workhorse.task_human_wait human_wait
     WHERE human_wait.task_id = p_task_id AND human_wait.attempt = p_attempt
    UNION ALL
    SELECT permit.worker_id, permit.fence_token, permit.claimed_at, permit.created_at,
           permit.wait_name, permit.fence_token = p_permit_wait_fence AND permit.wait_name = p_wait_name
      FROM permit
  )
  SELECT provenance.worker_id, provenance.fence_token, provenance.claimed_at
    FROM provenance
   ORDER BY (provenance.current_permit IS TRUE) DESC,
            CASE WHEN EXISTS (SELECT 1 FROM permit) THEN provenance.fence_token END DESC,
            provenance.created_at DESC, provenance.name DESC
   LIMIT 1;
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
      FROM workhorse.suspension_owner_v1(
        p_task_id, v_runtime.current_attempt, v_runtime.permit_wait_fence, v_runtime.wait_name
      ) provenance;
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

    IF v_runtime.attempt_started_at IS NOT NULL THEN
      SELECT provenance.fence_token, provenance.worker_id, v_runtime.current_attempt, provenance.claimed_at
        INTO v_fence_token, v_worker_id, v_attempt, v_claimed_at
        FROM workhorse.suspension_owner_v1(
          p_task_id, v_runtime.current_attempt, v_runtime.permit_wait_fence, v_runtime.wait_name
        ) provenance;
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
  ), page AS (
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
           enqueued_event.details AS enqueued_details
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
        'keyed', COALESCE(jsonb_typeof(enqueued_details->'idempotency') = 'object', false),
        'enqueueMode', CASE
          WHEN jsonb_typeof(enqueued_details->'debounce') = 'object' THEN 'debounce'
          WHEN jsonb_typeof(enqueued_details->'throttle') = 'object' THEN 'throttle'
          WHEN jsonb_typeof(enqueued_details->'idempotency') = 'object' THEN 'idempotency'
          ELSE NULL END,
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
  ), page AS (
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
           enqueued_event.details AS enqueued_details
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
        'keyed', COALESCE(jsonb_typeof(enqueued_details->'idempotency') = 'object', false),
        'enqueueMode', CASE
          WHEN jsonb_typeof(enqueued_details->'debounce') = 'object' THEN 'debounce'
          WHEN jsonb_typeof(enqueued_details->'throttle') = 'object' THEN 'throttle'
          WHEN jsonb_typeof(enqueued_details->'idempotency') = 'object' THEN 'idempotency'
          ELSE NULL END,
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

CREATE OR REPLACE FUNCTION workhorse.dashboard_activity_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE sql
SET jit = off
SET enable_sort = off
AS $$
  WITH parameters AS (
    SELECT clock_timestamp() AS captured_at,
           COALESCE(NULLIF(p_input->>'filter', ''), 'all') AS filter,
           COALESCE(NULLIF(p_input->>'period', ''), '1h') AS period,
           COALESCE(NULLIF(p_input->>'groupBy', ''), 'task') AS group_by,
           COALESCE(ARRAY(
             SELECT jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(p_input->'tags') = 'array'
                    THEN p_input->'tags' ELSE '[]'::jsonb END
             )
           ), ARRAY[]::text[]) AS tags,
           NULLIF(p_input->>'queue', '') AS queue_filter,
           NULLIF(p_input->>'worker', '') AS worker_filter
  ), windowed AS (
    SELECT parameters.*,
           CASE period
             WHEN '15m' THEN 900 WHEN '1h' THEN 3600 WHEN '6h' THEN 21600
             WHEN '24h' THEN 86400 WHEN '7d' THEN 604800
           END AS window_seconds,
           CASE period
             WHEN '15m' THEN 30 WHEN '1h' THEN 120 WHEN '6h' THEN 600
             WHEN '24h' THEN 3600 WHEN '7d' THEN 21600
           END AS bucket_seconds
      FROM parameters
  ), candidate AS (
    SELECT runtime.task_id, runtime.state, runtime.current_attempt AS attempt,
           runtime.updated_at, runtime.wait_name, runtime.worker_id
      FROM workhorse.dashboard_task_runtime_v1 runtime CROSS JOIN windowed
     WHERE runtime.updated_at >= windowed.captured_at
                                 - make_interval(secs => windowed.window_seconds)
    UNION ALL
    SELECT outcome.task_id, outcome.state, outcome.current_attempt AS attempt,
           outcome.updated_at, NULL::text AS wait_name, NULL::text AS worker_id
      FROM workhorse.dashboard_task_outcome_v1 outcome CROSS JOIN windowed
     WHERE outcome.updated_at >= windowed.captured_at
                                 - make_interval(secs => windowed.window_seconds)
  ), filtered_candidates AS NOT MATERIALIZED (
    SELECT candidate.*
      FROM candidate
      CROSS JOIN windowed
     WHERE CASE windowed.filter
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
  ), filtered_tasks AS NOT MATERIALIZED (
    SELECT filtered_candidates.*, NULL::text AS queue_name, NULL::text AS task_type
      FROM filtered_candidates CROSS JOIN windowed
     WHERE windowed.group_by NOT IN ('queue', 'task')
       AND cardinality(windowed.tags) = 0
       AND windowed.queue_filter IS NULL
    UNION ALL
    SELECT filtered_candidates.*, task.queue_name, task.task_type
      FROM filtered_candidates
      CROSS JOIN windowed
      JOIN workhorse.dashboard_task_v1 task ON task.id = filtered_candidates.task_id
     WHERE (windowed.group_by IN ('queue', 'task')
            OR cardinality(windowed.tags) > 0
            OR windowed.queue_filter IS NOT NULL)
       AND (cardinality(windowed.tags) = 0 OR task.tags && windowed.tags)
       AND (windowed.queue_filter IS NULL OR task.queue_name = windowed.queue_filter)
  ), attempt_workers AS NOT MATERIALIZED (
    -- One immutable history row records each closed attempt, so this key resolves at most one
    -- worker without a per-task lookup across every partition.
    SELECT history.task_id, history.attempt, history.worker_id
      FROM workhorse.dashboard_attempt_history_v1 history
      CROSS JOIN windowed
     WHERE windowed.group_by = 'worker' OR windowed.worker_filter IS NOT NULL
  ), worker_candidates AS NOT MATERIALIZED (
    SELECT filtered_tasks.*,
           CASE WHEN filtered_tasks.state IN ('succeeded', 'failed', 'canceled')
                THEN filtered_tasks.attempt ELSE filtered_tasks.attempt - 1 END AS last_attempt
      FROM filtered_tasks CROSS JOIN windowed
     WHERE windowed.group_by = 'worker' OR windowed.worker_filter IS NOT NULL
  ), worker_tasks AS NOT MATERIALIZED (
    SELECT candidate.updated_at, candidate.queue_name, candidate.task_type, candidate.state,
           COALESCE(candidate.worker_id,
             CASE WHEN candidate.wait_name IS NOT NULL THEN (
               SELECT permit.worker_id FROM workhorse.dashboard_checkpoint_permit_v1 permit
                WHERE permit.task_id = candidate.task_id
             ) END,
             CASE WHEN candidate.wait_name IS NOT NULL THEN (
               SELECT wait.worker_id FROM workhorse.dashboard_task_wait_v1 wait
                WHERE wait.task_id = candidate.task_id AND wait.wait_name = candidate.wait_name
             ) END,
             attempt_workers.worker_id,
             CASE WHEN candidate.last_attempt > 1 THEN (
               SELECT older.worker_id
                 FROM workhorse.dashboard_attempt_history_v1 older
                WHERE older.task_id = candidate.task_id AND older.attempt < candidate.last_attempt
                ORDER BY older.attempt DESC LIMIT 1
             ) END, 'unassigned') AS worker_id
      FROM worker_candidates candidate
      LEFT JOIN attempt_workers ON attempt_workers.task_id = candidate.task_id
                               AND attempt_workers.attempt = candidate.last_attempt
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
     WHERE windowed.group_by <> 'worker' AND windowed.worker_filter IS NULL
     GROUP BY 1, 2
    UNION ALL
    SELECT date_bin(make_interval(secs => windowed.bucket_seconds), worker_tasks.updated_at,
                    timestamp '2000-01-01' AT TIME ZONE 'UTC') AS bucket_start,
           CASE windowed.group_by
             WHEN 'queue' THEN worker_tasks.queue_name
             WHEN 'task' THEN worker_tasks.task_type
             WHEN 'status' THEN worker_tasks.state
             WHEN 'worker' THEN worker_tasks.worker_id
           END AS group_key,
           count(*)::integer AS count
      FROM worker_tasks CROSS JOIN windowed
     WHERE windowed.worker_filter IS NULL OR worker_tasks.worker_id = windowed.worker_filter
     GROUP BY 1, 2
  ), buckets AS (
    SELECT generate_series(
             date_bin(make_interval(secs => windowed.bucket_seconds),
                      windowed.captured_at - make_interval(secs => windowed.window_seconds),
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
    FROM windowed;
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
      count(*) > workhorse.dashboard_task_event_limit_v1() AS truncated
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
  )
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
