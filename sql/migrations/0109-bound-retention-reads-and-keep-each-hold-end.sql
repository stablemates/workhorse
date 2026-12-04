-- workhorse-migration: {"kind":"additive"}

-- Bound two retention reads, and keep each hold end that the current row windows make irrelevant.
--
-- The key phase read each expired key in order and skipped a debounce key whose task is still
-- ready or scheduled. With a limit of 100, 1,000 such keys before the first key that it can delete
-- made the phase read about 2,100 rows. prune_enqueue_idempotency_v1 now examines at most its limit
-- of expired keys in each call. The new table enqueue_key_prune_position stores two walks: a main walk
-- that goes round, and a sweep walk behind it that reaches each key the main walk passed.
--
-- queue_health_v1 found oldest_task_identity_at with a join of task and the terminal outcomes
-- before its LIMIT 1. It read one row of task_created_retention_idx for each live task before the
-- first finished task. The value now comes from a fixed sample of the first rows of each retention
-- index, which the new internal function terminal_row_sample_internal_v1 reads. The snapshot read
-- the same sample for terminal_cleanup_owed_since. The value is exact when a terminal task is among
-- the first five rows of task_created_retention_idx, or when the oldest terminal task is among the
-- first five rows of its outcome retention index. Otherwise it is a later instant.
--
-- record_terminal_hold_ends_internal_v1 saved an end only when terminal_hold_end_internal_v1 gave
-- it under the current row windows. When an operator then made a window shorter, the end was lost,
-- and health counted the task from its windows. The function now also saves an end that only a
-- shorter window makes relevant, in a row of terminal_hold_end. That insert takes no row lock, and
-- the function takes an outcome lock only for an end that the current windows make relevant, as
-- before (SM-2051).
--
-- Each changed function keeps its name, its arguments, and its result type, and queue_health_v1
-- returns the same keys. The step adds one table and one internal function, rewrites no row, and
-- does not raise the SDK floor.

-- Where the key phase continues its two walks of the expired enqueue keys (ADR 0122). expires_at,
-- idempotency_scope, and idempotency_key_hash name the last key that the main walk of
-- prune_enqueue_idempotency_v1 examined. The sweep columns name the last key that the sweep walk
-- examined behind that key, and the sweep_until columns name the main position when that sweep
-- started. A sweep stops there, also when the main walk moves on. A null key means the oldest expired
-- key. sweep_next makes the next call a sweep call. Each call examines at most its limit of expired
-- keys, so a run of debounce keys that the phase must keep does not make one call read more keys.
CREATE TABLE IF NOT EXISTS workhorse.enqueue_key_prune_position (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  expires_at timestamptz,
  idempotency_scope text,
  idempotency_key_hash bytea,
  sweep_expires_at timestamptz,
  sweep_idempotency_scope text,
  sweep_idempotency_key_hash bytea,
  sweep_until_expires_at timestamptz,
  sweep_until_idempotency_scope text,
  sweep_until_idempotency_key_hash bytea,
  sweep_next boolean NOT NULL DEFAULT false,
  CHECK ((expires_at IS NULL) = (idempotency_scope IS NULL)),
  CHECK ((expires_at IS NULL) = (idempotency_key_hash IS NULL)),
  CHECK ((sweep_expires_at IS NULL) = (sweep_idempotency_scope IS NULL)),
  CHECK ((sweep_expires_at IS NULL) = (sweep_idempotency_key_hash IS NULL)),
  CHECK ((sweep_until_expires_at IS NULL) = (sweep_until_idempotency_scope IS NULL)),
  CHECK ((sweep_until_expires_at IS NULL) = (sweep_until_idempotency_key_hash IS NULL))
);

