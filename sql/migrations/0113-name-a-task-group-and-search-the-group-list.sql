-- workhorse-migration: {"kind":"additive"}

-- Give a task group an optional name, and let the dashboard group list search (ADR 0095).
--
-- A task group had only a UUID, so an operator could not find a group by what it does. The column
-- task_group.name holds a label for a person, or NULL. The name is not unique, and no call changes
-- it after the create call.
--
-- create_task_group_v2 adds p_name after the arguments of create_task_group_v1. get_task_group_v2,
-- seal_task_group_v2, cancel_task_group_v2, and task_group_for_task_v2 add the name as the last
-- result column. ADR 0109 fixes the arguments and the result columns of a released function, so
-- each change needs a successor. create_task_group_v1 now calls create_task_group_v2 with a NULL
-- name, and get_task_group_v1 now reads get_task_group_v2 without the name. Each other v1 function
-- keeps its body. dashboard_task_groups_v1 accepts an optional search key and returns the name of
-- each group. Its input and its result are jsonb, so it keeps its suffix.
--
-- The changed bodies stay compatible (ADR 0109). No released function changes its name, its
-- arguments, or its result columns. Each input that an earlier body accepted gives the same
-- result, and a list without a search reads the same rows in the same order.
--
-- The step adds the column with no default and no check, so PostgreSQL changes only the catalog
-- and scans no row. Only create_task_group_v2 writes the column, and it checks each value.
ALTER TABLE workhorse.task_group ADD COLUMN IF NOT EXISTS name text;

-- create_task_group_v1 with an optional name (ADR 0095). The name is a label for a person. It is
-- not unique, and no call changes it. The function trims space characters from the name. A name
-- that is empty after the trim, or longer than 200 characters, fails the call. A NULL name stores
-- no name.
CREATE OR REPLACE FUNCTION workhorse.create_task_group_v2(
  p_callbacks jsonb DEFAULT '{}'::jsonb,
  p_requests jsonb DEFAULT '[]'::jsonb,
  p_seal boolean DEFAULT false,
  p_name text DEFAULT NULL
) RETURNS TABLE (group_id uuid, ordinal integer, task_id uuid, outcome text, reason text)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_callbacks jsonb := COALESCE(p_callbacks, '{}'::jsonb);
  v_requests jsonb := COALESCE(p_requests, '[]'::jsonb);
  v_kind text;
  v_request jsonb;
  v_group_id uuid;
  v_shard_count integer;
  v_contract_mismatch jsonb;
  v_offset integer := 0;
  v_count integer;
  v_row record;
  v_sentinel constant text := 'workhorse: task group callback checked';
  -- Space, tab, line feed, carriage return, form feed, and vertical tab. The vertical tab is the
  -- octal escape \013, because PostgreSQL 15 and 16 read the escape \v as the letter v.
  v_name text := btrim(p_name, E' \t\n\r\f\013');
