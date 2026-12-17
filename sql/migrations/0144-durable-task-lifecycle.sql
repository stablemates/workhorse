-- workhorse-migration: {"kind":"additive"}

ALTER TABLE workhorse.task ADD COLUMN compensation_role text;
ALTER TABLE workhorse.task_runtime ADD COLUMN checkpoint_mode text;
ALTER TABLE workhorse.task_runtime ALTER COLUMN checkpoint_mode SET DEFAULT 'unused';
ALTER TABLE workhorse.task_signal_inbox ADD COLUMN is_task_update boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS workhorse.task_compensation (
  task_id uuid NOT NULL REFERENCES workhorse.task(id) ON DELETE CASCADE,
  checkpoint_name text NOT NULL CHECK (char_length(checkpoint_name) BETWEEN 1 AND 200),
  input_fingerprint text NOT NULL CHECK (input_fingerprint ~ '^[0-9a-f]{64}$'),
  position integer NOT NULL CHECK (position BETWEEN 1 AND 100),
  request jsonb NOT NULL,
  attempt integer NOT NULL,
  worker_id text NOT NULL,
  fence_token bigint NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  cleanup_task_id uuid,
  PRIMARY KEY (task_id, checkpoint_name),
  UNIQUE (task_id, position)
);

CREATE TABLE IF NOT EXISTS workhorse.pending_task_compensation (
  task_id uuid NOT NULL,
  position integer NOT NULL,
  request jsonb NOT NULL,
  queued_at timestamptz,
  last_error_code text,
  failures integer NOT NULL DEFAULT 0,
  PRIMARY KEY (task_id, position)
);

CREATE UNIQUE INDEX IF NOT EXISTS pending_task_compensation_head_idx
  ON workhorse.pending_task_compensation (task_id) WHERE queued_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS pending_task_compensation_due_idx
  ON workhorse.pending_task_compensation (queued_at, task_id) WHERE queued_at IS NOT NULL;

CREATE OR REPLACE FUNCTION workhorse.register_task_compensation_v1(
  p_task_id uuid, p_worker_id text, p_fence_token bigint, p_checkpoint_name text,
  p_input_fingerprint text, p_request jsonb
) RETURNS TABLE (status text, "position" integer)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_existing workhorse.task_compensation%ROWTYPE;
  v_payload_redact_keys text[];
  v_position integer;
  v_now timestamptz;
  v_fast boolean;
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'Task compensation requires read committed isolation';
  END IF;
  IF p_input_fingerprint IS NULL OR p_input_fingerprint !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid checkpoint input fingerprint' USING ERRCODE = '22023';
  END IF;
  IF p_checkpoint_name IS NULL OR char_length(p_checkpoint_name) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'checkpoint_name must contain between 1 and 200 characters';
  END IF;
  IF jsonb_typeof(p_request) IS DISTINCT FROM 'object'
     OR p_request - ARRAY['queue', 'type', 'payload', 'handlerVersion'] <> '{}'::jsonb
     OR jsonb_typeof(p_request->'queue') IS DISTINCT FROM 'string'
     OR octet_length(p_request->>'queue') NOT BETWEEN 1 AND 256
     OR jsonb_typeof(p_request->'type') IS DISTINCT FROM 'string'
     OR octet_length(p_request->>'type') NOT BETWEEN 1 AND 256
     OR NOT (p_request ? 'payload') OR octet_length((p_request->'payload')::text) > 1048576
     OR (p_request ? 'handlerVersion' AND (jsonb_typeof(p_request->'handlerVersion') <> 'string'
          OR octet_length(p_request->>'handlerVersion') NOT BETWEEN 1 AND 256)) THEN
    RAISE EXCEPTION 'invalid compensation request' USING ERRCODE = '22023';
  END IF;

  v_fast := cardinality(workhorse.lock_queue_tiers_v1(ARRAY[p_request->>'queue'])) > 0;
  SELECT runtime.* INTO v_runtime FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  v_now := clock_timestamp();
  IF NOT FOUND OR v_runtime.expires_at <= v_now OR v_runtime.deadline_at <= v_now
     OR v_runtime.attempt_timeout_at <= v_now OR v_runtime.cancel_requested_at IS NOT NULL THEN
    RETURN QUERY VALUES ('stale'::text, NULL::integer);
    RETURN;
  END IF;
  SELECT task.payload_redact_keys INTO v_payload_redact_keys
    FROM workhorse.task task WHERE task.id = p_task_id AND task.handler_version IS NOT NULL
     AND task.compensation_role IS DISTINCT FROM 'cleanup'
     AND v_runtime.handler_route = ARRAY[task.task_type, task.handler_version] COLLATE "C";
  IF NOT FOUND THEN
    RETURN QUERY VALUES ('unsupported'::text, NULL::integer);
    RETURN;
  END IF;
  IF cardinality(v_payload_redact_keys) > 0 THEN
    p_request := p_request || jsonb_build_object('sensitivePayloadKeys', v_payload_redact_keys);
  END IF;

  SELECT * INTO v_existing FROM workhorse.task_compensation
   WHERE task_id = p_task_id AND checkpoint_name = p_checkpoint_name;
  IF FOUND THEN
    RETURN QUERY VALUES (
      CASE WHEN v_existing.request = p_request AND v_existing.input_fingerprint = p_input_fingerprint
           THEN 'existing' ELSE 'conflict' END,
      v_existing.position
    );
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM workhorse.task_checkpoint
              WHERE task_id = p_task_id AND checkpoint_name = p_checkpoint_name)
     OR EXISTS (SELECT 1 FROM workhorse.task_checkpoint_retry
              WHERE task_id = p_task_id AND checkpoint_name = p_checkpoint_name) THEN
    RETURN QUERY VALUES ('conflict'::text, NULL::integer);
    RETURN;
  END IF;
  SELECT COALESCE(max(entry.position), 0) + 1 INTO v_position
    FROM workhorse.task_compensation entry WHERE entry.task_id = p_task_id;
  IF v_position > 100 THEN
    RETURN QUERY VALUES ('full'::text, NULL::integer);
    RETURN;
  END IF;
  IF v_fast THEN
    PERFORM workhorse.reject_fast_feature_v1(p_request->>'queue', 'task compensation');
  END IF;
  IF v_position = 1 THEN
    UPDATE workhorse.task SET compensation_role = 'source' WHERE id = p_task_id;
    INSERT INTO workhorse.task_fork_barrier VALUES (p_task_id) ON CONFLICT DO NOTHING;
  END IF;
  UPDATE workhorse.task_runtime SET updated_at = v_now WHERE task_id = p_task_id;
  INSERT INTO workhorse.task_compensation(
    task_id, checkpoint_name, input_fingerprint, position, request, attempt, worker_id, fence_token
  ) VALUES (
    p_task_id, p_checkpoint_name, p_input_fingerprint, v_position, p_request, v_runtime.current_attempt,
    p_worker_id, p_fence_token
  );
  RETURN QUERY VALUES ('registered'::text, v_position);
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.activate_task_compensations_v1() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM workhorse.task WHERE id = NEW.task_id AND compensation_role = 'source') THEN
    RETURN NULL;
  END IF;
  INSERT INTO workhorse.pending_task_compensation(task_id, position, request, queued_at)
    SELECT task_id, position, request,
           CASE WHEN row_number() OVER (ORDER BY position DESC) = 1 THEN clock_timestamp() END
      FROM workhorse.task_compensation
     WHERE task_id = NEW.task_id AND cleanup_task_id IS NULL;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER task_outcome_activate_compensations
  AFTER INSERT ON workhorse.task_outcome
  FOR EACH ROW WHEN (NEW.state IN ('failed', 'canceled'))
  EXECUTE FUNCTION workhorse.activate_task_compensations_v1();

CREATE OR REPLACE FUNCTION workhorse.dispatch_task_compensations_v1(p_limit integer)
RETURNS TABLE (dispatched integer, deferred integer)
LANGUAGE plpgsql
SET lock_timeout = '50ms'
AS $$
DECLARE
  v_pending workhorse.pending_task_compensation%ROWTYPE;
  v_cleanup_id uuid;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 32 THEN
    RAISE EXCEPTION 'compensation dispatch limit must be between 1 and 32';
  END IF;
  dispatched := 0;
  deferred := 0;
  WHILE dispatched + deferred < p_limit LOOP
    SELECT * INTO v_pending FROM workhorse.pending_task_compensation
     WHERE queued_at <= statement_timestamp()
     ORDER BY queued_at, task_id LIMIT 1 FOR UPDATE SKIP LOCKED;
    EXIT WHEN NOT FOUND;
    BEGIN
      IF cardinality(workhorse.lock_queue_tiers_v1(ARRAY[v_pending.request->>'queue'])) > 0 THEN
        PERFORM workhorse.reject_fast_feature_v1(v_pending.request->>'queue', 'task compensation');
      END IF;
      SELECT task_id INTO STRICT v_cleanup_id
        FROM workhorse.enqueue_batch_v2(jsonb_build_array(v_pending.request)) WHERE accepted;
      UPDATE workhorse.task SET compensation_role = 'cleanup' WHERE id = v_cleanup_id;
      UPDATE workhorse.task_compensation SET cleanup_task_id = v_cleanup_id
       WHERE task_id = v_pending.task_id AND position = v_pending.position;
      DELETE FROM workhorse.pending_task_compensation
       WHERE task_id = v_pending.task_id AND position = v_pending.position;
      UPDATE workhorse.pending_task_compensation SET queued_at = statement_timestamp()
       WHERE task_id = v_pending.task_id AND position = (
         SELECT max(position) FROM workhorse.pending_task_compensation
          WHERE task_id = v_pending.task_id
       );
      dispatched := dispatched + 1;
    EXCEPTION WHEN OTHERS THEN
      UPDATE workhorse.pending_task_compensation
         SET queued_at = clock_timestamp() + LEAST(3600, 5 * (1 << LEAST(failures, 10))) * interval '1 second',
             failures = failures + 1, last_error_code = SQLSTATE
       WHERE task_id = v_pending.task_id AND position = v_pending.position;
      deferred := deferred + 1;
    END;
  END LOOP;
  RETURN NEXT;