-- Saves the end of each hold that a removed reference ends, for the task that the reference held
-- (ADR 0122). Each statement that removes a reference that a health gate skips calls it before the
-- removal. p_task_ids and p_hold_ends are pairs, and a task can repeat. The function saves the latest
-- end of a task only when the stored value is earlier and the end can move a due instant. A task
-- with no outcome row needs no write.
--
-- An end can move a due instant when terminal_hold_end_internal_v1 gives it for one lag under the
-- shortest row window, 24 hours. Health applies the current windows when it reads the end. Thus an
-- end that the current windows make irrelevant still counts after an operator makes a window
-- shorter (SM-2051). Such an end goes to a row of terminal_hold_end, which takes no row lock, so the
-- function takes an outcome lock only for an end that the current windows make relevant.
--
-- A full-tier end that the current windows make relevant goes to task_outcome.held_until. The
-- function takes each such outcome with FOR NO KEY UPDATE SKIP LOCKED, so it never waits. A fast-tier outcome has no held_until, so its end goes to a
-- row of terminal_hold_end. That insert locks no row.
--
-- The function returns the full-tier tasks whose outcome another transaction locks. A maintenance
-- caller passes p_keep_locked false: it keeps the references of those tasks for a later pass, so the
-- reference still holds the task, and the function saves nothing for it. An application caller, an
-- enqueue or a purge, passes true: it removes the references, so the function saves each such end
-- in a row of terminal_hold_end, and health counts the task from it. Each task and outcome is one
-- primary-key lookup, and one grouping finds the outcomes that it could not lock, so no row searches
-- an array.
CREATE OR REPLACE FUNCTION workhorse.record_terminal_hold_ends_internal_v1(
  p_task_ids uuid[], p_hold_ends timestamptz[], p_keep_locked boolean
) RETURNS uuid[]
LANGUAGE plpgsql
AS $$
DECLARE v_identity_window interval;
DECLARE v_outcome_window interval;
-- The shortest row window that retention_policy accepts: one day of 24 hours.
DECLARE v_shortest_window interval := make_interval(hours => 24);
DECLARE v_full uuid[];
DECLARE v_full_ends timestamptz[];
DECLARE v_fast uuid[];
DECLARE v_fast_ends timestamptz[];
DECLARE v_later uuid[];
DECLARE v_later_ends timestamptz[];
DECLARE v_locked uuid[];
DECLARE v_locked_ends jsonb;
DECLARE v_skipped uuid[];
DECLARE v_skipped_ends timestamptz[];
BEGIN
  IF p_task_ids IS NULL OR cardinality(p_task_ids) = 0 THEN
    RETURN '{}'::uuid[];
  END IF;
  SELECT make_interval(hours => 24 * policy.task_identity_retention_days),
         make_interval(hours => 24 * policy.terminal_outcome_retention_days)
    INTO v_identity_window, v_outcome_window
    FROM workhorse.retention_policy policy WHERE policy.singleton;
  -- v_full: the full-tier ends that the current windows make relevant. They go to held_until.
  -- v_fast: each fast-tier end. v_later: the full-tier ends that only a shorter window makes
  -- relevant. These two go to terminal_hold_end.
  SELECT COALESCE(array_agg(needed.task_id ORDER BY needed.task_id)
                    FILTER (WHERE NOT needed.fast AND needed.relevant_now), '{}'::uuid[]),
         COALESCE(array_agg(needed.at ORDER BY needed.task_id)
                    FILTER (WHERE NOT needed.fast AND needed.relevant_now), '{}'::timestamptz[]),
         COALESCE(array_agg(needed.task_id ORDER BY needed.task_id) FILTER (WHERE needed.fast),
                  '{}'::uuid[]),
         COALESCE(array_agg(needed.at ORDER BY needed.task_id) FILTER (WHERE needed.fast),
                  '{}'::timestamptz[]),
         COALESCE(array_agg(needed.task_id ORDER BY needed.task_id)
                    FILTER (WHERE NOT needed.fast AND NOT needed.relevant_now), '{}'::uuid[]),
         COALESCE(array_agg(needed.at ORDER BY needed.task_id)
                    FILTER (WHERE NOT needed.fast AND NOT needed.relevant_now), '{}'::timestamptz[])
    INTO v_full, v_full_ends, v_fast, v_fast_ends, v_later, v_later_ends
    FROM (
      SELECT ended.task_id, ended.at, terminal.fast,
             COALESCE(
               workhorse.terminal_hold_end_internal_v1(
                 ended.at, identity.created_at + v_identity_window
               ),
               workhorse.terminal_hold_end_internal_v1(
                 ended.at, terminal.finished_at + v_outcome_window
               )
             ) IS NOT NULL AS relevant_now
        FROM (
          SELECT hold.task_id, max(hold.at) AS at
            FROM unnest(p_task_ids, p_hold_ends) AS hold(task_id, at)
           WHERE hold.task_id IS NOT NULL AND hold.at IS NOT NULL
           GROUP BY hold.task_id
        ) ended
        CROSS JOIN LATERAL (
          SELECT outcome.finished_at, outcome.held_until, false AS fast
            FROM workhorse.task_outcome outcome WHERE outcome.task_id = ended.task_id
          UNION ALL
          SELECT fast.finished_at, NULL::timestamptz, true
            FROM workhorse.fast_task_outcome fast WHERE fast.task_id = ended.task_id
          LIMIT 1
        ) terminal
        CROSS JOIN LATERAL (
          SELECT task.created_at FROM workhorse.task task WHERE task.id = ended.task_id LIMIT 1
        ) identity
       WHERE (terminal.held_until IS NULL OR terminal.held_until < ended.at)
         AND COALESCE(
               workhorse.terminal_hold_end_internal_v1(
                 ended.at, identity.created_at + v_shortest_window
               ),
               workhorse.terminal_hold_end_internal_v1(
                 ended.at, terminal.finished_at + v_shortest_window
               )
             ) IS NOT NULL
    ) needed;
  IF cardinality(v_fast) > 0 THEN
    PERFORM workhorse.keep_terminal_hold_ends_internal_v1(v_fast, v_fast_ends, 'fast');
  END IF;
  IF cardinality(v_later) > 0 THEN
    PERFORM workhorse.keep_terminal_hold_ends_internal_v1(v_later, v_later_ends, 'full');
  END IF;
  IF cardinality(v_full) = 0 THEN
    RETURN '{}'::uuid[];
  END IF;
  -- One lookup and one lock attempt for each task, in task order. The ends of the locked tasks go
  -- into one JSON object, so the update reads the end of each row by its key and needs no join.
  SELECT COALESCE(array_agg(ended.task_id ORDER BY ended.task_id), '{}'::uuid[]),
         COALESCE(jsonb_object_agg(ended.task_id::text, ended.at), '{}'::jsonb)
    INTO v_locked, v_locked_ends
    FROM unnest(v_full, v_full_ends) AS ended(task_id, at)
    CROSS JOIN LATERAL (
      SELECT outcome.task_id
        FROM workhorse.task_outcome outcome
       WHERE outcome.task_id = ended.task_id
         FOR NO KEY UPDATE OF outcome SKIP LOCKED
    ) locked;
  IF cardinality(v_locked) > 0 THEN
    UPDATE workhorse.task_outcome outcome
       SET held_until = GREATEST(
             outcome.held_until, (v_locked_ends->>outcome.task_id::text)::timestamptz
           )
     WHERE outcome.task_id = ANY(v_locked);
  END IF;
  IF cardinality(v_locked) = cardinality(v_full) THEN
    RETURN '{}'::uuid[];
  END IF;
  -- The tasks that it could not lock: one grouping over both lists.
  SELECT COALESCE(array_agg(marked.task_id ORDER BY marked.task_id), '{}'::uuid[]),
         COALESCE(array_agg(marked.at ORDER BY marked.task_id), '{}'::timestamptz[])
    INTO v_skipped, v_skipped_ends
    FROM (
      SELECT side.task_id, max(side.at) AS at
        FROM (
          SELECT needed.task_id, needed.at, false AS locked
            FROM unnest(v_full, v_full_ends) AS needed(task_id, at)
          UNION ALL
          SELECT locked.task_id, NULL::timestamptz, true
            FROM unnest(v_locked) AS locked(task_id)
        ) side
       GROUP BY side.task_id
      HAVING NOT bool_or(side.locked)
    ) marked;
  IF p_keep_locked THEN
    PERFORM workhorse.keep_terminal_hold_ends_internal_v1(v_skipped, v_skipped_ends, 'full');
  END IF;
  RETURN v_skipped;