BEGIN
  IF p_name IS NOT NULL AND (v_name = '' OR char_length(v_name) > 200) THEN
    RAISE EXCEPTION 'task group name must contain between 1 and 200 characters after the trim';
  END IF;
  IF jsonb_typeof(v_callbacks) <> 'object'
     OR v_callbacks - ARRAY['onFinish', 'onSuccess', 'onFailure'] <> '{}'::jsonb THEN
    RAISE EXCEPTION 'task group callbacks must be an object with only onFinish, onSuccess, and onFailure';
  END IF;
  IF jsonb_typeof(v_requests) <> 'array' THEN RAISE EXCEPTION 'requests must be a JSON array'; END IF;
  v_count := jsonb_array_length(v_requests);
  IF v_count > workhorse.task_group_member_limit_v1() THEN
    RAISE EXCEPTION 'a task group accepts at most 100000 member tasks';
  END IF;
  FOR v_kind, v_request IN SELECT key, value FROM jsonb_each(v_callbacks) LOOP
    CONTINUE WHEN v_request = 'null'::jsonb;
    IF jsonb_typeof(v_request) <> 'object' THEN
      RAISE EXCEPTION 'task group callback % must be an enqueue request object', v_kind;
    END IF;
    IF v_request ? 'idempotency' OR v_request ? 'debounce' OR v_request ? 'throttle' THEN
      RAISE EXCEPTION 'task group callback % cannot use enqueue idempotency, debounce, or throttle',
        v_kind;
    END IF;
    BEGIN
      PERFORM workhorse.enqueue_batch_v1(jsonb_build_array(v_request));
      RAISE EXCEPTION '%', v_sentinel;
    EXCEPTION WHEN raise_exception THEN
      IF SQLERRM <> v_sentinel THEN RAISE; END IF;
    END;
  END LOOP;

  -- Report a contract mismatch of a member or a callback before anything is created, so a retry
  -- creates one group and stores each callback under its current contract version.
  SELECT jsonb_build_object(
           'taskTypes', jsonb_agg(mismatch.task_type ORDER BY mismatch.task_type COLLATE "C")
         )
    INTO v_contract_mismatch
    FROM (
      SELECT DISTINCT request->>'type' AS task_type
        FROM (
          SELECT member.request FROM jsonb_array_elements(v_requests) member(request)
          UNION ALL
          SELECT callback.value FROM jsonb_each(v_callbacks) callback
           WHERE jsonb_typeof(callback.value) = 'object'
        ) input(request)
        JOIN workhorse.contract_policy policy ON policy.task_type = request->>'type'
       WHERE request ? 'contractVersion'
         AND request->>'contractVersion' IS DISTINCT FROM policy.current_version
    ) mismatch;
  IF jsonb_typeof(v_contract_mismatch->'taskTypes') = 'array' THEN
    RETURN QUERY SELECT NULL::uuid, 0, NULL::uuid, 'contract_mismatch'::text,
                        v_contract_mismatch::text;
    RETURN;
  END IF;

  -- The group gets all of its shard rows now. A shard row exists for the full life of its group,
  -- so every later change locks rows that already exist.
  INSERT INTO workhorse.task_group(on_finish, on_success, on_failure, shard_count, name)
  VALUES (
    NULLIF(v_callbacks->'onFinish', 'null'::jsonb),
    NULLIF(v_callbacks->'onSuccess', 'null'::jsonb),
    NULLIF(v_callbacks->'onFailure', 'null'::jsonb),
    workhorse.task_group_shard_count_v1(),
    v_name
  )
  RETURNING id, shard_count INTO v_group_id, v_shard_count;
  INSERT INTO workhorse.task_group_shard(group_id, shard)
  SELECT v_group_id, slot.shard FROM generate_series(0, v_shard_count - 1) slot(shard);
  INSERT INTO workhorse.task_group_event(group_id, event_type, details)
  VALUES (v_group_id, 'created', jsonb_build_object(
    'callbacks', COALESCE((
      SELECT jsonb_agg(key ORDER BY key) FROM jsonb_each(v_callbacks) WHERE value <> 'null'::jsonb
    ), '[]'::jsonb)
  ));

  -- Each add holds at most 1,000 requests, the limit of one add call.
  WHILE v_offset < v_count LOOP
    FOR v_row IN
      SELECT added.* FROM workhorse.add_task_group_members_v1(
        v_group_id,
        (SELECT jsonb_agg(input.request ORDER BY input.ordinality)
           FROM jsonb_array_elements(v_requests) WITH ORDINALITY input(request, ordinality)
          WHERE input.ordinality > v_offset AND input.ordinality <= v_offset + 1000)
      ) added
    LOOP
      IF v_row.outcome = 'contract_mismatch' THEN
        RAISE EXCEPTION 'task group contract policy changed while its tasks were added';
      END IF;
      RETURN QUERY SELECT v_group_id, v_offset + v_row.ordinal, v_row.task_id, v_row.outcome,
                          v_row.reason;
    END LOOP;
    v_offset := v_offset + 1000;
  END LOOP;

  IF p_seal THEN PERFORM workhorse.seal_task_group_internal_v1(v_group_id); END IF;
  IF v_count = 0 THEN
    RETURN QUERY SELECT v_group_id, NULL::integer, NULL::uuid, NULL::text, NULL::text;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.create_task_group_v1(
  p_callbacks jsonb DEFAULT '{}'::jsonb,
  p_requests jsonb DEFAULT '[]'::jsonb,
  p_seal boolean DEFAULT false
) RETURNS TABLE (group_id uuid, ordinal integer, task_id uuid, outcome text, reason text)
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN QUERY SELECT created.group_id, created.ordinal, created.task_id, created.outcome,
                      created.reason
                 FROM workhorse.create_task_group_v2(p_callbacks, p_requests, p_seal, NULL) created;
