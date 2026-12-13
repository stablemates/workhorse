-- workhorse-migration: {"kind":"additive"}
-- Earlier calls keep their one join and reject named joins. Existing edges need no backfill.

ALTER TABLE workhorse.task_child
  ADD COLUMN join_name text COLLATE "C",
  ADD COLUMN join_position integer,
  ADD COLUMN member_name text COLLATE "C",
  ADD CONSTRAINT task_child_join_shape CHECK (
    (join_name IS NULL AND join_position IS NULL AND member_name IS NULL)
    OR (join_name IS NOT NULL AND char_length(join_name) BETWEEN 1 AND 200
        AND join_position IS NOT NULL AND join_position BETWEEN 1 AND 100
        AND member_name IS NOT NULL AND char_length(member_name) BETWEEN 1 AND 200)
  ) NOT VALID;

CREATE OR REPLACE FUNCTION workhorse.child_lineage_name_internal_v1(
  p_child_name text, p_join_name text, p_member_name text
) RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT CASE WHEN p_join_name IS NULL THEN p_child_name
              ELSE jsonb_build_array(p_join_name, p_member_name)::text END;
$$;

CREATE OR REPLACE VIEW workhorse.dashboard_task_child_v1 AS
  SELECT parent_task_id, child_task_id,
         workhorse.child_lineage_name_internal_v1(child_name, join_name, member_name) COLLATE "default" AS child_name,
         created_at, joined_at
    FROM workhorse.task_child;