END;
$$;

-- The terminal rows at the start of the retention indexes (ADR 0122): the terminal tasks among the
-- first five rows of task_created_retention_idx, and the tasks of the first five rows of each
-- outcome retention index. Each part takes five index rows first and then looks up the other side,
-- so a live task without an outcome is one of the five rows and does not make the part read further.
-- queue_health_v1 reads its oldest terminal identity and its terminal_cleanup_owed_since here, so
-- neither read grows with the live tasks before the first terminal task (SM-2051).
CREATE OR REPLACE FUNCTION workhorse.terminal_row_sample_internal_v1()
RETURNS TABLE (created_at timestamptz, finished_at timestamptz)
LANGUAGE sql
STABLE
AS $$
  SELECT first.created_at, terminal.finished_at
    FROM (
      SELECT task.id, task.created_at FROM workhorse.task task
       ORDER BY task.created_at, task.id LIMIT 5
    ) first
    CROSS JOIN LATERAL (
      SELECT outcome.finished_at FROM workhorse.task_outcome outcome
       WHERE outcome.task_id = first.id
      UNION ALL
      SELECT fast.finished_at FROM workhorse.fast_task_outcome fast
       WHERE fast.task_id = first.id
      LIMIT 1
    ) terminal
  UNION ALL
  SELECT identity.created_at, first.finished_at
    FROM (
      (SELECT outcome.task_id, outcome.finished_at
         FROM workhorse.task_outcome outcome
        ORDER BY outcome.finished_at, outcome.task_id LIMIT 5)
      UNION ALL
      (SELECT outcome.task_id, outcome.finished_at
         FROM workhorse.fast_task_outcome outcome
        ORDER BY outcome.finished_at, outcome.task_id LIMIT 5)
    ) first
    CROSS JOIN LATERAL (
      SELECT task.created_at FROM workhorse.task task
       WHERE task.id = first.task_id LIMIT 1
    ) identity;