END;
$$;

-- get_task_group_v1 with the name of the group as the last column (ADR 0095).
CREATE OR REPLACE FUNCTION workhorse.get_task_group_v2(p_group_id uuid)
RETURNS TABLE (
  group_id uuid, state text, result text, total integer, succeeded integer, failed integer,
  canceled integer, pending integer, created_at timestamptz, sealed_at timestamptz,
  finished_at timestamptz, canceled_at timestamptz, canceled_by text, cancel_reason text,
  callbacks jsonb, name text
)
LANGUAGE sql
STABLE
AS $$
  SELECT task_group.id, task_group.state, task_group.result, counts.total, counts.succeeded,
         counts.failed, counts.canceled,
         counts.total - counts.succeeded - counts.failed - counts.canceled,
         task_group.created_at, task_group.sealed_at, task_group.finished_at,
         task_group.canceled_at, task_group.canceled_by, task_group.cancel_reason,
         (
           SELECT COALESCE(jsonb_object_agg(requested.kind, jsonb_build_object(
                    'taskId', callback.task_id
                  ) || COALESCE(failure.value, '{}'::jsonb) ORDER BY requested.kind), '{}'::jsonb)
             FROM (VALUES
               ('on_finish', task_group.on_finish),
               ('on_success', task_group.on_success),
               ('on_failure', task_group.on_failure)
             ) requested(kind, request)
             LEFT JOIN workhorse.task_group_callback callback
               ON callback.group_id = task_group.id AND callback.kind = requested.kind
             -- A finished group with no callback row for a kind can have a callback_failed event
             -- for it. The event lives as long as the group row (SM-1955).
             LEFT JOIN LATERAL (
               SELECT jsonb_build_object('failure', jsonb_build_object(
                        'code', event.details->>'code',
                        'message', event.details->>'message',
                        'failedAt', event.occurred_at
                      )) AS value
                 FROM workhorse.task_group_event event
                WHERE task_group.state = 'finished'
                  AND callback.task_id IS NULL
                  AND event.group_id = task_group.id
                  AND event.event_type = 'callback_failed'
                  AND event.details->>'kind' = requested.kind
                ORDER BY event.occurred_at DESC, event.event_id DESC
                LIMIT 1
             ) failure ON true
            WHERE requested.request IS NOT NULL
         ),
         task_group.name
    FROM workhorse.task_group task_group
    CROSS JOIN LATERAL (
      SELECT COALESCE(sum(shard.total_count), 0)::integer AS total,
             COALESCE(sum(shard.succeeded_count), 0)::integer AS succeeded,
             COALESCE(sum(shard.failed_count), 0)::integer AS failed,
             COALESCE(sum(shard.canceled_count), 0)::integer AS canceled
        FROM workhorse.task_group_shard shard
       WHERE shard.group_id = task_group.id AND task_group.state <> 'finished'
    ) shard_counts
    CROSS JOIN LATERAL (
      SELECT CASE WHEN task_group.state = 'finished' THEN task_group.total_count
               ELSE shard_counts.total END AS total,
             CASE WHEN task_group.state = 'finished' THEN task_group.succeeded_count
               ELSE shard_counts.succeeded END AS succeeded,
             CASE WHEN task_group.state = 'finished' THEN task_group.failed_count
               ELSE shard_counts.failed END AS failed,
             CASE WHEN task_group.state = 'finished' THEN task_group.canceled_count
               ELSE shard_counts.canceled END AS canceled
    ) counts
   WHERE task_group.id = p_group_id;
$$;

CREATE OR REPLACE FUNCTION workhorse.get_task_group_v1(p_group_id uuid)
RETURNS TABLE (
  group_id uuid, state text, result text, total integer, succeeded integer, failed integer,
  canceled integer, pending integer, created_at timestamptz, sealed_at timestamptz,
  finished_at timestamptz, canceled_at timestamptz, canceled_by text, cancel_reason text,
  callbacks jsonb
)
LANGUAGE sql
STABLE
AS $$
  SELECT snapshot.group_id, snapshot.state, snapshot.result, snapshot.total, snapshot.succeeded,
         snapshot.failed, snapshot.canceled, snapshot.pending, snapshot.created_at,
         snapshot.sealed_at, snapshot.finished_at, snapshot.canceled_at, snapshot.canceled_by,
         snapshot.cancel_reason, snapshot.callbacks
    FROM workhorse.get_task_group_v2(p_group_id) snapshot;