END;
$$;

CREATE TABLE IF NOT EXISTS workhorse.task_checkpoint_retry (
  task_id uuid NOT NULL REFERENCES workhorse.task(id) ON DELETE CASCADE,
  checkpoint_name text NOT NULL CHECK (char_length(checkpoint_name) BETWEEN 1 AND 200),
  input_fingerprint text NOT NULL CHECK (input_fingerprint ~ '^[0-9a-f]{64}$'),
  max_starts integer NOT NULL CHECK (max_starts BETWEEN 1 AND 100),
  delay_ms bigint NOT NULL CHECK (delay_ms BETWEEN 1 AND 31536000000),
  starts integer NOT NULL CHECK (starts BETWEEN 1 AND max_starts),
  worker_id text NOT NULL,
  fence_token bigint NOT NULL CHECK (fence_token > 0),
  PRIMARY KEY (task_id, checkpoint_name)
);

CREATE OR REPLACE FUNCTION workhorse.checkpoint_retry_v1(
  p_task_id uuid, p_worker_id text, p_fence_token bigint,
  p_checkpoint_name text, p_input_fingerprint text, p_max_starts integer, p_delay_ms bigint,
  p_action text
) RETURNS TABLE (status text, starts integer, checkpoint_value jsonb, wait_name text)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_retry workhorse.task_checkpoint_retry%ROWTYPE;
  v_checkpoint workhorse.task_checkpoint%ROWTYPE;
  v_now timestamptz;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('start', 'fail')
     OR p_checkpoint_name IS NULL OR char_length(p_checkpoint_name) NOT BETWEEN 1 AND 200
     OR p_input_fingerprint IS NULL OR p_input_fingerprint !~ '^[0-9a-f]{64}$'
     OR p_max_starts IS NULL OR p_max_starts NOT BETWEEN 1 AND 100
     OR p_delay_ms IS NULL OR p_delay_ms NOT BETWEEN 1 AND 31536000000 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid checkpoint retry request';
  END IF;
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'Checkpoint retries require read committed isolation';
  END IF;

  SELECT runtime.* INTO v_runtime FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  IF NOT FOUND THEN status := 'stale'; RETURN NEXT; RETURN; END IF;

  SELECT retry.* INTO v_retry FROM workhorse.task_checkpoint_retry retry
   WHERE retry.task_id = p_task_id AND retry.checkpoint_name = p_checkpoint_name FOR UPDATE;
  SELECT stored.* INTO v_checkpoint FROM workhorse.task_checkpoint stored
   WHERE stored.task_id = p_task_id AND stored.checkpoint_name = p_checkpoint_name;

  IF v_runtime.handler_route IS NULL
     OR EXISTS (SELECT FROM workhorse.task_permit_suspension WHERE task_id = p_task_id)
     OR v_runtime.checkpoint_mode = 'permit'
     OR (v_runtime.checkpoint_mode IS NULL AND (
       EXISTS (SELECT FROM workhorse.task_fork_barrier WHERE task_id = p_task_id)
       OR EXISTS (SELECT FROM workhorse.task WHERE id = p_task_id AND fork_history_tracked IS NOT TRUE)
     ))
     OR EXISTS (SELECT FROM workhorse.task_event event
                 WHERE event.task_id = p_task_id AND event.event_type = 'batch_dispatched'
                   AND event.details->>'fence_token' = p_fence_token::text) THEN
    status := 'unsupported'; RETURN NEXT; RETURN;
  END IF;

  v_now := clock_timestamp();
  IF v_runtime.expires_at <= v_now OR v_runtime.deadline_at <= v_now
     OR v_runtime.attempt_timeout_at <= v_now OR v_runtime.cancel_requested_at IS NOT NULL THEN
    status := 'stale'; RETURN NEXT; RETURN;
  END IF;
  starts := COALESCE(v_retry.starts, 0);
  IF v_retry.input_fingerprint <> p_input_fingerprint
     OR EXISTS (SELECT FROM workhorse.task_compensation WHERE task_id = p_task_id
                 AND checkpoint_name = p_checkpoint_name AND input_fingerprint <> p_input_fingerprint)
     OR (v_checkpoint.task_id IS NOT NULL AND v_checkpoint.input_fingerprint IS DISTINCT FROM p_input_fingerprint) THEN
    status := 'input_conflict';
  ELSIF v_retry.max_starts <> p_max_starts OR v_retry.delay_ms <> p_delay_ms THEN
    status := 'policy_conflict';
  ELSIF v_checkpoint.task_id IS NOT NULL THEN
    status := 'existing';
    checkpoint_value := v_checkpoint.checkpoint_value;
  ELSIF p_action = 'fail' AND (v_retry.fence_token IS DISTINCT FROM p_fence_token
                              OR v_retry.worker_id IS DISTINCT FROM p_worker_id) THEN
    status := 'not_started';
  ELSIF starts >= p_max_starts THEN
    status := 'exhausted';
  ELSIF p_action = 'fail' THEN
    SELECT scheduled.status, scheduled.wait_name INTO status, wait_name
      FROM workhorse.schedule_wait_v2(p_task_id, p_worker_id, p_fence_token,
        'checkpoint-retry:' || gen_random_uuid()::text, v_retry.delay_ms, NULL) scheduled;
  ELSIF v_retry.fence_token = p_fence_token THEN
    status := 'in_flight';
  ELSIF starts = 0 AND (SELECT count(*) FROM workhorse.task_checkpoint_retry
                          WHERE task_id = p_task_id) >= 100 THEN
    status := 'limit_exceeded';
  ELSE
    IF v_runtime.checkpoint_mode IS DISTINCT FROM 'retry' THEN
      UPDATE workhorse.task_runtime SET checkpoint_mode = 'retry' WHERE task_id = p_task_id;
      INSERT INTO workhorse.task_fork_barrier VALUES (p_task_id) ON CONFLICT DO NOTHING;
    END IF;
    INSERT INTO workhorse.task_checkpoint_retry AS retry (
      task_id, checkpoint_name, input_fingerprint, max_starts, delay_ms, starts, worker_id, fence_token
    ) VALUES (
      p_task_id, p_checkpoint_name, p_input_fingerprint, p_max_starts, p_delay_ms, 1, p_worker_id, p_fence_token
    ) ON CONFLICT (task_id, checkpoint_name) DO UPDATE
        SET starts = retry.starts + 1, worker_id = EXCLUDED.worker_id, fence_token = EXCLUDED.fence_token
      RETURNING retry.starts INTO starts;
    status := 'execute';
  END IF;
  RETURN NEXT;
END;
$$;

CREATE TABLE IF NOT EXISTS workhorse.task_termination (
  task_id uuid PRIMARY KEY REFERENCES workhorse.task(id) ON DELETE CASCADE,
  request_id_hash bytea NOT NULL,
  requested_by text COLLATE "C" NOT NULL,
  reason text COLLATE "C" NOT NULL,
  terminated_at timestamptz NOT NULL
);

