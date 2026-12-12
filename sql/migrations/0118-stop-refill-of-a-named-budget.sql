-- workhorse-migration: {"kind":"additive"}

CREATE OR REPLACE FUNCTION workhorse.cooldown_v1(
  p_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_budget_name text,
  p_delay_ms integer
) RETURNS TABLE (status text, cooldown_until timestamptz)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_now timestamptz;
  v_configured boolean;
BEGIN
  IF p_budget_name IS NULL OR octet_length(p_budget_name) NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'budget name must contain between 1 and 256 UTF-8 bytes';
  END IF;
  IF p_delay_ms IS NULL OR p_delay_ms NOT BETWEEN 1 AND 86400000 THEN
    RAISE EXCEPTION 'cooldown delay must be between 1 and 86400000 milliseconds';
  END IF;
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'Workhorse cooldown requires read committed isolation';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('workhorse:budget:' || p_budget_name, 0));
  SELECT runtime.* INTO v_runtime
    FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  SELECT EXISTS (
    SELECT 1 FROM workhorse.budget budget
     WHERE budget.budget_name = p_budget_name AND budget.rate_limit IS NOT NULL
  ) INTO v_configured;
  IF v_configured THEN
    PERFORM 1 FROM workhorse.budget_bucket bucket
     WHERE bucket.budget_name = p_budget_name FOR UPDATE;
  END IF;
  v_now := clock_timestamp();
  IF v_runtime.task_id IS NULL OR v_runtime.expires_at <= v_now
     OR v_runtime.deadline_at <= v_now OR v_runtime.attempt_timeout_at <= v_now
     OR v_runtime.cancel_requested_at IS NOT NULL THEN
    RETURN QUERY VALUES ('stale'::text, NULL::timestamptz);
    RETURN;
  END IF;
  IF NOT v_configured THEN
    RETURN QUERY VALUES ('not_configured'::text, NULL::timestamptz);
    RETURN;
  END IF;

  INSERT INTO workhorse.budget_bucket AS bucket(budget_name, tokens, refilled_at)
    VALUES (p_budget_name, 0, v_now + make_interval(secs => p_delay_ms / 1000.0))
  ON CONFLICT (budget_name) DO UPDATE
     SET tokens = 0, refilled_at = GREATEST(bucket.refilled_at, EXCLUDED.refilled_at)
  RETURNING bucket.refilled_at INTO cooldown_until;
  status := 'applied';
  RETURN NEXT;
END;
$$;