$$;

-- Delete expired enqueue keys. A debounce key stays while its task is ready or scheduled, so a
-- same-key request after the window still finds the pending task and returns non_replaceable with
-- window_elapsed_pending. A later pass deletes the key when the task is active or terminal. When the
-- expiry moves the due instant of a full-tier terminal task, as terminal_hold_end_internal_v1
-- decides, the statement records it in task_outcome.held_until, through
-- record_terminal_hold_ends_internal_v1. Queue health then counts the task from the end of that hold
-- after the key is gone (ADR 0122). The statement takes the keys and those outcomes with SKIP LOCKED,
-- so it never waits. It deletes the keys of such a task only after the write. If another transaction
-- holds the outcome, the keys stay for a later pass, and health counts the task from their expiry. A
-- key whose task needs no write goes as before.
--
-- Each call examines at most p_limit expired keys, in the order of enqueue_idempotency_expiry_idx
-- (SM-2051). enqueue_key_prune_position keeps two walks. The main walk starts after its position. If
-- fewer keys follow, it continues from the oldest expired key up to that position. A main call that
-- examines p_limit keys stores its last key, and a main call that examines fewer keys removes the
-- position. While the main walk has a position, the calls alternate: a main call, then a sweep call.
-- A sweep starts at the oldest key and stops at the main position of the moment when it started. A
-- sweep call stores its last key. When a sweep call reaches that stop, or examines fewer than p_limit
-- keys, the next sweep starts again from the oldest key. A sweep call that examines fewer than p_limit
-- keys gives the rest of the limit to the main walk, so a sweep that finds few keys does not end a
-- backlog of keys that the phase can delete. Thus a run of debounce keys that the phase keeps does
-- not make one call read more keys. A key that the main walk passed, for example a
-- debounce key whose task finished later, goes in the next whole sweep, also while later keys fill
-- each main call.
CREATE OR REPLACE FUNCTION workhorse.prune_enqueue_idempotency_v1(
  p_before timestamptz, p_limit integer
) RETURNS integer
LANGUAGE plpgsql
AS $$
DECLARE v_count integer := 0;
DECLARE v_rows tid[];
DECLARE v_purge_count integer := 0;
DECLARE v_purge_retention_days integer;
DECLARE v_after_at timestamptz;
DECLARE v_after_scope text;
DECLARE v_after_hash bytea;
DECLARE v_sweep_at timestamptz;
DECLARE v_sweep_scope text;
DECLARE v_sweep_hash bytea;
DECLARE v_until_at timestamptz;
DECLARE v_until_scope text;
DECLARE v_until_hash bytea;
DECLARE v_sweep boolean;
DECLARE v_wrapped boolean;
DECLARE v_examined integer;
DECLARE v_swept integer;
DECLARE v_sweep_last_at timestamptz;
DECLARE v_sweep_last_scope text;
DECLARE v_sweep_last_hash bytea;
DECLARE v_last_at timestamptz;
DECLARE v_last_scope text;
DECLARE v_last_hash bytea;
BEGIN
  IF p_before IS NULL OR NOT isfinite(p_before) THEN
    RAISE EXCEPTION 'idempotency cutoff is required';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100000 THEN
    RAISE EXCEPTION 'idempotency prune limit must be between 1 and 100000';
  END IF;
  -- Only a maintenance call writes the position, so two calls wait only for each other.
  INSERT INTO workhorse.enqueue_key_prune_position(singleton) VALUES (true)
  ON CONFLICT (singleton) DO NOTHING;
  SELECT position.expires_at, position.idempotency_scope, position.idempotency_key_hash,
         position.sweep_expires_at, position.sweep_idempotency_scope,
         position.sweep_idempotency_key_hash,
         position.sweep_until_expires_at, position.sweep_until_idempotency_scope,
         position.sweep_until_idempotency_key_hash,
         position.sweep_next AND position.expires_at IS NOT NULL
    INTO v_after_at, v_after_scope, v_after_hash, v_sweep_at, v_sweep_scope, v_sweep_hash,
         v_until_at, v_until_scope, v_until_hash, v_sweep
    FROM workhorse.enqueue_key_prune_position position WHERE position.singleton FOR UPDATE;
  IF v_sweep AND (v_sweep_at IS NULL OR v_until_at IS NULL) THEN
    -- A new sweep starts at the oldest key and stops at the current main position.
    v_sweep_at := NULL;
    v_sweep_scope := NULL;
    v_sweep_hash := NULL;
    v_until_at := v_after_at;
    v_until_scope := v_after_scope;
    v_until_hash := v_after_hash;
  END IF;
  WITH sweep AS MATERIALIZED (
    -- The sweep walk: the keys after the sweep position, up to the stop of this sweep.
    SELECT idempotency.expires_at, idempotency.idempotency_scope AS scope,
           idempotency.idempotency_key_hash AS key_hash, true AS swept, false AS wrapped
      FROM workhorse.enqueue_idempotency idempotency
     WHERE v_sweep
       AND idempotency.expires_at <= p_before
       AND (idempotency.expires_at, idempotency.idempotency_scope, idempotency.idempotency_key_hash)
           > (COALESCE(v_sweep_at, '-infinity'::timestamptz), COALESCE(v_sweep_scope, ''),
              COALESCE(v_sweep_hash, ''::bytea))
       AND (idempotency.expires_at, idempotency.idempotency_scope, idempotency.idempotency_key_hash)
           <= (v_until_at, v_until_scope, v_until_hash)
     ORDER BY idempotency.expires_at, idempotency.idempotency_scope,
              idempotency.idempotency_key_hash
     LIMIT p_limit
  ), after_position AS MATERIALIZED (
    -- The main walk takes the part of the limit that the sweep left. A null position starts at the
    -- oldest key. A stored key has a finite expiry and a scope that is not empty, so each stored key
    -- follows the lowest values.
    SELECT idempotency.expires_at, idempotency.idempotency_scope AS scope,
           idempotency.idempotency_key_hash AS key_hash, false AS swept, false AS wrapped
      FROM workhorse.enqueue_idempotency idempotency
     WHERE idempotency.expires_at <= p_before
       AND (idempotency.expires_at, idempotency.idempotency_scope, idempotency.idempotency_key_hash)
           > (COALESCE(v_after_at, '-infinity'::timestamptz), COALESCE(v_after_scope, ''),
              COALESCE(v_after_hash, ''::bytea))
     ORDER BY idempotency.expires_at, idempotency.idempotency_scope,
              idempotency.idempotency_key_hash
     LIMIT p_limit - (SELECT count(*) FROM sweep)
  ), before_position AS MATERIALIZED (
    -- Only a main call wraps. In a sweep call, the sweep already examined the oldest keys.
    SELECT idempotency.expires_at, idempotency.idempotency_scope AS scope,
           idempotency.idempotency_key_hash AS key_hash, false AS swept, true AS wrapped
      FROM workhorse.enqueue_idempotency idempotency
     WHERE NOT v_sweep AND v_after_at IS NOT NULL
       AND idempotency.expires_at <= p_before
       AND (idempotency.expires_at, idempotency.idempotency_scope, idempotency.idempotency_key_hash)
           <= (v_after_at, v_after_scope, v_after_hash)
     ORDER BY idempotency.expires_at, idempotency.idempotency_scope,
              idempotency.idempotency_key_hash
     LIMIT p_limit - (SELECT count(*) FROM after_position)
  ), slice AS MATERIALIZED (
    SELECT * FROM sweep
    UNION ALL
    SELECT * FROM after_position
    UNION ALL
    SELECT * FROM before_position
  ), candidates AS MATERIALIZED (
    -- One primary-key lookup and one lock attempt for each key of the slice. The lock tests the
    -- debounce condition again on the current row version. The scalar subquery stays one lookup of
    -- task_runtime for each debounce key. The planner can make an EXISTS test a scan of that table.
    SELECT locked.row_address, locked.task_id, locked.expires_at
      FROM slice
      CROSS JOIN LATERAL (
        SELECT idempotency.ctid AS row_address, idempotency.task_id, idempotency.expires_at
          FROM workhorse.enqueue_idempotency idempotency
         WHERE idempotency.idempotency_scope = slice.scope
           AND idempotency.idempotency_key_hash = slice.key_hash
           AND idempotency.expires_at <= p_before
           AND NOT (
             idempotency.coalescing_mode = 'debounce'
             AND COALESCE((
               SELECT runtime.state IN ('ready', 'scheduled')
                 FROM workhorse.task_runtime runtime
                WHERE runtime.task_id = idempotency.task_id
             ), false)
           )
           FOR UPDATE OF idempotency SKIP LOCKED
      ) locked
  ), blocked AS MATERIALIZED (
    -- The tasks whose outcome needs the write but another transaction locks.
    SELECT workhorse.record_terminal_hold_ends_internal_v1(
             array_agg(candidates.task_id), array_agg(candidates.expires_at), false
           ) AS task_ids
      FROM candidates
  ), removable AS MATERIALIZED (
    -- One window by task marks the keys of a blocked task, so no row searches the array.
    SELECT marked.row_address
      FROM (
        SELECT side.row_address, side.key,
               bool_or(side.blocked) OVER (PARTITION BY side.task_id) AS blocked
          FROM (
            SELECT candidates.row_address, candidates.task_id, true AS key, false AS blocked
              FROM candidates
            UNION ALL
            SELECT NULL::tid, held.task_id, false, true
              FROM blocked CROSS JOIN unnest(blocked.task_ids) AS held(task_id)
          ) side
      ) marked
     WHERE marked.key AND NOT marked.blocked
  )
  SELECT (SELECT COALESCE(array_agg(removable.row_address), '{}'::tid[]) FROM removable),
         (SELECT count(*)::integer FROM slice WHERE slice.swept),
         (SELECT count(*)::integer FROM slice WHERE NOT slice.swept),
         COALESCE((SELECT bool_or(slice.wrapped) FROM slice), false),
         swept_last.expires_at, swept_last.scope, swept_last.key_hash,
         main_last.expires_at, main_last.scope, main_last.key_hash
    INTO v_rows, v_swept, v_examined, v_wrapped, v_sweep_last_at, v_sweep_last_scope,
         v_sweep_last_hash, v_last_at, v_last_scope, v_last_hash
    FROM (SELECT 1) one
    LEFT JOIN LATERAL (
      SELECT slice.expires_at, slice.scope, slice.key_hash
        FROM slice WHERE slice.swept
       ORDER BY slice.expires_at DESC, slice.scope DESC, slice.key_hash DESC
       LIMIT 1
    ) swept_last ON true
    LEFT JOIN LATERAL (
      -- The last key of the main walk: the last wrapped key, or else the last key after the
      -- position.
      SELECT slice.expires_at, slice.scope, slice.key_hash
        FROM slice WHERE NOT slice.swept
       ORDER BY slice.wrapped DESC, slice.expires_at DESC, slice.scope DESC, slice.key_hash DESC
       LIMIT 1
    ) main_last ON true;
  IF v_sweep THEN
    -- A sweep that reached its stop, or examined fewer keys than the limit, is whole. The next
    -- sweep starts again from the oldest key.
    IF v_swept < p_limit OR (v_sweep_last_at, v_sweep_last_scope, v_sweep_last_hash)
                            >= (v_until_at, v_until_scope, v_until_hash) THEN
      v_sweep_last_at := NULL;
      v_sweep_last_scope := NULL;
      v_sweep_last_hash := NULL;
      v_until_at := NULL;
      v_until_scope := NULL;
      v_until_hash := NULL;
    END IF;
  END IF;
  IF p_limit - v_swept > 0 THEN
    -- The main walk ran with the rest of the limit. If it examined fewer keys than that rest, it
    -- reached the last expired key, so it starts again at the oldest key. A main walk that wrapped
    -- or removed its position examined the keys behind it, so the sweep starts again. While the main
    -- walk has a position, the next call is a sweep call.
    IF v_examined < p_limit - v_swept THEN
      v_last_at := NULL;
      v_last_scope := NULL;
      v_last_hash := NULL;
    END IF;
    IF v_last_at IS NULL OR v_wrapped THEN
      v_sweep_last_at := NULL;
      v_sweep_last_scope := NULL;
      v_sweep_last_hash := NULL;
      v_until_at := NULL;
      v_until_scope := NULL;
      v_until_hash := NULL;
    ELSIF NOT v_sweep THEN
      -- A main call keeps the sweep where the last sweep call left it.
      SELECT position.sweep_expires_at, position.sweep_idempotency_scope,
             position.sweep_idempotency_key_hash, position.sweep_until_expires_at,
             position.sweep_until_idempotency_scope, position.sweep_until_idempotency_key_hash
        INTO v_sweep_last_at, v_sweep_last_scope, v_sweep_last_hash, v_until_at, v_until_scope,
             v_until_hash
        FROM workhorse.enqueue_key_prune_position position WHERE position.singleton;
    END IF;
  ELSE
    -- The sweep used the whole limit, so the main walk keeps its position.
    v_last_at := v_after_at;
    v_last_scope := v_after_scope;
    v_last_hash := v_after_hash;
  END IF;
  UPDATE workhorse.enqueue_key_prune_position
     SET expires_at = v_last_at, idempotency_scope = v_last_scope,
         idempotency_key_hash = v_last_hash, sweep_expires_at = v_sweep_last_at,
         sweep_idempotency_scope = v_sweep_last_scope,
         sweep_idempotency_key_hash = v_sweep_last_hash, sweep_until_expires_at = v_until_at,
         sweep_until_idempotency_scope = v_until_scope,
         sweep_until_idempotency_key_hash = v_until_hash,
         sweep_next = v_last_at IS NOT NULL AND (NOT v_sweep OR p_limit - v_swept > 0)
   WHERE singleton;
  -- The delete finds the locked keys by ctid, so its reads grow with the batch, not with the
  -- table. A join on the key let a generic plan read the whole table. The lock keeps each ctid
  -- until the delete. The delete is a separate statement. An update can commit after the snapshot
  -- of the lock statement. The lock then gives the ctid of the new row version, and only a later
  -- snapshot sees that version.
  IF cardinality(v_rows) > 0 THEN
    DELETE FROM workhorse.enqueue_idempotency idempotency WHERE idempotency.ctid = ANY(v_rows);
    GET DIAGNOSTICS v_count = ROW_COUNT;
  END IF;
  SELECT task_identity_retention_days INTO v_purge_retention_days
    FROM workhorse.retention_policy WHERE singleton;
  IF v_purge_retention_days IS NOT NULL THEN
    WITH candidates AS MATERIALIZED (
      SELECT request_id_hash
        FROM workhorse.queue_purge_request
       WHERE requested_at < p_before - make_interval(hours => 24 * v_purge_retention_days)
       ORDER BY requested_at, request_id_hash
       FOR UPDATE SKIP LOCKED
       LIMIT p_limit
    )
    DELETE FROM workhorse.queue_purge_request request USING candidates
     WHERE request.request_id_hash = candidates.request_id_hash;
    GET DIAGNOSTICS v_purge_count = ROW_COUNT;
  END IF;
  RETURN v_count + v_purge_count;
END;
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
              SELECT task_id, state, run_at, ready_at, wait_name, expires_at, deadline_at,
                     attempt_timeout_at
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
              FROM workhorse.task_signal_wait signal
              JOIN workhorse.task_runtime runtime
                ON runtime.task_id = signal.task_id
               AND runtime.state = 'scheduled'
               AND runtime.wait_name = signal.signal_name
               AND runtime.current_attempt = signal.attempt
             WHERE signal.delivered_at IS NULL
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
              FROM workhorse.task_signal_wait signal
              JOIN workhorse.task_runtime runtime
                ON runtime.task_id = signal.task_id
               AND runtime.state = 'scheduled'
               AND runtime.wait_name = signal.signal_name
               AND runtime.current_attempt = signal.attempt
             WHERE signal.delivered_at IS NULL AND runtime.deadline_at <= v_now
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
          SELECT * FROM workhorse.budget_status_v1(ARRAY[]::text[])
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