CREATE OR REPLACE FUNCTION workhorse.terminate_task_v1(
  p_task_id uuid, p_requested_by text, p_reason text, p_request_id text
) RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_receipt workhorse.task_termination%ROWTYPE;
  v_hash bytea;
  v_now timestamptz;
  v_error jsonb;
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'Task termination requires read committed isolation';
  END IF;
  IF p_task_id IS NULL OR p_requested_by IS NULL OR char_length(p_requested_by) NOT BETWEEN 1 AND 200
     OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 2000
     OR p_request_id IS NULL OR octet_length(p_request_id) NOT BETWEEN 1 AND 512 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid task termination request';
  END IF;
  IF EXISTS (SELECT FROM workhorse.fast_task_runtime WHERE task_id = p_task_id)
     OR EXISTS (SELECT FROM workhorse.fast_task_outcome WHERE task_id = p_task_id) THEN
    RETURN 'unsupported';
  END IF;
  v_hash := sha256(convert_to(p_request_id, 'UTF8'));
  SELECT * INTO v_runtime FROM workhorse.task_runtime WHERE task_id = p_task_id FOR UPDATE;
  IF NOT FOUND THEN
    SELECT * INTO v_receipt FROM workhorse.task_termination WHERE task_id = p_task_id;
    IF FOUND THEN
      IF v_receipt.request_id_hash <> v_hash THEN RETURN 'already_terminal'; END IF;
      IF v_receipt.requested_by <> p_requested_by OR v_receipt.reason <> p_reason THEN
        RETURN 'request_conflict';
      END IF;
      RETURN 'replayed';
    END IF;
    IF EXISTS (SELECT FROM workhorse.task_outcome WHERE task_id = p_task_id) THEN
      RETURN 'already_terminal';
    END IF;
    RETURN 'not_found';
  END IF;

  IF v_runtime.state <> 'active' THEN
    SELECT finished_at INTO STRICT v_now FROM workhorse.cancel_v1(p_task_id, p_requested_by, p_reason);
  ELSE
    v_now := clock_timestamp();
    IF v_runtime.cancel_requested_at IS NULL THEN
      v_error := workhorse.cancellation_envelope_v1(v_now, p_requested_by, p_reason);
    ELSE
      v_error := workhorse.cancellation_envelope_v1(
        v_runtime.cancel_requested_at, v_runtime.cancel_requested_by, v_runtime.cancel_reason
      );
    END IF;
    DELETE FROM workhorse.task_runtime WHERE task_id = p_task_id;
    INSERT INTO workhorse.task_outcome(
      task_id, state, current_attempt, fence_token, run_at, error, finished_at, updated_at, history_through_at
    ) VALUES (
      p_task_id, 'canceled', v_runtime.current_attempt, v_runtime.fence_token, v_runtime.run_at,
      v_error, v_now, v_now, v_now
    );
    INSERT INTO workhorse.attempt_history(
      task_id, attempt, fence_token, worker_id, outcome, started_at, claimed_at, finished_at, error, occurred_at
    ) VALUES (
      p_task_id, v_runtime.current_attempt, v_runtime.fence_token, v_runtime.worker_id, 'canceled',
      v_runtime.attempt_started_at, v_runtime.acquired_at, v_now, v_error, v_now
    );
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
      VALUES (p_task_id, v_runtime.current_attempt, 'canceled', jsonb_build_object(
        'requested_at', v_error->'requested_at', 'requested_by', v_error->'requested_by',
        'reason', v_error->'reason', 'fence_token', v_runtime.fence_token::text, 'source', 'termination'
      ), v_now);
  END IF;
  INSERT INTO workhorse.task_termination(task_id, request_id_hash, requested_by, reason, terminated_at)
    VALUES (p_task_id, v_hash, p_requested_by, p_reason, v_now);
  RETURN 'terminated';
END;
$$;