-- Create one child and suspend its exact active parent generation in the same transaction. A
-- replay after the child succeeds returns its retained result and marks the join exactly once.
CREATE OR REPLACE FUNCTION workhorse.create_single_child_v1(
  p_parent_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_child_name text,
  p_request jsonb
) RETURNS TABLE (
  status text,
  child_task_id uuid,
  child_type text,
  created_at timestamptz,
  joined_at timestamptz,
  result jsonb
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_edge workhorse.task_child%ROWTYPE;
  v_enqueue record;
  v_outcome workhorse.task_outcome%ROWTYPE;
  v_now timestamptz;
BEGIN
  IF p_request ? 'handlerVersion' THEN
    RAISE EXCEPTION 'child tasks cannot use handlerVersion';
  END IF;
  IF p_child_name IS NULL OR p_child_name = '' OR char_length(p_child_name) > 200 THEN
    RAISE EXCEPTION 'child_name must contain between 1 and 200 characters';
  END IF;
  IF p_request IS NULL OR jsonb_typeof(p_request) <> 'object' THEN
    RAISE EXCEPTION 'child request must be a JSON object';
  END IF;
  IF p_request ?| ARRAY['idempotency', 'debounce', 'throttle']
     OR COALESCE(p_request->'prerequisiteTaskId', 'null'::jsonb) <> 'null'::jsonb
     OR COALESCE(p_request->'dependencies', 'null'::jsonb) <> 'null'::jsonb THEN
    RAISE EXCEPTION 'child tasks cannot use coalescing or dependency enqueue options';
  END IF;

  SELECT * INTO v_runtime
    FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_parent_task_id
     AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id
     AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  v_now := clock_timestamp();
  IF NOT FOUND OR v_runtime.expires_at <= v_now
     OR (v_runtime.deadline_at IS NOT NULL AND v_runtime.deadline_at <= v_now)
     OR (v_runtime.attempt_timeout_at IS NOT NULL AND v_runtime.attempt_timeout_at <= v_now)
     OR v_runtime.cancel_requested_at IS NOT NULL THEN
    RETURN QUERY VALUES (
      'stale'::text, NULL::uuid, NULL::text, NULL::timestamptz,
      NULL::timestamptz, NULL::jsonb
    );
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM workhorse.task_child edge
     WHERE edge.parent_task_id = p_parent_task_id AND edge.join_name IS NOT NULL
  ) THEN
    RETURN QUERY VALUES (
      'conflict'::text, NULL::uuid, NULL::text, NULL::timestamptz,
      NULL::timestamptz, NULL::jsonb
    );
    RETURN;
  END IF;

  SELECT * INTO v_edge
    FROM workhorse.task_child edge
   WHERE edge.parent_task_id = p_parent_task_id
   FOR UPDATE;
  IF FOUND THEN
    IF v_edge.child_name <> p_child_name THEN
      RETURN QUERY VALUES (
        'limit_exceeded'::text, v_edge.child_task_id,
        (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
        v_edge.created_at, v_edge.joined_at, NULL::jsonb
      );
      RETURN;
    END IF;
    IF workhorse.child_budget_identity_internal_v1(v_edge.request_fingerprint)
       <> workhorse.child_budget_identity_internal_v1(p_request) THEN
      RETURN QUERY VALUES (
        'conflict'::text, v_edge.child_task_id,
        (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
        v_edge.created_at, v_edge.joined_at, NULL::jsonb
      );
      RETURN;
    END IF;
    SELECT * INTO v_outcome FROM workhorse.task_outcome outcome
     WHERE outcome.task_id = v_edge.child_task_id;
    IF NOT FOUND OR v_outcome.state <> 'succeeded' THEN
      RETURN QUERY VALUES (
        'stale'::text, v_edge.child_task_id,
        (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
        v_edge.created_at, v_edge.joined_at, NULL::jsonb
      );
      RETURN;
    END IF;
    IF v_edge.joined_at IS NULL THEN
      UPDATE workhorse.task_child edge SET joined_at = v_now
       WHERE edge.parent_task_id = p_parent_task_id
       RETURNING * INTO v_edge;
      INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
        VALUES (
          p_parent_task_id, v_runtime.current_attempt, 'child_joined',
          jsonb_build_object(
            'name', p_child_name,
            'child_task_id', v_edge.child_task_id,
            'fence_token', p_fence_token::text
          )
        );
    END IF;
    RETURN QUERY VALUES (
      'completed'::text, v_edge.child_task_id,
      (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
      v_edge.created_at, v_edge.joined_at, v_outcome.result
    );
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM workhorse.task_child edge WHERE edge.parent_task_id = p_parent_task_id) THEN
    RETURN QUERY VALUES (
      'limit_exceeded'::text, NULL::uuid, NULL::text, NULL::timestamptz,
      NULL::timestamptz, NULL::jsonb
    );
    RETURN;
  END IF;

  -- A fast-tier task never resolves dependents, so it cannot be joined as a child.
  IF cardinality(workhorse.lock_queue_tiers_v1(ARRAY[p_request->>'queue'])) > 0 THEN
    PERFORM workhorse.reject_fast_feature_v1(p_request->>'queue', 'child tasks');
  END IF;

  BEGIN
    SELECT * INTO v_enqueue FROM workhorse.enqueue_many_v1(jsonb_build_array(p_request));
    IF v_enqueue.outcome <> 'accepted' THEN
      RAISE EXCEPTION 'child enqueue must create one new task';
    END IF;
    INSERT INTO workhorse.task_child(
      parent_task_id, child_task_id, child_name, request_fingerprint, created_at
    ) VALUES (
      p_parent_task_id, v_enqueue.task_id, p_child_name, p_request, v_now
    ) RETURNING * INTO v_edge;
    INSERT INTO workhorse.task_dependency(
      dependent_task_id, prerequisite_task_id, on_success, on_failure, on_cancellation, created_at
    ) VALUES (
      p_parent_task_id, v_enqueue.task_id, 'release', 'fail', 'cancel', v_now
    );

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
      RAISE EXCEPTION USING
        ERRCODE = 'P1004',
        MESSAGE = 'child creation lost the parent lease';
    END IF;

    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
      VALUES (
        p_parent_task_id, v_runtime.current_attempt, 'child_created',
        jsonb_build_object(
          'name', p_child_name,
          'child_task_id', v_edge.child_task_id,
          'fence_token', p_fence_token::text
        )
      );
    INSERT INTO workhorse.task_event(task_id, event_type, details)
      VALUES (
        v_edge.child_task_id, 'parent_linked',
        jsonb_build_object('parent_task_id', p_parent_task_id, 'name', p_child_name)
      );
    -- A child whose deadline had already passed reached its outcome inside the enqueue, before
    -- its edge existed, so that outcome resolved nothing. Resolve the edge now that the parent
    -- is blocked, or the parent waits for an outcome that will never fire again.
    SELECT * INTO v_outcome FROM workhorse.task_outcome outcome
     WHERE outcome.task_id = v_edge.child_task_id;
    IF FOUND THEN
      PERFORM workhorse.resolve_dependents_many_v1(
        ARRAY[v_outcome.task_id], ARRAY[v_outcome.state]
      );
    END IF;
    RETURN QUERY VALUES (
      'created'::text, v_edge.child_task_id, p_request->>'type', v_edge.created_at,
      NULL::timestamptz, NULL::jsonb
    );
  EXCEPTION
    WHEN SQLSTATE 'P1004' THEN
      RETURN QUERY VALUES (
        'stale'::text, NULL::uuid, NULL::text, NULL::timestamptz,
        NULL::timestamptz, NULL::jsonb
      );
  END;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.create_child_v1(
  p_parent_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_child_name text,
  p_request jsonb
) RETURNS TABLE (
  status text,
  child_task_id uuid,
  child_type text,
  created_at timestamptz,
  joined_at timestamptz,
  result jsonb
)
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM workhorse.task_child edge
     WHERE edge.parent_task_id = p_parent_task_id AND edge.join_name IS NOT NULL
  ) THEN
    RETURN QUERY VALUES (
      'conflict'::text, NULL::uuid, NULL::text, NULL::timestamptz,
      NULL::timestamptz, NULL::jsonb
    );
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM workhorse.task_child edge
     WHERE edge.parent_task_id = p_parent_task_id AND edge.created_as_set
  ) THEN
    RETURN QUERY VALUES (
      'limit_exceeded'::text, NULL::uuid, NULL::text, NULL::timestamptz,
      NULL::timestamptz, NULL::jsonb
    );
    RETURN;
  END IF;
  RETURN QUERY
    SELECT single.status, single.child_task_id, single.child_type, single.created_at,
           single.joined_at, single.result
      FROM workhorse.create_single_child_v1(
        p_parent_task_id, p_worker_id, p_fence_token, p_child_name, p_request
      ) single;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.create_single_child_v2(
  p_parent_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_child_name text,
  p_request jsonb
) RETURNS TABLE (
  status text,
  child_task_id uuid,
  child_type text,
  created_at timestamptz,
  joined_at timestamptz,
  result jsonb,
  stored_child_name text
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_edge workhorse.task_child%ROWTYPE;
  v_enqueue record;
  v_outcome workhorse.task_outcome%ROWTYPE;
  v_now timestamptz;
BEGIN
  IF p_request ? 'handlerVersion' THEN
    RAISE EXCEPTION 'child tasks cannot use handlerVersion';
  END IF;
  IF p_child_name IS NULL OR p_child_name = '' OR char_length(p_child_name) > 200 THEN
    RAISE EXCEPTION 'child_name must contain between 1 and 200 characters';
  END IF;
  IF p_request IS NULL OR jsonb_typeof(p_request) <> 'object' THEN
    RAISE EXCEPTION 'child request must be a JSON object';
  END IF;
  IF p_request ?| ARRAY['idempotency', 'debounce', 'throttle']
     OR COALESCE(p_request->'prerequisiteTaskId', 'null'::jsonb) <> 'null'::jsonb
     OR COALESCE(p_request->'dependencies', 'null'::jsonb) <> 'null'::jsonb THEN
    RAISE EXCEPTION 'child tasks cannot use coalescing or dependency enqueue options';
  END IF;

  SELECT * INTO v_runtime
    FROM workhorse.task_runtime runtime
   WHERE runtime.task_id = p_parent_task_id
     AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id
     AND runtime.fence_token = p_fence_token
   FOR UPDATE;
  v_now := clock_timestamp();
  IF NOT FOUND OR v_runtime.expires_at <= v_now
     OR (v_runtime.deadline_at IS NOT NULL AND v_runtime.deadline_at <= v_now)
     OR (v_runtime.attempt_timeout_at IS NOT NULL AND v_runtime.attempt_timeout_at <= v_now)
     OR v_runtime.cancel_requested_at IS NOT NULL THEN
    RETURN QUERY VALUES (
      'stale'::text, NULL::uuid, NULL::text, NULL::timestamptz,
      NULL::timestamptz, NULL::jsonb, v_edge.child_name
    );
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM workhorse.task_child edge
     WHERE edge.parent_task_id = p_parent_task_id AND edge.join_name IS NOT NULL
  ) THEN
    RETURN QUERY VALUES (
      'conflict'::text, NULL::uuid, NULL::text, NULL::timestamptz,
      NULL::timestamptz, NULL::jsonb, NULL::text
    );
    RETURN;
  END IF;

  SELECT * INTO v_edge
    FROM workhorse.task_child edge
   WHERE edge.parent_task_id = p_parent_task_id
   FOR UPDATE;
  IF FOUND THEN
    IF v_edge.child_name <> p_child_name THEN
      RETURN QUERY VALUES (
        CASE WHEN v_edge.last_seen_fence_token = p_fence_token
          THEN 'limit_exceeded' ELSE 'conflict' END::text, v_edge.child_task_id,
        (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
        v_edge.created_at, v_edge.joined_at, NULL::jsonb, v_edge.child_name
      );
      RETURN;
    END IF;
    IF workhorse.child_budget_identity_internal_v1(v_edge.request_fingerprint)
       <> workhorse.child_budget_identity_internal_v1(p_request) THEN
      RETURN QUERY VALUES (
        'conflict'::text, v_edge.child_task_id,
        (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
        v_edge.created_at, v_edge.joined_at, NULL::jsonb, v_edge.child_name
      );
      RETURN;
    END IF;
    SELECT * INTO v_outcome FROM workhorse.task_outcome outcome
     WHERE outcome.task_id = v_edge.child_task_id;
    IF NOT FOUND OR v_outcome.state <> 'succeeded' THEN
      RETURN QUERY VALUES (
        'stale'::text, v_edge.child_task_id,
        (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
        v_edge.created_at, v_edge.joined_at, NULL::jsonb, v_edge.child_name
      );
      RETURN;
    END IF;
    -- Record the successful join even if a previous run already joined this child.
    UPDATE workhorse.task_child edge SET last_seen_fence_token = p_fence_token
     WHERE edge.parent_task_id = p_parent_task_id;
    IF v_edge.joined_at IS NULL THEN
      UPDATE workhorse.task_child edge SET joined_at = v_now
       WHERE edge.parent_task_id = p_parent_task_id
       RETURNING * INTO v_edge;
      INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
        VALUES (
          p_parent_task_id, v_runtime.current_attempt, 'child_joined',
          jsonb_build_object(
            'name', p_child_name,
            'child_task_id', v_edge.child_task_id,
            'fence_token', p_fence_token::text
          )
        );
    END IF;
    RETURN QUERY VALUES (
      'completed'::text, v_edge.child_task_id,
      (SELECT task_type FROM workhorse.task WHERE id = v_edge.child_task_id),
      v_edge.created_at, v_edge.joined_at, v_outcome.result, v_edge.child_name
    );
    RETURN;
  END IF;

  IF EXISTS (SELECT 1 FROM workhorse.task_child edge WHERE edge.parent_task_id = p_parent_task_id) THEN
    RETURN QUERY VALUES (
      'limit_exceeded'::text, NULL::uuid, NULL::text, NULL::timestamptz,
      NULL::timestamptz, NULL::jsonb, v_edge.child_name
    );
    RETURN;
  END IF;

  -- A fast-tier task never resolves dependents, so it cannot be joined as a child.
  IF cardinality(workhorse.lock_queue_tiers_v1(ARRAY[p_request->>'queue'])) > 0 THEN
    PERFORM workhorse.reject_fast_feature_v1(p_request->>'queue', 'child tasks');
  END IF;

  BEGIN
    SELECT * INTO v_enqueue FROM workhorse.enqueue_many_v1(jsonb_build_array(p_request));
    IF v_enqueue.outcome <> 'accepted' THEN
      RAISE EXCEPTION 'child enqueue must create one new task';
    END IF;
    INSERT INTO workhorse.task_child(
      parent_task_id, child_task_id, child_name, request_fingerprint, created_at, last_seen_fence_token
    ) VALUES (
      p_parent_task_id, v_enqueue.task_id, p_child_name, p_request, v_now, p_fence_token
    ) RETURNING * INTO v_edge;
    INSERT INTO workhorse.task_dependency(
      dependent_task_id, prerequisite_task_id, on_success, on_failure, on_cancellation, created_at
    ) VALUES (
      p_parent_task_id, v_enqueue.task_id, 'release', 'fail', 'cancel', v_now
    );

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
      RAISE EXCEPTION USING
        ERRCODE = 'P1004',
        MESSAGE = 'child creation lost the parent lease';
    END IF;

    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
      VALUES (
        p_parent_task_id, v_runtime.current_attempt, 'child_created',
        jsonb_build_object(
          'name', p_child_name,
          'child_task_id', v_edge.child_task_id,
          'fence_token', p_fence_token::text
        )
      );
    INSERT INTO workhorse.task_event(task_id, event_type, details)
      VALUES (
        v_edge.child_task_id, 'parent_linked',
        jsonb_build_object('parent_task_id', p_parent_task_id, 'name', p_child_name)
      );
    -- A child whose deadline had already passed reached its outcome inside the enqueue, before
    -- its edge existed, so that outcome resolved nothing. Resolve the edge now that the parent
    -- is blocked, or the parent waits for an outcome that will never fire again.
    SELECT * INTO v_outcome FROM workhorse.task_outcome outcome
     WHERE outcome.task_id = v_edge.child_task_id;
    IF FOUND THEN
      PERFORM workhorse.resolve_dependents_many_v1(
        ARRAY[v_outcome.task_id], ARRAY[v_outcome.state]
      );
    END IF;
    RETURN QUERY VALUES (
      'created'::text, v_edge.child_task_id, p_request->>'type', v_edge.created_at,
      NULL::timestamptz, NULL::jsonb, v_edge.child_name
    );
  EXCEPTION
    WHEN SQLSTATE 'P1004' THEN
      RETURN QUERY VALUES (
        'stale'::text, NULL::uuid, NULL::text, NULL::timestamptz,
        NULL::timestamptz, NULL::jsonb, v_edge.child_name
      );
  END;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.create_child_v2(
  p_parent_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_child_name text,
  p_request jsonb
) RETURNS TABLE (
  status text,
  child_task_id uuid,
  child_type text,
  created_at timestamptz,
  joined_at timestamptz,
  result jsonb,
  stored_child_name text
)
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM workhorse.task_child edge
     WHERE edge.parent_task_id = p_parent_task_id AND edge.join_name IS NOT NULL
  ) THEN
    RETURN QUERY VALUES (
      'conflict'::text, NULL::uuid, NULL::text, NULL::timestamptz,
      NULL::timestamptz, NULL::jsonb, NULL::text
    );
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM workhorse.task_child edge
     WHERE edge.parent_task_id = p_parent_task_id AND edge.created_as_set
  ) THEN
    RETURN QUERY VALUES (
      'limit_exceeded'::text, NULL::uuid, NULL::text, NULL::timestamptz,
      NULL::timestamptz, NULL::jsonb, NULL::text
    );
    RETURN;
  END IF;
  RETURN QUERY
    SELECT single.status, single.child_task_id, single.child_type, single.created_at,
           single.joined_at, single.result, single.stored_child_name
      FROM workhorse.create_single_child_v2(
        p_parent_task_id, p_worker_id, p_fence_token, p_child_name, p_request
      ) single;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.join_children_internal_v1(
  p_parent_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_children jsonb,
  p_mode text,
  p_join_name text,
  p_version integer,
  p_single boolean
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
  v_position integer;
  v_next integer;
  v_total integer;
  v_checked_at timestamptz;
  v_parent_pinned boolean;
BEGIN
  IF p_version <> 3 AND p_children @? '$[*].request.handlerVersion' THEN
    RAISE EXCEPTION 'child tasks cannot use handlerVersion';
  END IF;
  IF p_mode NOT IN ('settled', 'all_success') THEN
    RAISE EXCEPTION 'child join mode must be settled or all_success';
  END IF;
  IF p_children IS NULL OR jsonb_typeof(p_children) <> 'array' THEN
    RAISE EXCEPTION 'children must be a JSON array';
  END IF;
  IF p_version IS NULL OR p_version NOT IN (1, 2, 3) OR p_single IS NULL
     OR (p_version <> 3 AND (p_single OR p_join_name IS NOT NULL))
     OR (p_single AND (p_mode <> 'all_success' OR jsonb_array_length(p_children) <> 1)) THEN
    RAISE EXCEPTION 'invalid child join call';
  END IF;
  IF p_version = 3 THEN
    IF p_join_name IS NULL OR char_length(p_join_name) NOT BETWEEN 1 AND 200 THEN
      RAISE EXCEPTION 'join_name must contain between 1 and 200 characters';
    END IF;
    IF p_mode IS NULL OR jsonb_array_length(p_children) = 0 THEN
      RAISE EXCEPTION 'a named join requires a mode and at least one child';
    END IF;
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
       OR (p_version = 3 AND NOT (item ?& ARRAY['name', 'request']))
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

  IF p_version = 3 AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_children) input(item)
     WHERE (item->'request') ? 'handlerVersion'
       AND (jsonb_typeof(item->'request'->'handlerVersion') <> 'string'
            OR octet_length(item->'request'->>'handlerVersion') NOT BETWEEN 1 AND 256)
  ) THEN
    RAISE EXCEPTION 'handlerVersion must be a string of 1 through 256 UTF-8 bytes';
  END IF;
  IF p_version = 3 AND p_children @? '$[*].request.cancelWithParent' THEN
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_children) input(item)
       WHERE jsonb_typeof(item->'request'->'cancelWithParent') <> 'boolean'
    ) THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'cancelWithParent must be a boolean';
    END IF;
    SELECT jsonb_agg(CASE WHEN item->'request'->'cancelWithParent' = 'false'::jsonb
                          THEN item #- '{request,cancelWithParent}' ELSE item END ORDER BY ordinal)
      INTO p_children
      FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinal);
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
    SELECT task.result_max_bytes,
           task.handler_version IS NOT NULL AND
           v_runtime.handler_route IS NOT DISTINCT FROM ARRAY[task.task_type, task.handler_version] COLLATE "C"
      INTO STRICT v_result_limit, v_parent_pinned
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

  IF p_version = 3 AND NOT v_parent_pinned THEN
    RETURN QUERY VALUES ('conflict'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit);
    RETURN;
  END IF;
  IF EXISTS (
    SELECT 1 FROM workhorse.task_child edge
     WHERE edge.parent_task_id = p_parent_task_id
       AND (edge.join_name IS NULL) <> (p_join_name IS NULL)
  ) THEN
    RETURN QUERY VALUES ('conflict'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit);
    RETURN;
  END IF;
  PERFORM 1 FROM workhorse.task_child edge
   WHERE edge.parent_task_id = p_parent_task_id
   ORDER BY edge.child_name FOR UPDATE;
  IF p_version = 3 THEN
    SELECT count(*)::integer,
           min(edge.join_position) FILTER (WHERE edge.join_name = p_join_name),
           COALESCE(min(edge.join_position) FILTER (
             WHERE edge.last_seen_fence_token IS DISTINCT FROM p_fence_token OR edge.joined_at IS NULL
           ), max(edge.join_position) + 1, 1)
      INTO v_total, v_position, v_next
      FROM workhorse.task_child edge
     WHERE edge.parent_task_id = p_parent_task_id;
    IF v_position IS NULL THEN
      IF EXISTS (
        SELECT 1 FROM workhorse.task_child edge
         WHERE edge.parent_task_id = p_parent_task_id AND edge.join_position >= v_next
      ) THEN
        RETURN QUERY VALUES ('conflict'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit);
        RETURN;
      END IF;
      IF v_next > 100 OR v_total + jsonb_array_length(p_children) > 100 THEN
        RETURN QUERY VALUES ('limit_exceeded'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit);
        RETURN;
      END IF;
      v_position := v_next;
    ELSIF v_position NOT BETWEEN v_next - 1 AND v_next THEN
      RETURN QUERY VALUES ('conflict'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit);
      RETURN;
    END IF;
  END IF;
  SELECT count(*)::integer, COALESCE(bool_or(edge.last_seen_fence_token = p_fence_token), false)
    INTO v_existing_count, v_same_activation
    FROM workhorse.task_child edge
   WHERE edge.parent_task_id = p_parent_task_id
     AND edge.join_name IS NOT DISTINCT FROM p_join_name;
  v_same_names := v_existing_count = jsonb_array_length(p_children) AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_children) input(item)
    LEFT JOIN workhorse.task_child edge
      ON edge.parent_task_id = p_parent_task_id
     AND edge.join_name IS NOT DISTINCT FROM p_join_name
     AND COALESCE(edge.member_name, edge.child_name) = item->>'name'
     WHERE edge.child_task_id IS NULL
  );

  IF jsonb_array_length(p_children) = 0 THEN
    IF v_existing_count > 0 THEN
      RETURN QUERY VALUES (
        CASE WHEN p_version = 2 AND v_same_activation AND NOT v_same_names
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
        ON edge.parent_task_id = p_parent_task_id
         AND edge.join_name IS NOT DISTINCT FROM p_join_name
         AND COALESCE(edge.member_name, edge.child_name) = item->>'name'
      WHERE edge.child_task_id IS NULL
         OR workhorse.child_budget_identity_internal_v1(edge.request_fingerprint)
           <> workhorse.child_budget_identity_internal_v1(item->'request')
    ) OR EXISTS (
      SELECT 1 FROM workhorse.task_child edge
       WHERE edge.parent_task_id = p_parent_task_id
         AND edge.join_name IS NOT DISTINCT FROM p_join_name AND edge.created_as_set = p_single
    ) OR EXISTS (
      SELECT 1
        FROM workhorse.task_dependency dependency
        JOIN workhorse.task_child edge
          ON edge.parent_task_id = p_parent_task_id
         AND edge.join_name IS NOT DISTINCT FROM p_join_name
         AND edge.child_task_id = dependency.prerequisite_task_id
       WHERE dependency.dependent_task_id = p_parent_task_id
         AND (
           dependency.on_success <> 'release'
           OR dependency.on_failure <> CASE WHEN p_mode = 'settled' THEN 'release' ELSE 'fail' END
           OR dependency.on_cancellation <> CASE WHEN p_mode = 'settled' THEN 'release' ELSE 'cancel' END
         )
    ) THEN
      RETURN QUERY VALUES (
        CASE WHEN p_version = 2 AND v_same_activation AND NOT v_same_names
          THEN 'limit_exceeded' ELSE 'conflict' END::text,
        NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit
      );
      RETURN;
    END IF;
    IF EXISTS (
      SELECT 1 FROM workhorse.task_child edge
      LEFT JOIN workhorse.task_outcome outcome ON outcome.task_id = edge.child_task_id
       WHERE edge.parent_task_id = p_parent_task_id
         AND edge.join_name IS NOT DISTINCT FROM p_join_name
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

    SELECT jsonb_object_agg(COALESCE(edge.member_name, edge.child_name), joined.value),
           jsonb_agg(jsonb_build_object(
             'childTaskId', edge.child_task_id,
             'name', COALESCE(edge.member_name, edge.child_name),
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
        ON edge.parent_task_id = p_parent_task_id
         AND edge.join_name IS NOT DISTINCT FROM p_join_name
         AND COALESCE(edge.member_name, edge.child_name) = input.item->>'name'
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
    v_result_bytes := octet_length(CASE WHEN p_single THEN (v_children->0->'result')::text
                                       ELSE v_results::text END);
    IF v_result_bytes > v_result_limit THEN
      RETURN QUERY VALUES (
        'result_too_large'::text, NULL::jsonb, NULL::jsonb, v_result_bytes, v_result_limit
      );
      RETURN;
    END IF;
    IF p_version = 3 THEN
      v_checked_at := clock_timestamp();
      IF v_runtime.expires_at <= v_checked_at OR v_runtime.deadline_at <= v_checked_at
         OR v_runtime.attempt_timeout_at <= v_checked_at THEN
        RETURN QUERY VALUES ('stale'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit);
        RETURN;
      END IF;
    END IF;
    IF p_version > 1 THEN
      UPDATE workhorse.task_child edge SET last_seen_fence_token = p_fence_token
       WHERE edge.parent_task_id = p_parent_task_id
         AND edge.join_name IS NOT DISTINCT FROM p_join_name;
    END IF;
    IF v_had_unjoined THEN
      UPDATE workhorse.task_child edge SET joined_at = v_now
       WHERE edge.parent_task_id = p_parent_task_id
         AND edge.join_name IS NOT DISTINCT FROM p_join_name AND edge.joined_at IS NULL;
      INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
        VALUES (
          p_parent_task_id, v_runtime.current_attempt, CASE WHEN p_single THEN 'child_joined' ELSE 'children_joined' END,
          CASE WHEN p_single THEN jsonb_build_object(
            'name', v_children->0->>'name', 'child_task_id', v_children->0->>'childTaskId',
            'fence_token', p_fence_token::text
          ) ELSE jsonb_build_object(
            'child_count', v_existing_count,
            'names', (SELECT jsonb_agg(item->>'name' ORDER BY ordinality)
              FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)),
            'fence_token', p_fence_token::text,
            'result_bytes', v_result_bytes
          ) END
          || CASE WHEN p_version = 3 THEN jsonb_build_object('join_name', p_join_name) ELSE '{}'::jsonb END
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
      IF p_version = 3 THEN
        SELECT * INTO v_enqueue
          FROM workhorse.enqueue_many_v2(jsonb_build_array(v_item.item->'request'));
      ELSE
        SELECT * INTO v_enqueue
          FROM workhorse.enqueue_many_v1(jsonb_build_array(v_item.item->'request'));
      END IF;
      IF v_enqueue.outcome <> 'accepted' THEN
        RAISE EXCEPTION 'child enqueue must create one new task';
      END IF;
      INSERT INTO workhorse.task_child(
        parent_task_id, child_task_id, child_name, request_fingerprint, created_at, created_as_set,
        last_seen_fence_token, join_name, join_position, member_name
      ) VALUES (
        p_parent_task_id, v_enqueue.task_id,
        CASE WHEN p_version = 3 THEN v_enqueue.task_id::text ELSE v_item.item->>'name' END,
        v_item.item->'request', v_now, NOT p_single,
        CASE WHEN p_version > 1 THEN p_fence_token END, p_join_name, v_position,
        CASE WHEN p_version = 3 THEN v_item.item->>'name' END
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
          || CASE WHEN p_version = 3 THEN jsonb_build_object('join_name', p_join_name) ELSE '{}'::jsonb END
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
             'name', COALESCE(edge.member_name, edge.child_name),
             'type', task.task_type,
             'createdAt', edge.created_at,
             'joinedAt', edge.joined_at
           ) ORDER BY input.ordinality)
      INTO v_children
      FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)
      JOIN workhorse.task_child edge
        ON edge.parent_task_id = p_parent_task_id
         AND edge.join_name IS NOT DISTINCT FROM p_join_name
         AND COALESCE(edge.member_name, edge.child_name) = input.item->>'name'
      JOIN workhorse.task task ON task.id = edge.child_task_id;
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
      VALUES (
        p_parent_task_id, v_runtime.current_attempt, CASE WHEN p_single THEN 'child_created' ELSE 'children_created' END,
        CASE WHEN p_single THEN jsonb_build_object(
          'name', v_children->0->>'name', 'child_task_id', v_children->0->>'childTaskId',
          'fence_token', p_fence_token::text
        ) ELSE jsonb_build_object(
          'child_count', jsonb_array_length(p_children),
          'names', (SELECT jsonb_agg(item->>'name' ORDER BY ordinality)
            FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)),
          'fence_token', p_fence_token::text
        ) END
        || CASE WHEN p_version = 3 THEN jsonb_build_object('join_name', p_join_name) ELSE '{}'::jsonb END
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
            AND edge.join_name IS NOT DISTINCT FROM p_join_name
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
LANGUAGE sql
AS $$
  SELECT * FROM workhorse.join_children_internal_v1(
    p_parent_task_id, p_worker_id, p_fence_token, p_children, p_mode, NULL, 1, false
  );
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
LANGUAGE sql
AS $$
  SELECT * FROM workhorse.join_children_internal_v1(
    p_parent_task_id, p_worker_id, p_fence_token, p_children, p_mode, NULL, 2, false
  );
$$;

CREATE OR REPLACE FUNCTION workhorse.create_children_v3(
  p_parent_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_children jsonb,
  p_mode text,
  p_join_name text
) RETURNS TABLE (
  status text,
  children jsonb,
  results jsonb,
  result_bytes integer,
  result_limit_bytes integer
)
LANGUAGE sql
AS $$
  SELECT * FROM workhorse.join_children_internal_v1(
    p_parent_task_id, p_worker_id, p_fence_token, p_children, p_mode, p_join_name, 3, false
  );
$$;

CREATE OR REPLACE FUNCTION workhorse.create_child_v3(
  p_parent_task_id uuid,
  p_worker_id text,
  p_fence_token bigint,
  p_child_name text,
  p_request jsonb,
  p_join_name text
) RETURNS TABLE (
  status text,
  child_task_id uuid,
  child_type text,
  created_at timestamptz,
  joined_at timestamptz,
  result jsonb,
  stored_child_name text,
  result_bytes integer,
  result_limit_bytes integer
)
LANGUAGE sql
AS $$
  SELECT joined.status, (joined.children->0->>'childTaskId')::uuid,
         joined.children->0->>'type', (joined.children->0->>'createdAt')::timestamptz,
         (joined.children->0->>'joinedAt')::timestamptz, joined.children->0->'result',
         COALESCE(joined.children->0->>'name', (
           SELECT edge.member_name FROM workhorse.task_child edge
            WHERE edge.parent_task_id = p_parent_task_id AND edge.join_name = p_join_name
              AND NOT edge.created_as_set AND joined.status = 'conflict'
         )), joined.result_bytes, joined.result_limit_bytes
    FROM workhorse.join_children_internal_v1(
      p_parent_task_id, p_worker_id, p_fence_token,
      jsonb_build_array(jsonb_build_object('name', p_child_name, 'request', p_request)),
      'all_success', p_join_name, 3, true
    ) joined;
$$;