$$;

-- task_group_for_task_v1 with the name of the group as the last column (ADR 0095).
CREATE OR REPLACE FUNCTION workhorse.task_group_for_task_v2(p_task_id uuid)
RETURNS TABLE (
  role text, callback_kind text, group_id uuid, state text, result text, total integer,
  succeeded integer, failed integer, canceled integer, pending integer,
  created_at timestamptz, sealed_at timestamptz, finished_at timestamptz,
  canceled_at timestamptz, canceled_by text, cancel_reason text, callbacks jsonb, name text
)
LANGUAGE sql
STABLE
AS $$
  SELECT 'member'::text, NULL::text, snapshot.*
    FROM workhorse.task_group_member member
    CROSS JOIN LATERAL workhorse.get_task_group_v2(member.group_id) snapshot
   WHERE member.task_id = p_task_id
  UNION ALL
  SELECT 'callback'::text, callback.kind, snapshot.*
    FROM workhorse.task_group_callback callback
    CROSS JOIN LATERAL workhorse.get_task_group_v2(callback.group_id) snapshot
   WHERE callback.task_id = p_task_id;
$$;

-- seal_task_group_v1 with the name of the group as the last column (ADR 0095).
CREATE OR REPLACE FUNCTION workhorse.seal_task_group_v2(p_group_id uuid)
RETURNS TABLE (
  group_id uuid, state text, result text, total integer, succeeded integer, failed integer,
  canceled integer, pending integer, created_at timestamptz, sealed_at timestamptz,
  finished_at timestamptz, canceled_at timestamptz, canceled_by text, cancel_reason text,
  callbacks jsonb, name text
)
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_group_id IS NULL THEN RAISE EXCEPTION 'task group identity is required'; END IF;
  PERFORM workhorse.seal_task_group_internal_v1(p_group_id);
  RETURN QUERY SELECT * FROM workhorse.get_task_group_v2(p_group_id);
END;
$$;

-- cancel_task_group_v1 with the name of the group as the last column (ADR 0095). The function
-- runs cancel_task_group_v1, so the two functions take the same locks in the same order. It then
-- reads the group again in the same transaction. If the group does not exist, it returns no row.
CREATE OR REPLACE FUNCTION workhorse.cancel_task_group_v2(
  p_group_id uuid,
  p_requested_by text,
  p_reason text,
  p_request_id text
) RETURNS TABLE (
  group_id uuid, state text, result text, total integer, succeeded integer, failed integer,
  canceled integer, pending integer, created_at timestamptz, sealed_at timestamptz,
  finished_at timestamptz, canceled_at timestamptz, canceled_by text, cancel_reason text,
  callbacks jsonb, name text
)
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM 1 FROM workhorse.cancel_task_group_v1(p_group_id, p_requested_by, p_reason, p_request_id);
  RETURN QUERY SELECT * FROM workhorse.get_task_group_v2(p_group_id);
END;
$$;

-- One dashboard/v1 page of task groups, newest first (ADR 0096). The input carries state (all,
-- open, sealed, or finished), an optional search, page, and pageSize. The page without a filter reads
-- task_group_created_idx. A page with a filter reads task_group_state_created_idx, so a state that
-- few groups have does not walk the groups of the other states. A search matches
-- the name or the ID of a group, as the task list search does. Each group
-- has the snapshot of get_task_group_v2, so a group that is not finished shows the sums of its
-- shard rows. The page reads one group more than it returns, so hasMore costs no count of the whole
-- table. The dashboard reads task groups only through functions, so the task group tables do not
-- become a governed dashboard read.
CREATE OR REPLACE FUNCTION workhorse.dashboard_task_groups_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_state text := COALESCE(p_input->>'state', 'all');
  v_page integer := COALESCE((p_input->>'page')::integer, 1);
  v_page_size integer := COALESCE((p_input->>'pageSize')::integer, 50);
  -- The function trims the search, so each dashboard backend gets the same match for the same
  -- input. A search that is empty after the trim selects every group.
  v_search text := NULLIF(btrim(p_input->>'search', E' \t\n\r\f\013'), '');
  -- The pattern of the task list search: '*' matches any text, and '!' escapes '%', '_', and '!'.
  v_search_filter text := CASE WHEN v_search IS NULL THEN NULL ELSE
    '%' || replace(replace(replace(replace(
      v_search, '!', '!!'), '%', '!%'), '_', '!_'), '*', '%') || '%'
  END;
  v_ids uuid[];