CREATE TABLE IF NOT EXISTS workhorse.task_state_publication (
  task_id uuid PRIMARY KEY REFERENCES workhorse.task(id) ON DELETE CASCADE,
  published_fence bigint NOT NULL,
  initial_state jsonb NOT NULL CHECK (octet_length(initial_state::text) <= 65536),
  state jsonb NOT NULL CHECK (octet_length(state::text) <= 65536),
  revision integer NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS workhorse.task_update_receipt (
  task_id uuid REFERENCES workhorse.task_state_publication(task_id) ON DELETE CASCADE,
  request_id uuid,
  position bigint NOT NULL,
  delivered_fence bigint,
  decision text CHECK (decision IN ('applied', 'rejected')),
  base_revision integer,
  new_state jsonb CHECK (octet_length(new_state::text) <= 65536),
  result jsonb CHECK (octet_length(result::text) <= 65536),
  PRIMARY KEY (task_id, request_id),
  UNIQUE (task_id, position),
  FOREIGN KEY (task_id, position) REFERENCES workhorse.task_signal_inbox(task_id, position) ON DELETE CASCADE,
  CHECK (decision IS NULL OR delivered_fence IS NOT NULL),
  CHECK ((decision IS NULL) = (base_revision IS NULL)),
  CHECK ((decision IS NULL) = (result IS NULL)),
  CHECK ((decision IS NOT DISTINCT FROM 'applied') = (new_state IS NOT NULL))
);

CREATE OR REPLACE FUNCTION workhorse.task_update_live_internal_v1(runtime workhorse.task_runtime) RETURNS boolean
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
  SELECT runtime.state = 'active' AND runtime.cancel_requested_at IS NULL
    AND runtime.expires_at > clock_timestamp()
    AND (runtime.deadline_at IS NULL OR runtime.deadline_at > clock_timestamp())
    AND (runtime.attempt_timeout_at IS NULL OR runtime.attempt_timeout_at > clock_timestamp());
$$;

CREATE OR REPLACE FUNCTION workhorse.get_task_state_v1(p_task uuid)
RETURNS TABLE (state jsonb, revision integer)
LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp AS $$
  SELECT publication.state, publication.revision
    FROM workhorse.task_state_publication publication
    JOIN workhorse.task_runtime runtime USING (task_id)
   WHERE publication.task_id = p_task AND runtime.fence_token = publication.published_fence
     AND workhorse.task_update_live_internal_v1(runtime);
$$;

CREATE OR REPLACE FUNCTION workhorse.get_task_update_v1(p_task uuid, p_request uuid)
RETURNS TABLE (status text, result jsonb, reason text)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(receipt.decision, CASE
           WHEN runtime.task_id IS NULL OR runtime.cancel_requested_at IS NOT NULL THEN 'closed'
           ELSE 'pending'
         END) AS status, receipt.result,
         CASE WHEN receipt.decision IS NULL THEN
           CASE WHEN runtime.cancel_requested_at IS NOT NULL THEN 'canceled'
                WHEN outcome.state = 'succeeded' THEN 'finished'
                ELSE outcome.state END
         END AS reason
    FROM workhorse.task_update_receipt receipt
    LEFT JOIN workhorse.task_runtime runtime USING (task_id)
    LEFT JOIN workhorse.task_outcome outcome USING (task_id)
   WHERE receipt.task_id = p_task AND receipt.request_id = p_request;
$$;

CREATE OR REPLACE FUNCTION workhorse.lock_task_update_owner_internal_v1(p_task uuid, p_worker text, p_fence bigint)
RETURNS workhorse.task_runtime LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  runtime workhorse.task_runtime;
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'Task updates require read committed isolation';
  END IF;
  SELECT * INTO runtime FROM workhorse.task_runtime
    WHERE task_id = p_task AND worker_id = p_worker AND fence_token = p_fence FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM FROM workhorse.task WHERE id = p_task AND handler_version IS NOT NULL
    AND runtime.handler_route = ARRAY[task_type, handler_version] COLLATE "C" FOR KEY SHARE;
  IF NOT FOUND OR NOT workhorse.task_update_live_internal_v1(runtime) THEN RETURN NULL; END IF;
  RETURN runtime;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.publish_task_state_v1(p_task uuid, p_worker text, p_fence bigint, p_initial jsonb)
RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  runtime workhorse.task_runtime := workhorse.lock_task_update_owner_internal_v1(p_task, p_worker, p_fence);
BEGIN
  IF runtime.task_id IS NULL THEN RETURN 'stale'; END IF;
  IF p_initial IS NULL OR octet_length(p_initial::text) > 65536 THEN RETURN 'invalid'; END IF;
  INSERT INTO workhorse.task_state_publication(task_id, published_fence, initial_state, state)
    VALUES (p_task, p_fence, p_initial, p_initial)
    ON CONFLICT (task_id) DO UPDATE SET published_fence = EXCLUDED.published_fence
    WHERE workhorse.task_state_publication.initial_state = EXCLUDED.initial_state;
  IF NOT FOUND THEN RETURN 'conflict'; END IF;
  IF NOT workhorse.task_update_live_internal_v1(runtime) THEN RAISE SQLSTATE 'WH001'; END IF;
  RETURN 'published';
EXCEPTION WHEN SQLSTATE 'WH001' THEN
  RETURN 'stale';
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.request_task_update_v1(
  p_task uuid, p_version text, p_request uuid, p_actor text, p_input jsonb
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  runtime workhorse.task_runtime;
  existing record;
  admission text;
  mailbox_name constant text := 'workhorse.update';
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'Task updates require read committed isolation';
  END IF;
  IF p_request IS NULL OR p_actor IS NULL OR char_length(p_actor) NOT BETWEEN 1 AND 200
     OR p_actor <> btrim(p_actor) OR p_input IS NULL OR octet_length(p_input::text) > 65536
    THEN RETURN 'invalid'; END IF;
  SELECT * INTO runtime FROM workhorse.task_runtime WHERE task_id = p_task FOR UPDATE;
  PERFORM FROM workhorse.task WHERE id = p_task AND handler_version = p_version COLLATE "C"
    AND (runtime.task_id IS NULL OR runtime.handler_route = ARRAY[task_type, handler_version] COLLATE "C")
    FOR KEY SHARE;
  IF NOT FOUND THEN RETURN 'stale'; END IF;
  SELECT signal.requested_by, signal.payload, result.status INTO existing
    FROM workhorse.task_update_receipt receipt
    JOIN workhorse.task_signal_inbox signal USING (task_id, position)
    CROSS JOIN workhorse.get_task_update_v1(p_task, p_request) result
    WHERE receipt.task_id = p_task AND receipt.request_id = p_request;
  IF FOUND THEN
    IF existing.requested_by <> p_actor COLLATE "C" OR existing.payload <> p_input
      THEN RETURN 'conflict'; END IF;
    RETURN existing.status;
  END IF;
  IF NOT EXISTS (SELECT FROM workhorse.get_task_state_v1(p_task))
     AND NOT EXISTS (
       SELECT FROM workhorse.task_signal_inbox signal JOIN workhorse.task_state_publication USING (task_id)
        WHERE signal.task_id = p_task AND signal.is_task_update AND signal.mailbox = mailbox_name AND signal.sent_at IS NULL
          AND signal.receive_id = runtime.wait_name AND signal.fence_token = published_fence
     ) THEN RETURN 'unavailable'; END IF;
  IF (SELECT count(*) FROM workhorse.task_update_receipt WHERE task_id = p_task) >= 64 THEN RETURN 'full'; END IF;
  SELECT status INTO admission FROM workhorse.send_inbox_signal_internal_v1(
    p_task, mailbox_name, p_input, p_request::text, p_actor, p_version, true
  );
  IF admission = 'duplicate' THEN RETURN 'conflict'; END IF;
  IF admission <> 'accepted' THEN RETURN admission; END IF;
  INSERT INTO workhorse.task_update_receipt(task_id, request_id, position)
    SELECT p_task, p_request, position FROM workhorse.task_signal_inbox
     WHERE task_id = p_task AND mailbox = mailbox_name AND idempotency_key_hash =
       workhorse.idempotency_key_hash_v1('update:' || p_task::text || ':' || mailbox_name, p_request::text);
  IF NOT FOUND THEN RAISE EXCEPTION 'missing update signal'; END IF;
  IF runtime.state = 'active' AND NOT workhorse.task_update_live_internal_v1(runtime) THEN RAISE SQLSTATE 'WH001'; END IF;
  RETURN 'pending';
EXCEPTION WHEN SQLSTATE 'WH001' THEN
  RETURN 'unavailable';
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.receive_task_update_v1(p_task uuid, p_worker text, p_fence bigint, p_receive text)
RETURNS TABLE (status text, request_id uuid, requested_by text, input jsonb)
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  runtime workhorse.task_runtime := workhorse.lock_task_update_owner_internal_v1(p_task, p_worker, p_fence);
  mailbox_name constant text := 'workhorse.update';
BEGIN
  IF runtime.task_id IS NULL THEN status := 'stale'; RETURN NEXT; RETURN; END IF;
  IF NOT EXISTS (SELECT FROM workhorse.task_state_publication WHERE task_id = p_task AND published_fence = p_fence)
    THEN status := 'unavailable'; RETURN NEXT; RETURN; END IF;
  IF NOT EXISTS (SELECT FROM workhorse.task_signal_inbox WHERE task_id = p_task AND receive_id = p_receive) THEN
    IF EXISTS (
      SELECT FROM workhorse.task_update_receipt receipt JOIN workhorse.task_signal_inbox signal USING (task_id, position)
       WHERE receipt.task_id = p_task AND receipt.decision IS NULL AND signal.receive_id IS NOT NULL
    ) THEN status := 'out_of_order'; RETURN NEXT; RETURN; END IF;
    IF (SELECT count(*) FROM workhorse.task_update_receipt WHERE task_id = p_task AND decision IS NOT NULL) >= 64
      THEN status := 'full'; RETURN NEXT; RETURN; END IF;
  END IF;
  SELECT delivery.status INTO status FROM workhorse.receive_signal_internal_v1(
    p_task, p_worker, p_fence, mailbox_name, p_receive, NULL, true
  ) delivery;
  IF status <> 'delivered' THEN RETURN NEXT; RETURN; END IF;
  SELECT coalesce(receipt.decision, 'delivered'), receipt.request_id, signal.requested_by, signal.payload
    INTO status, request_id, requested_by, input
    FROM workhorse.task_update_receipt receipt JOIN workhorse.task_signal_inbox signal USING (task_id, position)
   WHERE receipt.task_id = p_task
     AND signal.mailbox = mailbox_name AND signal.receive_id = p_receive AND signal.consumed_at IS NOT NULL
     AND NOT EXISTS (SELECT FROM workhorse.task_update_receipt prior WHERE prior.task_id = p_task
                       AND prior.position < receipt.position AND prior.decision IS NULL);
  IF NOT FOUND THEN status := 'conflict';
  ELSIF status = 'delivered' THEN
    UPDATE workhorse.task_update_receipt receipt SET delivered_fence = p_fence
     WHERE receipt.task_id = p_task AND receipt.request_id = receive_task_update_v1.request_id;
  END IF;
  IF NOT workhorse.task_update_live_internal_v1(runtime) THEN RAISE SQLSTATE 'WH001'; END IF;
  RETURN NEXT;
EXCEPTION WHEN SQLSTATE 'WH001' THEN
  RETURN QUERY SELECT 'stale'::text, NULL::uuid, NULL::text, NULL::jsonb;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.acknowledge_task_update_v1(
  p_task uuid, p_worker text, p_fence bigint, p_receive text, p_request uuid,
  p_revision integer, p_decision text, p_state jsonb, p_result jsonb
) RETURNS text LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  runtime workhorse.task_runtime := workhorse.lock_task_update_owner_internal_v1(p_task, p_worker, p_fence);
  existing workhorse.task_update_receipt;
BEGIN
  IF runtime.task_id IS NULL THEN RETURN 'stale'; END IF;
  IF p_revision IS NULL OR p_decision IS NULL OR p_decision NOT IN ('applied', 'rejected')
     OR (p_decision = 'applied') <> (p_state IS NOT NULL) OR octet_length(p_state::text) > 65536
     OR p_result IS NULL OR octet_length(p_result::text) > 65536 THEN RETURN 'invalid'; END IF;
  SELECT receipt.* INTO existing FROM workhorse.task_update_receipt receipt
    JOIN workhorse.task_signal_inbox signal USING (task_id, position)
    WHERE receipt.task_id = p_task AND receipt.request_id = p_request
      AND receipt.delivered_fence = p_fence AND signal.receive_id = p_receive;
  IF NOT FOUND THEN RETURN 'not_delivered'; END IF;
  IF existing.decision IS NOT NULL THEN
    IF existing.decision <> p_decision OR existing.base_revision <> p_revision
       OR existing.new_state IS DISTINCT FROM p_state OR existing.result <> p_result
      THEN RETURN 'conflict'; END IF;
    RETURN existing.decision;
  END IF;
  IF NOT EXISTS (SELECT FROM workhorse.task_state_publication WHERE task_id = p_task
                   AND published_fence = p_fence AND revision = p_revision)
    THEN RETURN 'conflict'; END IF;
  IF p_decision = 'applied' THEN
    UPDATE workhorse.task_state_publication SET state = p_state, revision = revision + 1 WHERE task_id = p_task;
  END IF;
  UPDATE workhorse.task_update_receipt SET decision = p_decision, base_revision = p_revision,
         new_state = p_state, result = p_result WHERE task_id = p_task AND request_id = p_request;
  IF NOT workhorse.task_update_live_internal_v1(runtime) THEN RAISE SQLSTATE 'WH001'; END IF;
  RETURN p_decision;
EXCEPTION WHEN SQLSTATE 'WH001' THEN
  RETURN 'stale';
END;
$$;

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

  IF v_runtime.checkpoint_mode = 'retry' THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'Checkpoint retries do not support permits';
  END IF;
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
      UPDATE workhorse.task_runtime SET checkpoint_mode = 'permit' WHERE task_id = p_task_id;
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
         checkpoint_mode = 'permit', permit_wait_fence = p_fence_token, attempt_timeout_at = NULL,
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

CREATE OR REPLACE FUNCTION workhorse.continue_as_new_v1(
  p_task_id uuid, p_worker_id text, p_fence_token bigint, p_payload jsonb
) RETURNS TABLE (status text, successor_task_id uuid)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_task workhorse.task%ROWTYPE;
  v_line workhorse.task_continuation%ROWTYPE;
  v_now timestamptz;
  v_queue text;
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'Workhorse continuation requires read committed isolation';
  END IF;
  IF p_payload IS NULL THEN
    RAISE EXCEPTION 'continuation requires an explicit JSON payload';
  END IF;
  SELECT task.queue_name INTO v_queue FROM workhorse.task task WHERE task.id = p_task_id;
  PERFORM workhorse.lock_queue_controls_internal_v1(ARRAY[v_queue]);
  SELECT runtime.* INTO v_runtime FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  SELECT line.* INTO v_line FROM workhorse.task_continuation line WHERE line.task_id = p_task_id;
  v_now := clock_timestamp();
  IF v_runtime.task_id IS NULL THEN
    IF v_line.successor_task_id IS NOT NULL AND v_line.fence_token = p_fence_token
       AND v_line.worker_digest = workhorse.sha256_hex_v1(p_worker_id) THEN
      IF v_line.input_digest = workhorse.sha256_hex_v1(p_payload::text) THEN
        RETURN QUERY SELECT 'replayed'::text, v_line.successor_task_id;
      ELSE
        RETURN QUERY SELECT 'conflict'::text, NULL::uuid;
      END IF;
    ELSIF EXISTS (SELECT 1 FROM workhorse.fast_task_runtime WHERE task_id = p_task_id) THEN
      RETURN QUERY SELECT 'unsupported'::text, NULL::uuid;
    ELSE
      RETURN QUERY SELECT 'stale'::text, NULL::uuid;
    END IF;
    RETURN;
  END IF;
  IF v_runtime.expires_at <= v_now OR v_runtime.deadline_at <= v_now
     OR v_runtime.attempt_timeout_at <= v_now OR v_runtime.cancel_requested_at IS NOT NULL THEN
    RETURN QUERY SELECT 'stale'::text, NULL::uuid;
    RETURN;
  END IF;
  SELECT task.* INTO STRICT v_task FROM workhorse.task task WHERE task.id = p_task_id;
  IF v_runtime.checkpoint_mode = 'retry' THEN
    IF EXISTS (SELECT FROM workhorse.task_checkpoint_retry retry LEFT JOIN workhorse.task_checkpoint saved
               USING (task_id, checkpoint_name) WHERE retry.task_id = p_task_id AND saved.task_id IS NULL) THEN
      RETURN QUERY SELECT 'unsupported'::text, NULL::uuid;
      RETURN;
    END IF;
  END IF;
  IF EXISTS (SELECT FROM workhorse.task_signal_inbox WHERE task_id = p_task_id AND is_task_update) THEN
    IF EXISTS (SELECT FROM workhorse.task_update_receipt WHERE task_id = p_task_id AND decision IS NULL) THEN
      RETURN QUERY SELECT 'unsupported'::text, NULL::uuid;
      RETURN;
    END IF;
  END IF;
  IF v_task.compensation_role IS NOT NULL OR v_task.queue_name <> v_queue OR octet_length(v_task.queue_name) > 256 OR octet_length(v_task.task_type) > 256
     OR v_task.contract_version IS NOT NULL OR v_task.result_max_bytes < 4
     OR EXISTS (SELECT 1 FROM workhorse.contract_policy WHERE task_type = v_task.task_type)
     OR EXISTS (SELECT 1 FROM workhorse.task_group_member WHERE task_id = p_task_id)
     OR EXISTS (SELECT 1 FROM workhorse.task_group_callback WHERE task_id = p_task_id)
     OR EXISTS (SELECT 1 FROM workhorse.task_child WHERE parent_task_id = p_task_id OR child_task_id = p_task_id)
     OR EXISTS (SELECT 1 FROM workhorse.pending_child_cancellation WHERE child_task_id = p_task_id)
     OR EXISTS (SELECT 1 FROM workhorse.task_dependency WHERE dependent_task_id = p_task_id OR prerequisite_task_id = p_task_id)
     OR EXISTS (SELECT 1 FROM workhorse.enqueue_idempotency WHERE task_id = p_task_id)
     OR EXISTS (SELECT 1 FROM workhorse.schedule_occurrence WHERE task_id = p_task_id)
     OR EXISTS (SELECT 1 FROM workhorse.task_signal_wait WHERE task_id = p_task_id)
     OR EXISTS (SELECT 1 FROM workhorse.task_signal_inbox
                WHERE task_id = p_task_id AND sent_at IS NOT NULL AND receive_id IS NULL)
     OR EXISTS (SELECT 1 FROM workhorse.task_human_wait WHERE task_id = p_task_id) THEN
    RETURN QUERY SELECT 'unsupported'::text, NULL::uuid;
    RETURN;
  END IF;
  IF v_line.generation >= 100 THEN
    RETURN QUERY SELECT 'limit_exceeded'::text, NULL::uuid;
    RETURN;
  END IF;
  IF octet_length(p_payload::text) > LEAST(v_task.payload_max_bytes, 1048576) THEN
    RETURN QUERY SELECT 'too_large'::text, NULL::uuid;
    RETURN;
  END IF;
  PERFORM workhorse.check_budget_burst_internal_v1(v_task.budget_name, v_task.budget_cost);
  IF NOT workhorse.complete_v1(p_task_id, p_worker_id, p_fence_token, 'null'::jsonb) THEN
    RETURN QUERY SELECT 'stale'::text, NULL::uuid;
    RETURN;
  END IF;
  v_task.id := gen_random_uuid();
  v_task.created_at := clock_timestamp();
  v_task.payload := p_payload;
  INSERT INTO workhorse.task SELECT (v_task).*;
  INSERT INTO workhorse.task_runtime(
    task_id, queue_name, concurrency_key, priority, state, run_at, ready_at, sequence, deadline_at, budget_name, budget_cost,
    handler_route
  ) VALUES (
    v_task.id, v_task.queue_name, v_task.concurrency_key, v_task.priority, 'ready', v_task.created_at,
    v_task.created_at, nextval('workhorse.ready_sequence_seq'), v_task.deadline_at, v_task.budget_name, v_task.budget_cost,
    CASE WHEN v_task.handler_version IS NOT NULL THEN ARRAY[v_task.task_type, v_task.handler_version] END
  );
  INSERT INTO workhorse.task_continuation(
    task_id, root_task_id, generation, predecessor_task_id, successor_task_id, worker_digest, fence_token, input_digest
  ) VALUES (
    p_task_id, COALESCE(v_line.root_task_id, p_task_id), COALESCE(v_line.generation, 0),
    v_line.predecessor_task_id, v_task.id, workhorse.sha256_hex_v1(p_worker_id), p_fence_token,
    workhorse.sha256_hex_v1(p_payload::text)
  ) ON CONFLICT (task_id) DO UPDATE SET
    successor_task_id = EXCLUDED.successor_task_id, worker_digest = EXCLUDED.worker_digest,
    fence_token = EXCLUDED.fence_token, input_digest = EXCLUDED.input_digest
  RETURNING * INTO v_line;
  INSERT INTO workhorse.task_continuation(task_id, root_task_id, generation, predecessor_task_id)
    VALUES (v_task.id, v_line.root_task_id, v_line.generation + 1, p_task_id);
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
  SELECT p_task_id, outcome.current_attempt, 'continued_as_new', jsonb_build_object(
           'successor_task_id', v_task.id, 'root_task_id', v_line.root_task_id, 'generation', v_line.generation
         ), outcome.finished_at
    FROM workhorse.task_outcome outcome WHERE outcome.task_id = p_task_id;
  INSERT INTO workhorse.task_event(task_id, event_type, details) VALUES (
    v_task.id, 'enqueued', jsonb_build_object(
      'state', 'ready', 'priority', v_task.priority, 'run_at', v_task.created_at,
      'deadline_at', v_task.deadline_at, 'execution_timeout_ms', v_task.execution_timeout_ms,
      'predecessor_task_id', p_task_id, 'root_task_id', v_line.root_task_id, 'generation', v_line.generation + 1
    )
  );
  PERFORM pg_notify('workhorse_tasks', v_task.queue_name);
  RETURN QUERY SELECT 'continued'::text, v_task.id;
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
  v_compensation_error jsonb;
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
  IF current_setting('transaction_isolation') IN ('read committed', 'read uncommitted') THEN
    BEGIN
      PERFORM workhorse.dispatch_task_compensations_v1(LEAST(8, GREATEST(1, p_recover_limit)));
    EXCEPTION WHEN OTHERS THEN
      v_compensation_error := jsonb_build_object('code', SQLSTATE, 'message', SQLERRM);
    END;
  END IF;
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
  IF v_compensation_error IS NOT NULL THEN
    v_had_error := true;
    v_phases := jsonb_set(v_phases, '{-1,compensationError}', v_compensation_error);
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
  ELSIF ARRAY(SELECT version FROM workhorse.schema_version) <> ARRAY[143] THEN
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

CREATE OR REPLACE FUNCTION workhorse.send_inbox_signal_internal_v1(
  p_task_id uuid, p_mailbox text, p_payload jsonb, p_idempotency_key text, p_requested_by text,
  p_expected_handler_version text, p_update boolean
) RETURNS TABLE (status text)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_message workhorse.task_signal_inbox%ROWTYPE;
  v_key_hash bytea;
  v_route_matches boolean;
  v_now timestamptz;
  v_deadline timestamptz;
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'Workhorse signal inbox requires read committed isolation';
  END IF;
  IF p_mailbox IS NULL OR char_length(p_mailbox) NOT BETWEEN 1 AND 200 OR p_mailbox <> btrim(p_mailbox) THEN
    RAISE EXCEPTION 'invalid signal mailbox';
  END IF;
  IF p_payload IS NULL OR octet_length(p_payload::text) > 65536 THEN
    RAISE EXCEPTION 'signal payload must be JSON of at most 65536 bytes';
  END IF;
  IF p_idempotency_key IS NULL OR octet_length(p_idempotency_key) NOT BETWEEN 1 AND 512 THEN
    RAISE EXCEPTION 'signal idempotency key must contain between 1 and 512 UTF-8 bytes';
  END IF;
  IF p_requested_by IS NULL OR char_length(p_requested_by) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'signal requested_by must contain between 1 and 200 characters';
  END IF;
  IF p_expected_handler_version IS NULL OR octet_length(p_expected_handler_version) NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'expected handler version must contain between 1 and 256 UTF-8 bytes';
  END IF;

  SELECT * INTO v_runtime FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id FOR UPDATE;
  SELECT task.deadline_at, task.handler_version = p_expected_handler_version COLLATE "C"
         AND v_runtime.handler_route IS NOT DISTINCT FROM ARRAY[task.task_type, task.handler_version] COLLATE "C"
    INTO v_deadline, v_route_matches FROM workhorse.task task
   WHERE task.id = p_task_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN QUERY VALUES ('not_found'::text);
    RETURN;
  END IF;
  IF v_route_matches IS NOT TRUE
     OR v_runtime.deadline_at <= clock_timestamp() OR EXISTS (
       SELECT FROM workhorse.task_signal_wait legacy
        WHERE NOT p_update AND legacy.task_id = p_task_id AND legacy.signal_name = p_mailbox
     ) THEN
    RETURN QUERY VALUES ('stale'::text);
    RETURN;
  END IF;
  v_key_hash := workhorse.idempotency_key_hash_v1(CASE WHEN p_update THEN 'update:' ELSE 'inbox:' END || p_task_id::text || ':' || p_mailbox, p_idempotency_key);
  SELECT * INTO v_message FROM workhorse.task_signal_inbox stored
   WHERE stored.task_id = p_task_id AND stored.mailbox = p_mailbox AND stored.is_task_update = p_update
     AND stored.idempotency_key_hash = v_key_hash;
  IF FOUND THEN
    RETURN QUERY SELECT CASE WHEN v_message.payload = p_payload AND v_message.requested_by = p_requested_by
                             THEN 'duplicate' ELSE 'conflict' END;
    RETURN;
  END IF;

  SELECT * INTO v_message FROM workhorse.task_signal_inbox stored
   WHERE stored.task_id = p_task_id AND stored.mailbox = p_mailbox AND stored.is_task_update = p_update AND stored.sent_at IS NULL;
  v_now := clock_timestamp();
  IF v_runtime.cancel_requested_at IS NOT NULL OR v_runtime.deadline_at <= v_now THEN
    RETURN QUERY VALUES ('stale'::text);
    RETURN;
  END IF;
  IF v_message.receive_id IS NOT NULL THEN
    IF v_runtime.state <> 'scheduled' OR v_runtime.wait_name IS DISTINCT FROM v_message.receive_id
       OR v_runtime.current_attempt <> v_message.attempt THEN
      RETURN QUERY VALUES ('stale'::text);
      RETURN;
    END IF;
    UPDATE workhorse.task_signal_inbox stored
       SET idempotency_key_hash = v_key_hash, payload = p_payload, requested_by = p_requested_by,
           sent_at = v_now, consumed_at = v_now
     WHERE stored.task_id = p_task_id AND stored.position = v_message.position;
    UPDATE workhorse.task_runtime runtime
       SET state = 'ready', run_at = v_now, ready_at = v_now,
           sequence = nextval('workhorse.ready_sequence_seq'), wait_name = NULL,
           deadline_at = v_deadline, updated_at = v_now
     WHERE runtime.task_id = p_task_id;
    PERFORM pg_notify('workhorse_tasks', v_runtime.queue_name);
  ELSE
    IF (SELECT count(*) FROM workhorse.task_signal_inbox stored WHERE stored.task_id = p_task_id) >= 1000 THEN
      RETURN QUERY VALUES ('limit_exceeded'::text);
      RETURN;
    END IF;
    INSERT INTO workhorse.task_signal_inbox(task_id, mailbox, is_task_update, idempotency_key_hash, payload, requested_by, sent_at)
      VALUES (p_task_id, p_mailbox, p_update, v_key_hash, p_payload, p_requested_by, v_now);
    UPDATE workhorse.task_runtime SET updated_at = v_now WHERE task_id = p_task_id;
  END IF;
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
    VALUES (p_task_id, CASE WHEN v_runtime.attempt_started_at IS NOT NULL
                              OR v_runtime.child_wait_attempt = v_runtime.current_attempt
                            THEN v_runtime.current_attempt END,
            'signal_received',
            jsonb_build_object('mode', 'inbox', 'name', p_mailbox, 'requested_by', p_requested_by,
              'receive_id', v_message.receive_id, 'idempotency_key_digest', left(encode(v_key_hash, 'hex'), 12)), v_now);
  RETURN QUERY VALUES ('accepted'::text);
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.send_inbox_signal_v1(
  p_task_id uuid, p_mailbox text, p_payload jsonb, p_idempotency_key text, p_requested_by text,
  p_expected_handler_version text
) RETURNS TABLE (status text)
LANGUAGE sql
AS $$
  SELECT * FROM workhorse.send_inbox_signal_internal_v1(
    p_task_id, p_mailbox, p_payload, p_idempotency_key, p_requested_by, p_expected_handler_version, false
  );
$$;

CREATE OR REPLACE FUNCTION workhorse.receive_signal_internal_v1(
  p_task_id uuid, p_worker_id text, p_fence_token bigint, p_mailbox text,
  p_receive_id text, p_timeout_ms bigint, p_update boolean
) RETURNS TABLE (status text, payload jsonb)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_message workhorse.task_signal_inbox%ROWTYPE;
  v_pinned boolean;
  v_now timestamptz;
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'Workhorse signal inbox requires read committed isolation';
  END IF;
  IF p_mailbox IS NULL OR char_length(p_mailbox) NOT BETWEEN 1 AND 200 OR p_mailbox <> btrim(p_mailbox) THEN
    RAISE EXCEPTION 'invalid signal mailbox';
  END IF;
  IF p_receive_id IS NULL OR char_length(p_receive_id) NOT BETWEEN 1 AND 200 OR p_receive_id <> btrim(p_receive_id) THEN
    RAISE EXCEPTION 'invalid signal receive id';
  END IF;
  IF p_worker_id IS NULL OR p_worker_id = '' THEN
    RAISE EXCEPTION 'worker_id must not be empty';
  END IF;
  IF p_timeout_ms NOT BETWEEN 1 AND 604800000 THEN
    RAISE EXCEPTION 'signal timeout_ms must be between 1 and 604800000';
  END IF;

  SELECT * INTO v_runtime FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id FOR UPDATE;
  SELECT task.handler_version IS NOT NULL
         AND v_runtime.handler_route IS NOT DISTINCT FROM ARRAY[task.task_type, task.handler_version] COLLATE "C"
    INTO v_pinned FROM workhorse.task task
   WHERE task.id = p_task_id FOR KEY SHARE;
  SELECT * INTO v_message FROM workhorse.task_signal_inbox stored
   WHERE stored.task_id = p_task_id AND stored.receive_id = p_receive_id;
  v_now := clock_timestamp();
  IF v_runtime.state = 'scheduled' AND v_runtime.wait_name = p_receive_id
     AND v_pinned
     AND v_runtime.deadline_at > v_now AND v_message.sent_at IS NULL
     AND v_message.worker_id = p_worker_id AND v_message.fence_token = p_fence_token THEN
    RETURN QUERY SELECT CASE WHEN v_message.mailbox = p_mailbox AND v_message.is_task_update = p_update THEN 'already_waiting' ELSE 'conflict' END, NULL::jsonb;
    RETURN;
  END IF;
  IF v_runtime.state IS DISTINCT FROM 'active' OR v_runtime.worker_id IS DISTINCT FROM p_worker_id
     OR v_runtime.fence_token IS DISTINCT FROM p_fence_token OR v_runtime.cancel_requested_at IS NOT NULL
     OR v_runtime.expires_at <= v_now OR v_runtime.deadline_at <= v_now OR v_runtime.attempt_timeout_at <= v_now THEN
    RETURN QUERY VALUES ('stale'::text, NULL::jsonb);
    RETURN;
  END IF;
  IF v_pinned IS NOT TRUE
     OR EXISTS (SELECT FROM workhorse.task_signal_wait legacy
                 WHERE NOT p_update AND legacy.task_id = p_task_id AND legacy.signal_name = p_mailbox) THEN
    RETURN QUERY VALUES ('conflict'::text, NULL::jsonb);
    RETURN;
  END IF;
  IF v_message.receive_id IS NOT NULL THEN
    IF v_message.mailbox <> p_mailbox OR v_message.is_task_update <> p_update THEN
      RETURN QUERY VALUES ('conflict'::text, NULL::jsonb);
    ELSIF v_message.sent_at IS NULL THEN
      RETURN QUERY VALUES ('stale'::text, NULL::jsonb);
    ELSE
      INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
        VALUES (p_task_id, v_runtime.current_attempt, 'signal_replayed',
                jsonb_build_object('mode', 'inbox', 'name', p_mailbox, 'receive_id', p_receive_id), v_now);
      RETURN QUERY VALUES ('delivered'::text, v_message.payload);
    END IF;
    RETURN;
  END IF;

  SELECT * INTO v_message FROM workhorse.task_signal_inbox stored
   WHERE stored.task_id = p_task_id AND stored.mailbox = p_mailbox AND stored.is_task_update = p_update AND stored.receive_id IS NULL
   ORDER BY stored.position LIMIT 1;
  IF FOUND THEN
    UPDATE workhorse.task_signal_inbox stored SET receive_id = p_receive_id, consumed_at = v_now
     WHERE stored.task_id = p_task_id AND stored.position = v_message.position;
    RETURN QUERY VALUES ('delivered'::text, v_message.payload);
    RETURN;
  END IF;
  IF (SELECT count(*) FROM workhorse.task_signal_inbox stored WHERE stored.task_id = p_task_id) >= 1000 THEN
    RETURN QUERY VALUES ('limit_exceeded'::text, NULL::jsonb);
    RETURN;
  END IF;
  UPDATE workhorse.task_runtime runtime
     SET state = 'scheduled', run_at = '9999-12-31 00:00:00+00'::timestamptz,
         fence_token = 0, ready_at = NULL, sequence = NULL, worker_id = NULL,
         acquired_at = NULL, heartbeat_at = NULL, expires_at = NULL,
         wait_name = p_receive_id,
         execution_used_ms = LEAST(31536000000, runtime.execution_used_ms +
           GREATEST(0, floor(extract(epoch FROM v_now - runtime.acquired_at) * 1000)::bigint)),
         attempt_timeout_at = NULL, deadline_at = LEAST(runtime.deadline_at,
           v_now + COALESCE(p_timeout_ms, 604800000) * interval '1 millisecond'),
         error = NULL, updated_at = v_now
   WHERE runtime.task_id = p_task_id;
  INSERT INTO workhorse.task_signal_inbox(
    task_id, mailbox, is_task_update, receive_id, waiting_at, attempt, worker_id, fence_token, claimed_at
  ) VALUES (
    p_task_id, p_mailbox, p_update, p_receive_id, v_now, v_runtime.current_attempt, p_worker_id, p_fence_token, v_runtime.acquired_at
  );
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
    VALUES (p_task_id, v_runtime.current_attempt, 'signal_waiting',
            jsonb_build_object('mode', 'inbox', 'name', p_mailbox, 'receive_id', p_receive_id), v_now);
  RETURN QUERY VALUES ('waiting'::text, NULL::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.receive_signal_v1(
  p_task_id uuid, p_worker_id text, p_fence_token bigint, p_mailbox text,
  p_receive_id text, p_timeout_ms bigint DEFAULT NULL
) RETURNS TABLE (status text, payload jsonb)
LANGUAGE sql
AS $$
  SELECT * FROM workhorse.receive_signal_internal_v1(
    p_task_id, p_worker_id, p_fence_token, p_mailbox, p_receive_id, p_timeout_ms, false
  );
$$;

CREATE OR REPLACE FUNCTION workhorse.wait_for_signal_v1(
  p_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_signal_name text,
  p_timeout_ms bigint DEFAULT NULL
) RETURNS TABLE (status text, payload jsonb)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_wait workhorse.task_signal_wait%ROWTYPE;
  v_wait_exists boolean;
  v_now timestamptz;
  v_timeout_at timestamptz;
BEGIN
  IF p_signal_name IS NULL OR p_signal_name = '' OR char_length(p_signal_name) > 200 THEN
    RAISE EXCEPTION 'signal_name must contain between 1 and 200 characters';
  END IF;
  IF p_signal_name <> btrim(p_signal_name) THEN
    RAISE EXCEPTION 'signal_name must not have leading or trailing whitespace';
  END IF;
  IF p_worker_id IS NULL OR p_worker_id = '' THEN
    RAISE EXCEPTION 'worker_id must not be empty';
  END IF;
  IF p_timeout_ms IS NOT NULL AND p_timeout_ms NOT BETWEEN 1 AND 604800000 THEN
    RAISE EXCEPTION 'signal timeout_ms must be between 1 and 604800000';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    'workhorse:signal:' || p_task_id::text || ':' || p_signal_name, 0
  ));
  SELECT * INTO v_wait
    FROM workhorse.task_signal_wait stored
   WHERE stored.task_id = p_task_id AND stored.signal_name = p_signal_name;
  v_wait_exists := FOUND;
  IF v_wait_exists AND v_wait.delivered_at IS NULL THEN
    IF v_wait.worker_id IS DISTINCT FROM p_worker_id
       OR v_wait.fence_token IS DISTINCT FROM p_fence_token THEN
      RETURN QUERY VALUES ('stale'::text, NULL::jsonb);
      RETURN;
    END IF;
    RETURN QUERY VALUES ('already_waiting'::text, NULL::jsonb);
    RETURN;
  END IF;

  SELECT * INTO v_runtime
    FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id
     AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id
     AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  v_now := clock_timestamp();
  IF NOT FOUND OR v_runtime.expires_at <= v_now
     OR (v_runtime.deadline_at IS NOT NULL AND v_runtime.deadline_at <= v_now)
     OR (v_runtime.attempt_timeout_at IS NOT NULL AND v_runtime.attempt_timeout_at <= v_now)
     OR v_runtime.cancel_requested_at IS NOT NULL THEN
    RETURN QUERY VALUES ('stale'::text, NULL::jsonb);
    RETURN;
  END IF;
  v_timeout_at := LEAST(
    COALESCE(v_runtime.deadline_at, 'infinity'::timestamptz),
    v_now + COALESCE(p_timeout_ms, 604800000) * interval '1 millisecond'
  );

  IF v_wait_exists THEN
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
      VALUES (
        p_task_id, v_runtime.current_attempt, 'signal_replayed',
        jsonb_build_object('name', p_signal_name, 'delivered_at', v_wait.delivered_at)
      );
    RETURN QUERY VALUES ('delivered'::text, v_wait.payload);
    RETURN;
  END IF;

  IF EXISTS (SELECT FROM workhorse.task_signal_inbox inbox
              WHERE inbox.task_id = p_task_id AND NOT inbox.is_task_update AND inbox.mailbox = p_signal_name) THEN
    RETURN QUERY VALUES ('already_waiting'::text, NULL::jsonb);
    RETURN;
  END IF;
  IF (SELECT count(*) FROM workhorse.task_signal_wait stored WHERE stored.task_id = p_task_id) >= 1000 THEN
    RETURN QUERY VALUES ('limit_exceeded'::text, NULL::jsonb);
    RETURN;
  END IF;

  INSERT INTO workhorse.task_signal_wait(
    task_id, signal_name, attempt, fence_token, worker_id, claimed_at, timeout_at
  ) VALUES (
    p_task_id, p_signal_name, v_runtime.current_attempt, p_fence_token,
    p_worker_id, v_runtime.acquired_at, v_timeout_at
  );

  UPDATE workhorse.task_runtime runtime
     SET state = 'scheduled', run_at = '9999-12-31 00:00:00+00'::timestamptz,
         fence_token = 0, ready_at = NULL, sequence = NULL, worker_id = NULL,
         acquired_at = NULL, heartbeat_at = NULL, expires_at = NULL,
         wait_name = p_signal_name,
         execution_used_ms = LEAST(
           31536000000,
           runtime.execution_used_ms + GREATEST(
             0, floor(extract(epoch FROM v_now - runtime.acquired_at) * 1000)::bigint
           )
         ),
         attempt_timeout_at = NULL, deadline_at = v_timeout_at,
         error = NULL, updated_at = clock_timestamp()
   WHERE runtime.task_id = p_task_id
     AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id
     AND runtime.fence_token = p_fence_token
     AND runtime.expires_at > clock_timestamp()
     AND (runtime.deadline_at IS NULL OR runtime.deadline_at > clock_timestamp())
     AND (runtime.attempt_timeout_at IS NULL OR runtime.attempt_timeout_at > clock_timestamp());
  IF NOT FOUND THEN
    DELETE FROM workhorse.task_signal_wait stored
     WHERE stored.task_id = p_task_id AND stored.signal_name = p_signal_name;
    RETURN QUERY VALUES ('stale'::text, NULL::jsonb);
    RETURN;
  END IF;

  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
    VALUES (
      p_task_id, v_runtime.current_attempt, 'signal_waiting',
      jsonb_build_object('name', p_signal_name, 'fence_token', p_fence_token::text)
    );
  RETURN QUERY VALUES ('waiting'::text, NULL::jsonb);
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.save_checkpoint_v2(
  p_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_checkpoint_name text,
  p_checkpoint_value jsonb,
  p_input_fingerprint text
) RETURNS TABLE (
  status text,
  checkpoint_value jsonb,
  attempt integer,
  fence_token bigint,
  worker_id text,
  created_at timestamptz,
  input_fingerprint text
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_checkpoint workhorse.task_checkpoint%ROWTYPE;
BEGIN
  IF p_checkpoint_name IS NULL OR p_checkpoint_name = '' OR char_length(p_checkpoint_name) > 200 THEN
    RAISE EXCEPTION 'checkpoint_name must contain between 1 and 200 characters';
  END IF;
  IF p_checkpoint_value IS NULL THEN
    RAISE EXCEPTION 'checkpoint_value must be JSON, including JSON null when appropriate';
  END IF;
  IF octet_length(p_checkpoint_value::text) > 1048576 THEN
    RAISE EXCEPTION 'checkpoint_value must be at most 1048576 bytes';
  END IF;
  IF p_input_fingerprint IS NOT NULL AND p_input_fingerprint !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'input_fingerprint must be 64 lowercase hexadecimal characters';
  END IF;

  SELECT * INTO v_runtime
    FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id
     AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id
     AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  -- Recheck expiry after acquiring the row lock. A pre-lock predicate can become stale while this
  -- transaction waits behind another lifecycle operation that does not modify the runtime row.
  IF NOT FOUND OR v_runtime.expires_at <= clock_timestamp()
     OR (v_runtime.deadline_at IS NOT NULL AND v_runtime.deadline_at <= clock_timestamp())
     OR (v_runtime.attempt_timeout_at IS NOT NULL
       AND v_runtime.attempt_timeout_at <= clock_timestamp())
     OR v_runtime.cancel_requested_at IS NOT NULL THEN
    RETURN QUERY VALUES (
      'stale'::text, NULL::jsonb, NULL::integer, NULL::bigint, NULL::text, NULL::timestamptz,
      NULL::text
    );
    RETURN;
  END IF;

  SELECT * INTO v_checkpoint
    FROM workhorse.task_checkpoint checkpoint
   WHERE checkpoint.task_id = p_task_id AND checkpoint.checkpoint_name = p_checkpoint_name;
  IF FOUND THEN
    RETURN QUERY VALUES (
      CASE
        WHEN p_input_fingerprint IS NOT NULL AND v_checkpoint.input_fingerprint IS NOT NULL
             AND v_checkpoint.input_fingerprint <> p_input_fingerprint
          THEN 'input_conflict'::text
        WHEN v_checkpoint.checkpoint_value IS NOT DISTINCT FROM p_checkpoint_value
          THEN 'existing'::text
        ELSE 'conflict'::text
      END,
      v_checkpoint.checkpoint_value,
      v_checkpoint.attempt,
      v_checkpoint.fence_token,
      v_checkpoint.worker_id,
      v_checkpoint.created_at,
      v_checkpoint.input_fingerprint
    );
    RETURN;
  END IF;

  IF v_runtime.checkpoint_mode = 'retry' THEN
    IF EXISTS (SELECT FROM workhorse.task_checkpoint_retry retry
                WHERE retry.task_id = p_task_id AND retry.checkpoint_name = p_checkpoint_name
                  AND (retry.input_fingerprint IS DISTINCT FROM p_input_fingerprint
                       OR retry.fence_token <> p_fence_token)) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Checkpoint does not match the registered operation';
    END IF;
  END IF;
  IF EXISTS (SELECT FROM workhorse.task WHERE id = p_task_id AND compensation_role = 'source') THEN
    IF EXISTS (SELECT FROM workhorse.task_compensation registered
                WHERE registered.task_id = p_task_id AND registered.checkpoint_name = p_checkpoint_name
                  AND registered.input_fingerprint IS DISTINCT FROM p_input_fingerprint) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Checkpoint does not match the registered operation';
    END IF;
  END IF;

  INSERT INTO workhorse.task_checkpoint(
    task_id, checkpoint_name, checkpoint_value, attempt, fence_token, worker_id, input_fingerprint
  ) VALUES (
    p_task_id, p_checkpoint_name, p_checkpoint_value, v_runtime.current_attempt,
    p_fence_token, p_worker_id, p_input_fingerprint
  )
  RETURNING * INTO v_checkpoint;
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
    VALUES (
      p_task_id,
      v_runtime.current_attempt,
      'checkpoint_saved',
      jsonb_build_object('name', p_checkpoint_name, 'fence_token', p_fence_token::text)
    );

  RETURN QUERY VALUES (
    'saved'::text,
    v_checkpoint.checkpoint_value,
    v_checkpoint.attempt,
    v_checkpoint.fence_token,
    v_checkpoint.worker_id,
    v_checkpoint.created_at,
    v_checkpoint.input_fingerprint
  );
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.save_checkpoint_v3(
  p_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_checkpoint_name text,
  p_checkpoint_value jsonb,
  p_input_fingerprint text
) RETURNS TABLE (
  status text,
  checkpoint_value jsonb,
  attempt integer,
  fence_token bigint,
  worker_id text,
  created_at timestamptz,
  input_fingerprint text,
  value_bytes integer,
  max_bytes integer
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_checkpoint workhorse.task_checkpoint%ROWTYPE;
  v_value_bytes integer;
  v_max_bytes constant integer := 1048576;
BEGIN
  IF p_checkpoint_name IS NULL OR p_checkpoint_name = '' OR char_length(p_checkpoint_name) > 200 THEN
    RAISE EXCEPTION 'checkpoint_name must contain between 1 and 200 characters';
  END IF;
  IF p_checkpoint_value IS NULL THEN
    RAISE EXCEPTION 'checkpoint_value must be JSON, including JSON null when appropriate';
  END IF;
  IF p_input_fingerprint IS NOT NULL AND p_input_fingerprint !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'input_fingerprint must be 64 lowercase hexadecimal characters';
  END IF;
  v_value_bytes := octet_length(p_checkpoint_value::text);

  SELECT * INTO v_runtime
    FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_task_id
     AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id
     AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  -- Recheck expiry after acquiring the row lock. A pre-lock predicate can become stale while this
  -- transaction waits behind another lifecycle operation that does not modify the runtime row.
  IF NOT FOUND OR v_runtime.expires_at <= clock_timestamp()
     OR (v_runtime.deadline_at IS NOT NULL AND v_runtime.deadline_at <= clock_timestamp())
     OR (v_runtime.attempt_timeout_at IS NOT NULL
       AND v_runtime.attempt_timeout_at <= clock_timestamp())
     OR v_runtime.cancel_requested_at IS NOT NULL THEN
    RETURN QUERY VALUES (
      'stale'::text, NULL::jsonb, NULL::integer, NULL::bigint, NULL::text, NULL::timestamptz,
      NULL::text, NULL::integer, NULL::integer
    );
    RETURN;
  END IF;

  SELECT * INTO v_checkpoint
    FROM workhorse.task_checkpoint checkpoint
   WHERE checkpoint.task_id = p_task_id AND checkpoint.checkpoint_name = p_checkpoint_name;
  IF FOUND THEN
    RETURN QUERY VALUES (
      CASE
        WHEN p_input_fingerprint IS NOT NULL AND v_checkpoint.input_fingerprint IS NOT NULL
             AND v_checkpoint.input_fingerprint <> p_input_fingerprint
          THEN 'input_conflict'::text
        WHEN v_checkpoint.checkpoint_value IS NOT DISTINCT FROM p_checkpoint_value
          THEN 'existing'::text
        ELSE 'conflict'::text
      END,
      v_checkpoint.checkpoint_value,
      v_checkpoint.attempt,
      v_checkpoint.fence_token,
      v_checkpoint.worker_id,
      v_checkpoint.created_at,
      v_checkpoint.input_fingerprint,
      NULL::integer,
      NULL::integer
    );
    RETURN;
  END IF;

  IF v_value_bytes > v_max_bytes THEN
    RETURN QUERY VALUES (
      'value_too_large'::text, NULL::jsonb, NULL::integer, NULL::bigint, NULL::text,
      NULL::timestamptz, NULL::text, v_value_bytes, v_max_bytes
    );
    RETURN;
  END IF;

  IF v_runtime.checkpoint_mode = 'retry' THEN
    IF EXISTS (SELECT FROM workhorse.task_checkpoint_retry retry
                WHERE retry.task_id = p_task_id AND retry.checkpoint_name = p_checkpoint_name
                  AND (retry.input_fingerprint IS DISTINCT FROM p_input_fingerprint
                       OR retry.fence_token <> p_fence_token)) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Checkpoint does not match the registered operation';
    END IF;
  END IF;
  IF EXISTS (SELECT FROM workhorse.task WHERE id = p_task_id AND compensation_role = 'source') THEN
    IF EXISTS (SELECT FROM workhorse.task_compensation registered
                WHERE registered.task_id = p_task_id AND registered.checkpoint_name = p_checkpoint_name
                  AND registered.input_fingerprint IS DISTINCT FROM p_input_fingerprint) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Checkpoint does not match the registered operation';
    END IF;
  END IF;

  INSERT INTO workhorse.task_checkpoint(
    task_id, checkpoint_name, checkpoint_value, attempt, fence_token, worker_id, input_fingerprint
  ) VALUES (
    p_task_id, p_checkpoint_name, p_checkpoint_value, v_runtime.current_attempt,
    p_fence_token, p_worker_id, p_input_fingerprint
  )
  RETURNING * INTO v_checkpoint;
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
    VALUES (
      p_task_id,
      v_runtime.current_attempt,
      'checkpoint_saved',
      jsonb_build_object('name', p_checkpoint_name, 'fence_token', p_fence_token::text)
    );

  RETURN QUERY VALUES (
    'saved'::text,
    v_checkpoint.checkpoint_value,
    v_checkpoint.attempt,
    v_checkpoint.fence_token,
    v_checkpoint.worker_id,
    v_checkpoint.created_at,
    v_checkpoint.input_fingerprint,
    NULL::integer,
    NULL::integer
  );
END;
$$;
