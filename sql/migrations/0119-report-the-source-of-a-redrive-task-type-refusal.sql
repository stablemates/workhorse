-- workhorse-migration: {"kind":"additive"}

-- A dry run must not offer a copy that execution refuses. Check the retained request
-- first, as execution does. Keep the signatures, statuses and SQLSTATEs (ADR 0109).
-- Identify the source without returning the stored task type (ADR 0133).

CREATE OR REPLACE FUNCTION workhorse.redrive_v1(
  p_source_task_id uuid,
  p_requested_by text,
  p_reason text,
  p_request_id text
) RETURNS TABLE (
  status text, source_task_id uuid, target_task_id uuid, source_state text,
  target_state text, requested_at timestamptz
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_diagnostic text;
  v_task workhorse.task%ROWTYPE;
  v_source_state text;
  v_source_attempt integer;
  v_target_fast boolean;
  v_existing workhorse.task_redrive%ROWTYPE;
  v_fingerprint jsonb;
  v_conflicting_fields text[];
  v_request_id_hash bytea;
  v_request_id_preview text;
  v_request_id_digest text;
  v_request_id_length integer;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF p_source_task_id IS NULL THEN RAISE EXCEPTION 'source_task_id is required'; END IF;
  IF p_requested_by IS NULL OR p_requested_by = '' OR char_length(p_requested_by) > 200 THEN
    RAISE EXCEPTION 'requested_by must contain between 1 and 200 characters';
  END IF;
  IF p_reason IS NULL OR p_reason = '' OR char_length(p_reason) > 2000 THEN
    RAISE EXCEPTION 'reason must contain between 1 and 2000 characters';
  END IF;
  IF p_request_id IS NULL OR p_request_id = '' OR octet_length(p_request_id) > 512 THEN
    RAISE EXCEPTION 'request_id must contain between 1 and 512 UTF-8 bytes';
  END IF;

  v_fingerprint := jsonb_build_object('requestedBy', p_requested_by, 'reason', p_reason);
  v_request_id_hash := sha256(convert_to(p_request_id, 'UTF8'));
  v_request_id_digest := left(encode(v_request_id_hash, 'hex'), 12);
  v_request_id_length := char_length(p_request_id);
  v_request_id_preview := CASE
    WHEN v_request_id_length <= 4 THEN repeat('•', v_request_id_length)
    WHEN v_request_id_length <= 8 THEN left(p_request_id, 2) || '…' || right(p_request_id, 2)
    ELSE left(p_request_id, 8) || '…' || right(p_request_id, 4)
  END;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'workhorse:redrive:' || p_source_task_id::text || ':' || p_request_id, 0
  ));

  SELECT * INTO v_existing FROM workhorse.task_redrive redrive
   WHERE redrive.source_task_id = p_source_task_id
     AND redrive.request_id_hash = v_request_id_hash;
  IF FOUND THEN
    IF v_existing.request_fingerprint <> v_fingerprint THEN
      SELECT COALESCE(array_agg(field ORDER BY field COLLATE "C"), '{}')
        INTO v_conflicting_fields
        FROM jsonb_object_keys(v_fingerprint) field
       WHERE v_existing.request_fingerprint->field IS DISTINCT FROM v_fingerprint->field;
      v_diagnostic := jsonb_build_object(
        'sourceTaskId', p_source_task_id,
        'existingTargetTaskId', v_existing.target_task_id,
        'requestIdPreview', v_request_id_preview,
        'requestIdDigest', v_request_id_digest,
        'requestIdLength', v_request_id_length,
        'conflictingFields', to_jsonb(v_conflicting_fields),
        'storedRequestDigest', workhorse.sha256_hex_v1(v_existing.request_fingerprint::text),
        'rejectedRequestDigest', workhorse.sha256_hex_v1(v_fingerprint::text)
      )::text;
      RAISE EXCEPTION USING
        ERRCODE = 'P1002',
        MESSAGE = 'redrive request conflict with a retained request',
        DETAIL = v_diagnostic,
        HINT = v_diagnostic;
    END IF;
    RETURN QUERY
    SELECT 'replayed'::text, p_source_task_id, v_existing.target_task_id,
           'failed'::text,
           COALESCE(runtime.state, outcome.state), v_existing.requested_at
      FROM (VALUES (1)) singleton(value)
      LEFT JOIN LATERAL (
        SELECT full_runtime.state FROM workhorse.task_runtime full_runtime
         WHERE full_runtime.task_id = v_existing.target_task_id
        UNION ALL
        SELECT fast_runtime.state FROM workhorse.fast_task_runtime fast_runtime
         WHERE fast_runtime.task_id = v_existing.target_task_id
      ) runtime ON true
      LEFT JOIN LATERAL (
        SELECT full_outcome.state FROM workhorse.task_outcome full_outcome
         WHERE full_outcome.task_id = v_existing.target_task_id
        UNION ALL
        SELECT fast_outcome.state FROM workhorse.fast_task_outcome fast_outcome
         WHERE fast_outcome.task_id = v_existing.target_task_id
      ) outcome ON true;
    RETURN;
  END IF;

  SELECT task.* INTO v_task FROM workhorse.task task
   WHERE task.id = p_source_task_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RETURN QUERY VALUES ('not_found'::text, p_source_task_id, NULL::uuid, NULL::text, NULL::text, NULL::timestamptz);
    RETURN;
  END IF;
  -- A task has its outcome in exactly one of the two tables, depending on its tier at enqueue.
  SELECT outcome.state, outcome.current_attempt INTO v_source_state, v_source_attempt
    FROM workhorse.task_outcome outcome
   WHERE outcome.task_id = p_source_task_id FOR SHARE;
  IF NOT FOUND THEN
    SELECT outcome.state, outcome.attempt INTO v_source_state, v_source_attempt
      FROM workhorse.fast_task_outcome outcome
     WHERE outcome.task_id = p_source_task_id FOR SHARE;
  END IF;
  IF v_source_state IS DISTINCT FROM 'failed' THEN
    RETURN QUERY VALUES (
      'not_failed'::text, p_source_task_id, NULL::uuid,
      COALESCE(
        v_source_state,
        (SELECT runtime.state FROM workhorse.task_runtime runtime
          WHERE runtime.task_id = p_source_task_id),
        (SELECT runtime.state FROM workhorse.fast_task_runtime runtime
          WHERE runtime.task_id = p_source_task_id)
      ),
      NULL::text, NULL::timestamptz
    );
    RETURN;
  END IF;

  -- A redrive writes a new task with the type of its source, so it refuses a type that an enqueue
  -- refuses (ADR 0133). A source that an earlier release accepted can have a longer type.
  IF octet_length(v_task.task_type) > 256 THEN
    v_diagnostic := jsonb_build_object('redriveSourceTaskId', p_source_task_id,
                                       'actualBytes', octet_length(v_task.task_type))::text;
    RAISE EXCEPTION 'task type must contain at most 256 UTF-8 bytes' USING
      DETAIL = v_diagnostic,
      HINT = v_diagnostic;
  END IF;

  -- The copy takes the queue's current tier, not the source's. A queue that moved to the fast tier
  -- cannot accept a copy that carries a full-tier feature.
  v_target_fast := cardinality(workhorse.lock_queue_tiers_v1(ARRAY[v_task.queue_name])) > 0;
  IF v_target_fast AND v_task.concurrency_key IS NOT NULL THEN
    PERFORM workhorse.reject_fast_feature_v1(v_task.queue_name, 'concurrency keys');
  ELSIF v_target_fast AND v_task.budget_name IS NOT NULL THEN
    PERFORM workhorse.reject_fast_feature_v1(v_task.queue_name, 'budgets');
  END IF;

  target_task_id := gen_random_uuid();
  INSERT INTO workhorse.task(
    id, queue_name, task_type, concurrency_key, priority, payload, contract_version,
    payload_max_bytes, result_max_bytes,
    payload_redact_keys, result_redact_keys, tags, max_attempts, retry_policy,
    deadline_at, execution_timeout_ms, budget_name
  ) VALUES (
    target_task_id, v_task.queue_name, v_task.task_type, v_task.concurrency_key, v_task.priority,
    v_task.payload, v_task.contract_version,
    v_task.payload_max_bytes, v_task.result_max_bytes,
    v_task.payload_redact_keys, v_task.result_redact_keys, v_task.tags,
    v_task.max_attempts, v_task.retry_policy, NULL, v_task.execution_timeout_ms, v_task.budget_name
  );
  IF v_target_fast THEN
    INSERT INTO workhorse.fast_task_runtime(
      task_id, queue_name, task_type, state, priority, run_at, sequence, payload, contract_version,
      result_max_bytes, redact, retry_policy, max_attempts, execution_timeout_ms, enqueued_at
    ) VALUES (
      target_task_id, v_task.queue_name, v_task.task_type, 'ready', v_task.priority, v_now,
      nextval('workhorse.ready_sequence_seq'), v_task.payload, v_task.contract_version,
      v_task.result_max_bytes,
      cardinality(v_task.payload_redact_keys) > 0 OR cardinality(v_task.result_redact_keys) > 0,
      v_task.retry_policy, v_task.max_attempts, v_task.execution_timeout_ms, v_now
    );
  ELSE
    INSERT INTO workhorse.task_runtime(
      task_id, queue_name, concurrency_key, priority, state, current_attempt, run_at, ready_at, sequence,
      deadline_at, budget_name
    ) VALUES (
      target_task_id, v_task.queue_name, v_task.concurrency_key, v_task.priority, 'ready', 1, v_now, v_now,
      nextval('workhorse.ready_sequence_seq'), NULL, v_task.budget_name
    );
  END IF;
  INSERT INTO workhorse.task_redrive(
    source_task_id, target_task_id, request_id_hash, request_id_preview,
    request_id_digest, request_id_length, requested_by, reason,
    request_fingerprint, source_state, target_initial_state, requested_at
  ) VALUES (
    p_source_task_id, target_task_id, v_request_id_hash, v_request_id_preview,
    v_request_id_digest, v_request_id_length, p_requested_by, p_reason,
    v_fingerprint, 'failed', 'ready', v_now
  );
  -- The history foreign key keeps the source identity while this event is retained. Semantic
  -- terminal evidence and its materialization watermark remain immutable.
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
    VALUES (p_source_task_id, v_source_attempt, 'redriven', jsonb_build_object(
      'target_task_id', target_task_id,
      'request_id_preview', v_request_id_preview,
      'request_id_digest', v_request_id_digest,
      'request_id_length', v_request_id_length,
      'requested_by', p_requested_by, 'reason', p_reason, 'requested_at', v_now
    ));
  INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
    VALUES (target_task_id, 1, 'redrive_created', jsonb_build_object(
      'source_task_id', p_source_task_id,
      'request_id_preview', v_request_id_preview,
      'request_id_digest', v_request_id_digest,
      'request_id_length', v_request_id_length,
      'requested_by', p_requested_by, 'reason', p_reason, 'requested_at', v_now,
      'state', 'ready', 'priority', v_task.priority
    ));
  PERFORM pg_notify('workhorse_tasks', v_task.queue_name);
  RETURN QUERY VALUES (
    'redriven'::text, p_source_task_id, target_task_id, 'failed'::text, 'ready'::text, v_now
  );
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.redrive_many_v1(
  p_filter jsonb,
  p_limit integer,
  p_dry_run boolean,
  p_requested_by text,
  p_reason text,
  p_request_id text,
  p_cursor_finished_at timestamptz DEFAULT NULL,
  p_cursor_task_id uuid DEFAULT NULL
) RETURNS TABLE (
  ordinal integer, status text, source_task_id uuid, target_task_id uuid,
  source_state text, target_state text, requested_at timestamptz,
  source_finished_at_cursor text, has_more boolean
)
LANGUAGE plpgsql
AS $$
DECLARE
  v_filter jsonb := COALESCE(p_filter, '{}'::jsonb);
  v_tags text[];
  v_finished_after timestamptz;
  v_finished_before timestamptz;
  v_candidate record;
  v_request_id_hash bytea;
  v_fingerprint jsonb;
  v_conflicting_fields text[];
  v_diagnostic text;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'bulk redrive limit must be between 1 and 1000';
  END IF;
  IF (p_cursor_finished_at IS NULL) <> (p_cursor_task_id IS NULL) THEN
    RAISE EXCEPTION 'bulk redrive cursor requires both finished_at and task_id';
  END IF;
  IF p_cursor_finished_at IS NOT NULL AND NOT isfinite(p_cursor_finished_at) THEN
    RAISE EXCEPTION 'bulk redrive cursor finished_at must be finite';
  END IF;
  IF p_dry_run IS NULL THEN RAISE EXCEPTION 'bulk redrive dry_run is required'; END IF;
  -- Validate attribution even for an empty selection and dry runs.
  IF p_requested_by IS NULL OR p_requested_by = '' OR char_length(p_requested_by) > 200 THEN
    RAISE EXCEPTION 'requested_by must contain between 1 and 200 characters';
  END IF;
  IF p_reason IS NULL OR p_reason = '' OR char_length(p_reason) > 2000 THEN
    RAISE EXCEPTION 'reason must contain between 1 and 2000 characters';
  END IF;
  IF p_request_id IS NULL OR p_request_id = '' OR octet_length(p_request_id) > 512 THEN
    RAISE EXCEPTION 'request_id must contain between 1 and 512 UTF-8 bytes';
  END IF;
  IF jsonb_typeof(v_filter) <> 'object'
     OR v_filter - ARRAY['queue', 'type', 'tags', 'errorName', 'finishedAfter', 'finishedBefore']
        <> '{}'::jsonb THEN
    RAISE EXCEPTION 'bulk redrive filter must be an object containing only queue, type, tags, errorName, finishedAfter, and finishedBefore';
  END IF;
  IF v_filter ? 'queue' AND (
       jsonb_typeof(v_filter->'queue') <> 'string' OR v_filter->>'queue' = ''
     ) THEN RAISE EXCEPTION 'bulk redrive queue filter must be a non-empty string'; END IF;
  IF v_filter ? 'type' AND (
       jsonb_typeof(v_filter->'type') <> 'string' OR v_filter->>'type' = ''
     ) THEN RAISE EXCEPTION 'bulk redrive type filter must be a non-empty string'; END IF;
  IF v_filter ? 'errorName' AND (
       jsonb_typeof(v_filter->'errorName') <> 'string' OR v_filter->>'errorName' = ''
     ) THEN RAISE EXCEPTION 'bulk redrive errorName filter must be a non-empty string'; END IF;
  IF v_filter ? 'tags' THEN
    IF jsonb_typeof(v_filter->'tags') <> 'array' THEN
      RAISE EXCEPTION 'bulk redrive tags filter must be an array';
    END IF;
    SELECT COALESCE(array_agg(value), '{}') INTO v_tags
      FROM jsonb_array_elements_text(v_filter->'tags') tag(value);
    IF NOT workhorse.valid_tags_v1(v_tags) THEN
      RAISE EXCEPTION 'bulk redrive tags filter must contain at most 20 non-empty tags of at most 100 characters';
    END IF;
  END IF;
  IF v_filter ? 'finishedAfter' THEN
    IF jsonb_typeof(v_filter->'finishedAfter') <> 'string' THEN
      RAISE EXCEPTION 'bulk redrive finishedAfter filter must be a timestamp string';
    END IF;
    v_finished_after := (v_filter->>'finishedAfter')::timestamptz;
    IF NOT isfinite(v_finished_after) THEN RAISE EXCEPTION 'bulk redrive finishedAfter must be finite'; END IF;
  END IF;
  IF v_filter ? 'finishedBefore' THEN
    IF jsonb_typeof(v_filter->'finishedBefore') <> 'string' THEN
      RAISE EXCEPTION 'bulk redrive finishedBefore filter must be a timestamp string';
    END IF;
    v_finished_before := (v_filter->>'finishedBefore')::timestamptz;
    IF NOT isfinite(v_finished_before) THEN RAISE EXCEPTION 'bulk redrive finishedBefore must be finite'; END IF;
  END IF;
  IF v_finished_after IS NOT NULL AND v_finished_before IS NOT NULL
     AND v_finished_after >= v_finished_before THEN
    RAISE EXCEPTION 'bulk redrive finishedAfter must be earlier than finishedBefore';
  END IF;

  IF p_dry_run THEN
    v_request_id_hash := sha256(convert_to(p_request_id, 'UTF8'));
    v_fingerprint := jsonb_build_object('requestedBy', p_requested_by, 'reason', p_reason);
  END IF;
  ordinal := 0;
  FOR v_candidate IN
    WITH candidates AS MATERIALIZED (
      SELECT outcome.task_id, outcome.finished_at,
             CASE WHEN p_dry_run THEN octet_length(task.task_type) END AS type_bytes
        FROM (
          SELECT full_outcome.task_id, full_outcome.finished_at, full_outcome.error
            FROM workhorse.task_outcome full_outcome
           WHERE full_outcome.state = 'failed'
          UNION ALL
          SELECT fast_outcome.task_id, fast_outcome.finished_at, fast_outcome.error
            FROM workhorse.fast_task_outcome fast_outcome
           WHERE fast_outcome.state = 'failed'
        ) outcome
        JOIN workhorse.task task ON task.id = outcome.task_id
       WHERE true
         AND (NOT (v_filter ? 'queue') OR task.queue_name = v_filter->>'queue')
         AND (NOT (v_filter ? 'type') OR task.task_type = v_filter->>'type')
         AND (v_tags IS NULL OR task.tags @> v_tags)
         AND (NOT (v_filter ? 'errorName') OR outcome.error->>'name' = v_filter->>'errorName')
         AND (v_finished_after IS NULL OR outcome.finished_at >= v_finished_after)
         AND (v_finished_before IS NULL OR outcome.finished_at < v_finished_before)
         AND (p_cursor_finished_at IS NULL OR
              (outcome.finished_at, outcome.task_id) > (p_cursor_finished_at, p_cursor_task_id))
       ORDER BY outcome.finished_at, outcome.task_id
       LIMIT p_limit + 1
    )
    SELECT candidate.task_id, candidate.finished_at, candidate.type_bytes,
           redrive.target_task_id, redrive.request_fingerprint, redrive.request_id_preview,
           redrive.request_id_digest, redrive.request_id_length,
           (SELECT count(*) FROM candidates) > p_limit AS has_more
      FROM candidates candidate
      LEFT JOIN workhorse.task_redrive redrive
        ON p_dry_run AND redrive.source_task_id = candidate.task_id
       AND redrive.request_id_hash = v_request_id_hash
     ORDER BY candidate.finished_at, candidate.task_id
     LIMIT p_limit
  LOOP
    ordinal := ordinal + 1;
    IF p_dry_run THEN
      IF v_candidate.request_fingerprint <> v_fingerprint THEN
        SELECT COALESCE(array_agg(field ORDER BY field COLLATE "C"), '{}')
          INTO v_conflicting_fields
          FROM jsonb_object_keys(v_fingerprint) field
         WHERE v_candidate.request_fingerprint->field IS DISTINCT FROM v_fingerprint->field;
        v_diagnostic := jsonb_build_object(
          'sourceTaskId', v_candidate.task_id,
          'existingTargetTaskId', v_candidate.target_task_id,
          'requestIdPreview', v_candidate.request_id_preview,
          'requestIdDigest', v_candidate.request_id_digest,
          'requestIdLength', v_candidate.request_id_length,
          'conflictingFields', to_jsonb(v_conflicting_fields),
          'storedRequestDigest', workhorse.sha256_hex_v1(v_candidate.request_fingerprint::text),
          'rejectedRequestDigest', workhorse.sha256_hex_v1(v_fingerprint::text)
        )::text;
        RAISE EXCEPTION USING
          ERRCODE = 'P1002',
          MESSAGE = 'redrive request conflict with a retained request',
          DETAIL = v_diagnostic,
          HINT = v_diagnostic;
      ELSIF v_candidate.target_task_id IS NULL AND v_candidate.type_bytes > 256 THEN
        v_diagnostic := jsonb_build_object('redriveSourceTaskId', v_candidate.task_id,
                                           'actualBytes', v_candidate.type_bytes)::text;
        RAISE EXCEPTION 'task type must contain at most 256 UTF-8 bytes' USING
          DETAIL = v_diagnostic,
          HINT = v_diagnostic;
      END IF;
      status := 'eligible';
      source_task_id := v_candidate.task_id;
      target_task_id := NULL;
      source_state := 'failed';
      target_state := NULL;
      requested_at := NULL;
      source_finished_at_cursor := to_char(
        v_candidate.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
      );
      has_more := v_candidate.has_more;
      RETURN NEXT;
    ELSE
      RETURN QUERY
      SELECT ordinal, result.status, result.source_task_id, result.target_task_id,
             result.source_state, result.target_state, result.requested_at,
             to_char(
               v_candidate.finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
             ),
             v_candidate.has_more
        FROM workhorse.redrive_v1(
          v_candidate.task_id, p_requested_by, p_reason, p_request_id
        ) result;
    END IF;
  END LOOP;
END;
$$;