BEGIN
  IF v_state NOT IN ('all', 'open', 'sealed', 'finished') THEN
    RAISE EXCEPTION 'task group state filter must be all, open, sealed, or finished';
  END IF;
  IF v_page NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'task group page must be between 1 and 1000';
  END IF;
  IF v_page_size NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'task group page size must be between 1 and 100';
  END IF;
  -- Two statements, because one statement with an optional filter has one plan for both cases.
  -- The filtered page also orders by state, the first column of task_group_state_created_idx. The
  -- order of the page does not change, because every row has the same state. Without it, a generic
  -- plan, which PL/pgSQL can choose after five calls, reads task_group_created_idx and filters it.
  IF v_search_filter IS NOT NULL THEN
    -- A search reads the groups newest first and keeps each group whose name or ID matches. The
    -- terminal_storage routine deletes finished groups, so the scan stays short.
    v_ids := ARRAY(
      SELECT task_group.id
        FROM workhorse.task_group task_group
       WHERE (v_state = 'all' OR task_group.state = v_state)
         AND (task_group.name ILIKE v_search_filter ESCAPE '!'
              OR task_group.id::text ILIKE v_search_filter ESCAPE '!')
       ORDER BY task_group.created_at DESC, task_group.id DESC
      OFFSET (v_page - 1) * v_page_size
       LIMIT v_page_size + 1
    );
  ELSIF v_state = 'all' THEN
    v_ids := ARRAY(
      SELECT task_group.id
        FROM workhorse.task_group task_group
       ORDER BY task_group.created_at DESC, task_group.id DESC
      OFFSET (v_page - 1) * v_page_size
       LIMIT v_page_size + 1
    );
  ELSE
    v_ids := ARRAY(
      SELECT task_group.id
        FROM workhorse.task_group task_group
       WHERE task_group.state = v_state
       ORDER BY task_group.state DESC, task_group.created_at DESC, task_group.id DESC
      OFFSET (v_page - 1) * v_page_size
       LIMIT v_page_size + 1
    );
  END IF;
  RETURN (
    WITH listed AS (
      SELECT candidate.id, candidate.ordinal
        FROM unnest(v_ids) WITH ORDINALITY candidate(id, ordinal)
    )
    SELECT jsonb_build_object(
      'state', v_state,
      'search', v_search,
      'page', v_page,
      'pageSize', v_page_size,
      'hasMore', (SELECT count(*) FROM listed) > v_page_size,
      'groups', (
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
                 'id', snapshot.group_id,
                 'name', snapshot.name,
                 'state', snapshot.state,
                 'result', snapshot.result,
                 'counts', jsonb_build_object(
                   'total', snapshot.total,
                   'succeeded', snapshot.succeeded,
                   'failed', snapshot.failed,
                   'canceled', snapshot.canceled,
                   'pending', snapshot.pending
                 ),
                 'createdAt', workhorse.dashboard_iso_v1(snapshot.created_at),
                 'sealedAt', workhorse.dashboard_iso_v1(snapshot.sealed_at),
                 'finishedAt', workhorse.dashboard_iso_v1(snapshot.finished_at),
                 'canceledAt', workhorse.dashboard_iso_v1(snapshot.canceled_at),
                 'canceledBy', snapshot.canceled_by,
                 'cancelReason', snapshot.cancel_reason,
                 'callbacks', (
                   SELECT COALESCE(jsonb_agg(jsonb_build_object(
                            'kind', callback.kind,
                            'taskId', snapshot.callbacks -> callback.name ->> 'taskId'
                          ) ORDER BY callback.ordinal), '[]'::jsonb)
                     FROM (VALUES
                       (1, 'on_finish', 'onFinish'),
                       (2, 'on_success', 'onSuccess'),
                       (3, 'on_failure', 'onFailure')
                     ) callback(ordinal, name, kind)
                    WHERE snapshot.callbacks -> callback.name IS NOT NULL
                 )
               ) ORDER BY listed.ordinal), '[]'::jsonb)
          FROM listed
          CROSS JOIN LATERAL workhorse.get_task_group_v2(listed.id) snapshot
         WHERE listed.ordinal <= v_page_size
      )
    )
  );
END;
$$;
