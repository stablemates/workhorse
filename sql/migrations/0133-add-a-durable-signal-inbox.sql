-- workhorse-migration: {"kind":"additive"}

ALTER TABLE workhorse.task_runtime ADD COLUMN child_wait_attempt integer;

CREATE OR REPLACE FUNCTION workhorse.record_child_wait_attempt_internal_v1()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.child_wait_attempt := NEW.current_attempt;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER task_runtime_record_child_wait_attempt
  BEFORE UPDATE OF state ON workhorse.task_runtime
  FOR EACH ROW WHEN (OLD.state = 'active' AND NEW.state = 'blocked'
                     AND NEW.handler_route IS NOT NULL AND NEW.current_attempt = OLD.current_attempt)
  EXECUTE FUNCTION workhorse.record_child_wait_attempt_internal_v1();

CREATE TABLE IF NOT EXISTS workhorse.task_signal_inbox (
  task_id uuid NOT NULL REFERENCES workhorse.task(id) ON DELETE CASCADE,
  position bigint GENERATED ALWAYS AS IDENTITY,
  mailbox text NOT NULL CHECK (char_length(mailbox) BETWEEN 1 AND 200 AND mailbox = btrim(mailbox)),
  idempotency_key_hash bytea CHECK (octet_length(idempotency_key_hash) = 32),
  payload jsonb CHECK (octet_length(payload::text) <= 65536),
  requested_by text CHECK (char_length(requested_by) BETWEEN 1 AND 200),
  sent_at timestamptz,
  receive_id text CHECK (char_length(receive_id) BETWEEN 1 AND 200 AND receive_id = btrim(receive_id)),
  consumed_at timestamptz,
  waiting_at timestamptz,
  attempt integer CHECK (attempt >= 1),
  worker_id text CHECK (worker_id <> ''),
  fence_token bigint CHECK (fence_token > 0),
  claimed_at timestamptz,
  PRIMARY KEY (task_id, position),
  UNIQUE (task_id, mailbox, idempotency_key_hash),
  UNIQUE (task_id, receive_id),
  CHECK (num_nonnulls(idempotency_key_hash, payload, requested_by, sent_at) IN (0, 4)),
  CHECK (num_nonnulls(waiting_at, attempt, worker_id, fence_token, claimed_at) IN (0, 5)),
  CHECK (sent_at IS NOT NULL OR waiting_at IS NOT NULL),
  CHECK (waiting_at IS NULL OR receive_id IS NOT NULL),
  CHECK ((consumed_at IS NOT NULL) = (receive_id IS NOT NULL AND sent_at IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS task_signal_inbox_pending_idx
  ON workhorse.task_signal_inbox(task_id) WHERE sent_at IS NULL;

CREATE INDEX IF NOT EXISTS task_signal_inbox_fifo_idx
  ON workhorse.task_signal_inbox(task_id, mailbox, position) WHERE receive_id IS NULL;

CREATE INDEX IF NOT EXISTS task_signal_inbox_waiting_idx
  ON workhorse.task_signal_inbox(waiting_at, task_id, receive_id) WHERE sent_at IS NULL;

CREATE OR REPLACE VIEW workhorse.pending_signal_internal_v1 AS
  SELECT task_id, signal_name, attempt, created_at FROM workhorse.task_signal_wait
   WHERE delivered_at IS NULL
  UNION ALL
  SELECT task_id, receive_id, attempt, waiting_at FROM workhorse.task_signal_inbox
   WHERE sent_at IS NULL;

CREATE OR REPLACE FUNCTION workhorse.non_inbox_wait_name_internal_v1(p_task_id uuid, p_wait_name text)
RETURNS text
LANGUAGE sql STABLE STRICT
AS $$
  SELECT p_wait_name WHERE NOT EXISTS (
    SELECT FROM workhorse.task_signal_inbox inbox
     WHERE inbox.task_id = p_task_id AND inbox.sent_at IS NULL AND inbox.receive_id = p_wait_name
  );
$$;

CREATE OR REPLACE VIEW workhorse.dashboard_task_runtime_v1 AS
  SELECT task_id, queue_name, state, current_attempt, fence_token, run_at, ready_at, worker_id,
         acquired_at, heartbeat_at, expires_at, attempt_timeout_at,
         workhorse.non_inbox_wait_name_internal_v1(task_id, wait_name) AS wait_name, attempt_started_at,
         cancel_requested_at, cancel_requested_by, cancel_reason, error, updated_at, priority
    FROM workhorse.task_runtime
  UNION ALL
  -- A delayed fast-tier row is ready with a future run time. The dashboard shows it as scheduled,
  -- the state a full-tier task has in that position. A fast-tier row keeps no heartbeat time; a
  -- heartbeat only moves its expiry.
  SELECT task_id, queue_name,
         CASE WHEN state = 'ready' AND run_at > statement_timestamp() THEN 'scheduled' ELSE state END,
         attempt, fence_token, run_at,
         CASE WHEN state = 'ready' AND run_at <= statement_timestamp() THEN run_at END,
         worker_id, claimed_at, NULL::timestamptz, expires_at, attempt_timeout_at, NULL::text,
         claimed_at, cancel_requested_at, cancel_requested_by, cancel_reason,
         errors -> -1 -> 'error', COALESCE(claimed_at, run_at), priority
    FROM workhorse.fast_task_runtime;

CREATE OR REPLACE FUNCTION workhorse.send_inbox_signal_v1(
  p_task_id uuid, p_mailbox text, p_payload jsonb, p_idempotency_key text, p_requested_by text,
  p_expected_handler_version text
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
        WHERE legacy.task_id = p_task_id AND legacy.signal_name = p_mailbox
     ) THEN
    RETURN QUERY VALUES ('stale'::text);
    RETURN;
  END IF;
  v_key_hash := workhorse.idempotency_key_hash_v1('inbox:' || p_task_id::text || ':' || p_mailbox, p_idempotency_key);
  SELECT * INTO v_message FROM workhorse.task_signal_inbox stored
   WHERE stored.task_id = p_task_id AND stored.mailbox = p_mailbox
     AND stored.idempotency_key_hash = v_key_hash;
  IF FOUND THEN
    RETURN QUERY SELECT CASE WHEN v_message.payload = p_payload AND v_message.requested_by = p_requested_by
                             THEN 'duplicate' ELSE 'conflict' END;
    RETURN;
  END IF;

  SELECT * INTO v_message FROM workhorse.task_signal_inbox stored
   WHERE stored.task_id = p_task_id AND stored.mailbox = p_mailbox AND stored.sent_at IS NULL;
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
    INSERT INTO workhorse.task_signal_inbox(task_id, mailbox, idempotency_key_hash, payload, requested_by, sent_at)
      VALUES (p_task_id, p_mailbox, v_key_hash, p_payload, p_requested_by, v_now);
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

CREATE OR REPLACE FUNCTION workhorse.receive_signal_v1(
  p_task_id uuid, p_worker_id text, p_fence_token bigint, p_mailbox text,
  p_receive_id text, p_timeout_ms bigint DEFAULT NULL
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
    RETURN QUERY SELECT CASE WHEN v_message.mailbox = p_mailbox THEN 'already_waiting' ELSE 'conflict' END, NULL::jsonb;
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
                 WHERE legacy.task_id = p_task_id AND legacy.signal_name = p_mailbox) THEN
    RETURN QUERY VALUES ('conflict'::text, NULL::jsonb);
    RETURN;
  END IF;
  IF v_message.receive_id IS NOT NULL THEN
    IF v_message.mailbox <> p_mailbox THEN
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
   WHERE stored.task_id = p_task_id AND stored.mailbox = p_mailbox AND stored.receive_id IS NULL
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
    task_id, mailbox, receive_id, waiting_at, attempt, worker_id, fence_token, claimed_at
  ) VALUES (
    p_task_id, p_mailbox, p_receive_id, v_now, v_runtime.current_attempt, p_worker_id, p_fence_token, v_runtime.acquired_at
  );
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details, occurred_at)
    VALUES (p_task_id, v_runtime.current_attempt, 'signal_waiting',
            jsonb_build_object('mode', 'inbox', 'name', p_mailbox, 'receive_id', p_receive_id), v_now);
  RETURN QUERY VALUES ('waiting'::text, NULL::jsonb);
END;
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
              WHERE inbox.task_id = p_task_id AND inbox.mailbox = p_signal_name) THEN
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
    SELECT inbox.worker_id, inbox.fence_token, inbox.claimed_at, inbox.waiting_at,
           inbox.receive_id, false
      FROM workhorse.task_signal_inbox inbox WHERE inbox.task_id = p_task_id AND inbox.attempt = p_attempt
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
              SELECT task_id, state, run_at, ready_at,
                     workhorse.non_inbox_wait_name_internal_v1(task_id, wait_name) AS wait_name,
                     expires_at, deadline_at, attempt_timeout_at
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
              FROM workhorse.pending_signal_internal_v1 signal
              JOIN workhorse.task_runtime runtime
                ON runtime.task_id = signal.task_id
               AND runtime.state = 'scheduled'
               AND runtime.wait_name = signal.signal_name
               AND runtime.current_attempt = signal.attempt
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
              FROM workhorse.pending_signal_internal_v1 signal
              JOIN workhorse.task_runtime runtime
                ON runtime.task_id = signal.task_id
               AND runtime.state = 'scheduled'
               AND runtime.wait_name = signal.signal_name
               AND runtime.current_attempt = signal.attempt
             WHERE runtime.deadline_at <= v_now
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
