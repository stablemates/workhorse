-- workhorse-migration: {"kind":"additive"}

CREATE TABLE IF NOT EXISTS workhorse.task_continuation (
  task_id uuid PRIMARY KEY REFERENCES workhorse.task(id) ON DELETE CASCADE,
  root_task_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation BETWEEN 0 AND 100),
  predecessor_task_id uuid,
  successor_task_id uuid,
  worker_digest text,
  fence_token bigint,
  input_digest text,
  CHECK ((generation = 0) = (predecessor_task_id IS NULL)),
  CHECK ((generation = 0) = (root_task_id = task_id)),
  CHECK (num_nonnulls(successor_task_id, worker_digest, fence_token, input_digest) IN (0, 4))
);

CREATE UNIQUE INDEX IF NOT EXISTS task_continuation_generation_idx
  ON workhorse.task_continuation (root_task_id, generation);

CREATE OR REPLACE FUNCTION workhorse.continuation_lineage_v1(p_task_id uuid)
RETURNS TABLE (
  task_id uuid, root_task_id uuid, generation integer, predecessor_task_id uuid, successor_task_id uuid
)
LANGUAGE sql
STABLE
AS $$
  SELECT line.task_id, line.root_task_id, line.generation, line.predecessor_task_id, line.successor_task_id
    FROM workhorse.task_continuation line
   WHERE line.root_task_id = COALESCE((
     SELECT source.root_task_id FROM workhorse.task_continuation source WHERE source.task_id = p_task_id
   ), p_task_id)
   ORDER BY line.generation;
$$;

CREATE OR REPLACE FUNCTION workhorse.cancel_continuation_v1(
  p_task_id uuid, p_requested_by text DEFAULT NULL, p_reason text DEFAULT NULL
) RETURNS TABLE (task_id uuid, status text, state text)
LANGUAGE plpgsql
AS $$
DECLARE
  v_root uuid;
  v_target uuid := p_task_id;
  v_next uuid;
  v_cancel record;
BEGIN
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING ERRCODE = '0A000', MESSAGE = 'Workhorse continuation requires read committed isolation';
  END IF;
  SELECT line.root_task_id INTO v_root FROM workhorse.task_continuation line WHERE line.task_id = p_task_id;
  v_root := COALESCE(v_root, p_task_id);
  LOOP
    SELECT canceled.status, canceled.state INTO STRICT v_cancel
      FROM workhorse.cancel_v1(v_target, p_requested_by, p_reason) canceled;
    EXIT WHEN v_cancel.status NOT IN ('already_terminal', 'not_found');
    SELECT COALESCE(line.successor_task_id, line.task_id) INTO v_next
      FROM workhorse.task_continuation line WHERE line.root_task_id = v_root
     ORDER BY line.generation DESC LIMIT 1;
    EXIT WHEN v_next IS NULL OR v_next = v_target;
    v_target := v_next;
  END LOOP;
  RETURN QUERY SELECT v_target, v_cancel.status, v_cancel.state;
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
  IF v_task.queue_name <> v_queue OR octet_length(v_task.queue_name) > 256 OR octet_length(v_task.task_type) > 256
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
