-- workhorse-migration: {"kind":"additive"}

LOCK TABLE workhorse.task, workhorse.task_runtime, workhorse.fast_task_runtime IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  v_index text;
BEGIN
  FOREACH v_index IN ARRAY ARRAY[
    'workhorse.task_runtime_unversioned_ready_idx',
    'workhorse.task_runtime_versioned_ready_idx',
    'workhorse.task_runtime_handler_backlog_idx',
    'workhorse.fast_task_runtime_unversioned_ready_idx',
    'workhorse.fast_task_runtime_versioned_ready_idx',
    'workhorse.fast_task_runtime_handler_backlog_idx'
  ] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_index entry WHERE entry.indexrelid = to_regclass(v_index)
        AND (entry.indisvalid AND entry.indisready)
    ) THEN
      RAISE EXCEPTION USING ERRCODE = 'object_not_in_prerequisite_state',
        MESSAGE = format('%s is missing or invalid. Drop the invalid index concurrently if it exists. Recreate the index with its statement from migration 0127, then retry migration 0128.',
                         v_index);
    END IF;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.protect_handler_version_internal_v1()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.handler_version IS DISTINCT FROM OLD.handler_version OR
     (OLD.handler_version IS NOT NULL AND NEW.task_type COLLATE "C" IS DISTINCT FROM OLD.task_type) THEN
    RAISE EXCEPTION 'the handler version and its task type cannot change';
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER task_handler_version_immutable
  BEFORE UPDATE OF handler_version, task_type ON workhorse.task
  FOR EACH ROW EXECUTE FUNCTION workhorse.protect_handler_version_internal_v1();

CREATE OR REPLACE FUNCTION workhorse.protect_handler_route_internal_v1()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.handler_route IS DISTINCT FROM NEW.handler_route THEN
    RAISE EXCEPTION 'the handler route cannot change';
  END IF;
  IF NEW.state = 'active' AND NEW.handler_route IS NOT NULL THEN
    IF NEW.claimed_handler_version IS DISTINCT FROM NEW.handler_route[2] COLLATE "C" THEN
      RAISE EXCEPTION USING ERRCODE = 'P1019', MESSAGE = 'claim requires a matching handler version';
    END IF;
    NEW.claimed_handler_version := NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER task_runtime_handler_route_immutable
  BEFORE UPDATE OF handler_route ON workhorse.task_runtime
  FOR EACH ROW WHEN (OLD.handler_route IS DISTINCT FROM NEW.handler_route)
  EXECUTE FUNCTION workhorse.protect_handler_route_internal_v1();
CREATE OR REPLACE TRIGGER task_runtime_check_handler_claim
  BEFORE UPDATE OF state ON workhorse.task_runtime
  FOR EACH ROW WHEN (OLD.state <> 'active' AND NEW.state = 'active' AND NEW.handler_route IS NOT NULL)
  EXECUTE FUNCTION workhorse.protect_handler_route_internal_v1();
CREATE OR REPLACE TRIGGER task_runtime_check_handler_insert
  BEFORE INSERT ON workhorse.task_runtime
  FOR EACH ROW WHEN (NEW.state = 'active' AND NEW.handler_route IS NOT NULL)
  EXECUTE FUNCTION workhorse.protect_handler_route_internal_v1();
CREATE OR REPLACE TRIGGER fast_task_runtime_handler_route_immutable
  BEFORE UPDATE OF handler_route ON workhorse.fast_task_runtime
  FOR EACH ROW WHEN (OLD.handler_route IS DISTINCT FROM NEW.handler_route)
  EXECUTE FUNCTION workhorse.protect_handler_route_internal_v1();
CREATE OR REPLACE TRIGGER fast_task_runtime_check_handler_claim
  BEFORE UPDATE OF state ON workhorse.fast_task_runtime
  FOR EACH ROW WHEN (OLD.state <> 'active' AND NEW.state = 'active' AND NEW.handler_route IS NOT NULL)
  EXECUTE FUNCTION workhorse.protect_handler_route_internal_v1();
CREATE OR REPLACE TRIGGER fast_task_runtime_check_handler_insert
  BEFORE INSERT ON workhorse.fast_task_runtime
  FOR EACH ROW WHEN (NEW.state = 'active' AND NEW.handler_route IS NOT NULL)
  EXECUTE FUNCTION workhorse.protect_handler_route_internal_v1();

CREATE OR REPLACE FUNCTION workhorse.sync_schedule_definitions_internal_v1(
  p_namespace text, p_definitions jsonb, p_prune boolean DEFAULT true
) RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF COALESCE(p_namespace, '') = '' THEN RAISE EXCEPTION 'namespace must not be empty'; END IF;
  IF p_definitions IS NULL OR jsonb_typeof(p_definitions) <> 'array' THEN
    RAISE EXCEPTION 'schedule definitions must be a JSON array';
  END IF;
  IF p_definitions @? '$[*].handlerVersion' THEN
    RAISE EXCEPTION 'schedule definitions cannot use handlerVersion';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_definitions) definition
     WHERE COALESCE(definition->>'name', '') = ''
        OR COALESCE(definition->>'schedule', '') = ''
        OR COALESCE(definition->>'queue', '') = ''
        OR COALESCE(definition->>'type', '') = ''
        OR COALESCE((definition->>'maxAttempts')::integer, 25) NOT BETWEEN 1 AND 100
        OR COALESCE((definition->>'priority')::numeric, 0) <> trunc(COALESCE((definition->>'priority')::numeric, 0))
        OR COALESCE((definition->>'priority')::numeric, 0) NOT BETWEEN 0 AND 100
        OR (definition->>'concurrencyKey' IS NOT NULL AND (
          definition->>'concurrencyKey' = '' OR octet_length(definition->>'concurrencyKey') > 256
        ))
  ) THEN
    RAISE EXCEPTION 'each schedule requires non-empty name/schedule/queue/type and maxAttempts between 1 and 100';
  END IF;
  -- Each fire enqueues through enqueue_batch_v1, which refuses a longer queue name. A pass of
  -- fire_due_schedules_v2 then fails for every schedule, so the deployment refuses the name here.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_definitions) definition
     WHERE octet_length(definition->>'queue') > 256
  ) THEN
    RAISE EXCEPTION 'schedule queue name must contain at most 256 UTF-8 bytes';
  END IF;
  -- Each fire also refuses a longer task type (ADR 0133), so the deployment refuses it here.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_definitions) definition
     WHERE octet_length(definition->>'type') > 256
  ) THEN
    RAISE EXCEPTION 'schedule task type must contain at most 256 UTF-8 bytes';
  END IF;
  -- Each fire enqueues on the current tier of the queue. A concurrency key is the only fast-tier
  -- feature that a definition can carry, so an enabled definition with a key on a fast-tier queue
  -- fails each fire. The synchronization refuses it with the error of the enqueue (SM-1927). A tier
  -- change after the synchronization is possible, and the pass then records the error on the row.
  PERFORM workhorse.reject_fast_feature_v1(definition.value->>'queue', 'concurrency keys')
     FROM jsonb_array_elements(p_definitions) WITH ORDINALITY definition(value, ordinal)
     JOIN workhorse.queue_control control ON control.queue_name = definition.value->>'queue'
    WHERE control.tier = 'fast'
      AND definition.value->>'concurrencyKey' IS NOT NULL
      AND COALESCE((definition.value->>'enabled')::boolean, true)
    ORDER BY definition.ordinal
    LIMIT 1;
  IF EXISTS (
    SELECT 1
      FROM jsonb_array_elements(p_definitions) definition
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_timezone_names timezone
        WHERE timezone.name = COALESCE(definition->>'timezone', 'UTC')
     )
  ) THEN
    RAISE EXCEPTION 'each schedule timezone must be a valid IANA timezone name';
  END IF;
  PERFORM workhorse.cron_occurrences_v1(
    definition->>'schedule', NULL, date_trunc('second', clock_timestamp()), 1,
    COALESCE(definition->>'timezone', 'UTC')
  ) FROM jsonb_array_elements(p_definitions) definition;
  PERFORM workhorse.normalize_retry_policy_v1(definition->'retryPolicy')
    FROM jsonb_array_elements(p_definitions) definition WHERE definition ? 'retryPolicy';
  IF (
    SELECT count(*) FROM jsonb_array_elements(p_definitions)
  ) <> (
    SELECT count(DISTINCT definition->>'name') FROM jsonb_array_elements(p_definitions) definition
  ) THEN
    RAISE EXCEPTION 'schedule names must be unique within a namespace';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('workhorse:schedules:' || p_namespace, 0));

  INSERT INTO workhorse.schedule_definition AS existing(
    namespace, schedule_name, cron_expression, timezone, queue_name, task_type, concurrency_key, priority, payload,
    contract_version, payload_max_bytes, result_max_bytes, payload_redact_keys, result_redact_keys,
    max_attempts, retry_policy, configured_enabled
  )
  SELECT p_namespace, definition->>'name', definition->>'schedule',
         COALESCE(definition->>'timezone', 'UTC'), definition->>'queue',
         definition->>'type', definition->>'concurrencyKey',
         COALESCE((definition->>'priority')::integer, 0),
         COALESCE(definition->'payload', 'null'::jsonb),
         definition->>'contractVersion',
         COALESCE((definition->>'payloadMaxBytes')::integer, 1048576),
         COALESCE((definition->>'resultMaxBytes')::integer, 1048576),
         ARRAY(SELECT redact_key FROM jsonb_array_elements_text(
           COALESCE(definition->'sensitivePayloadKeys', '[]'::jsonb)
         ) AS payload_keys(redact_key) ORDER BY redact_key COLLATE "C"),
         ARRAY(SELECT redact_key FROM jsonb_array_elements_text(
           COALESCE(definition->'sensitiveResultKeys', '[]'::jsonb)
         ) AS result_keys(redact_key) ORDER BY redact_key COLLATE "C"),
         COALESCE((definition->>'maxAttempts')::integer, 25),
         workhorse.normalize_retry_policy_v1(definition->'retryPolicy'),
         COALESCE((definition->>'enabled')::boolean, true)
    FROM jsonb_array_elements(p_definitions) definition
  ON CONFLICT (namespace, schedule_name) DO UPDATE
    SET revision = existing.revision + CASE WHEN ROW(
          existing.cron_expression, existing.timezone, existing.queue_name, existing.task_type,
          existing.concurrency_key, existing.priority, existing.payload,
          existing.contract_version, existing.payload_max_bytes, existing.result_max_bytes,
          existing.payload_redact_keys, existing.result_redact_keys,
          existing.max_attempts, existing.retry_policy, existing.configured_enabled
        ) IS DISTINCT FROM ROW(
          EXCLUDED.cron_expression, EXCLUDED.timezone, EXCLUDED.queue_name, EXCLUDED.task_type,
          EXCLUDED.concurrency_key, EXCLUDED.priority, EXCLUDED.payload,
          EXCLUDED.contract_version, EXCLUDED.payload_max_bytes, EXCLUDED.result_max_bytes,
          EXCLUDED.payload_redact_keys, EXCLUDED.result_redact_keys,
          EXCLUDED.max_attempts, EXCLUDED.retry_policy, EXCLUDED.configured_enabled
        ) THEN 1 ELSE 0 END,
        cron_expression = EXCLUDED.cron_expression,
        timezone = EXCLUDED.timezone,
        queue_name = EXCLUDED.queue_name,
        task_type = EXCLUDED.task_type,
        concurrency_key = EXCLUDED.concurrency_key,
        priority = EXCLUDED.priority,
        payload = EXCLUDED.payload,
        contract_version = EXCLUDED.contract_version,
        payload_max_bytes = EXCLUDED.payload_max_bytes,
        result_max_bytes = EXCLUDED.result_max_bytes,
        payload_redact_keys = EXCLUDED.payload_redact_keys,
        result_redact_keys = EXCLUDED.result_redact_keys,
        max_attempts = EXCLUDED.max_attempts,
        retry_policy = EXCLUDED.retry_policy,
        configured_enabled = EXCLUDED.configured_enabled,
        updated_at = clock_timestamp();

  IF p_prune THEN
    UPDATE workhorse.schedule_definition definition
       SET configured_enabled = false, revision = definition.revision + 1, updated_at = clock_timestamp()
     WHERE definition.namespace = p_namespace
       AND definition.configured_enabled
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(p_definitions) desired
          WHERE desired->>'name' = definition.schedule_name
       );
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.enqueue_batch_v2(p_requests jsonb)
RETURNS TABLE (ordinal integer, task_id uuid, accepted boolean)
LANGUAGE plpgsql
AS $$
DECLARE
  v_diagnostic text;
  v_count integer;
  v_now timestamptz;
  v_request jsonb;
  v_lock record;
  v_ordinal integer;
  v_queue_name text;
  v_task_type text;
  v_concurrency_key text;
  v_budget_name text;
  v_budget_cost integer;
  v_priority numeric;
  v_payload jsonb;
  v_contract_version text;
  v_payload_max_bytes numeric;
  v_result_max_bytes numeric;
  v_payload_redact_keys text[];
  v_result_redact_keys text[];
  v_trace_context jsonb;
  v_tags text[];
  v_run_at timestamptz;
  v_max_attempts integer;
  v_retry_policy jsonb;
  v_deadline_at timestamptz;
  v_execution_timeout_ms numeric;
  v_dependencies jsonb;
  v_prerequisite_task_ids uuid[];
  v_prerequisite_task_id uuid;
  v_on_success text;
  v_on_failure text;
  v_on_cancellation text;
  v_pending_prerequisites integer;
  v_pending_edges integer;
  v_terminal_prerequisite_id uuid;
  v_terminal_prerequisite_state text;
  v_terminal_action text;
  v_state text;
  v_idempotency jsonb;
  v_key text;
  v_scope text;
  v_key_hash bytea;
  v_key_preview text;
  v_key_digest text;
  v_key_length integer;
  v_ttl_ms numeric;
  v_expires_at timestamptz;
  v_fingerprint jsonb;
  v_fingerprint_tags text[];
  v_request_digest text;
  v_conflicting_fields text[];
  v_stored_fingerprint jsonb;
  v_proposed_task_id uuid;
  v_existing workhorse.enqueue_idempotency%ROWTYPE;
  v_expired_task_id uuid;
  v_expired_at timestamptz;
  v_is_new boolean;
  v_is_keyed boolean;
  v_ready_queues text[] := '{}';
  v_notify_queue text;
  v_fast_queues text[];
  v_is_fast boolean;
  v_fast_feature text;
  v_fast_task workhorse.task;
  v_fast_tasks workhorse.task[] := '{}';
  v_fast_runtime workhorse.fast_task_runtime;
  v_fast_runtimes workhorse.fast_task_runtime[] := '{}';
  v_fast_past_deadline uuid[] := '{}';
  v_fast_task_id uuid;
  v_full_task workhorse.task;
  v_full_tasks workhorse.task[] := '{}';
  v_full_runtime workhorse.task_runtime;
  v_full_runtimes workhorse.task_runtime[] := '{}';
  v_full_enqueued_details jsonb[] := '{}';
  v_full_past_deadline uuid[] := '{}';
  v_edge workhorse.task_dependency;
  v_edges workhorse.task_dependency[] := '{}';
  v_full_task_id uuid;
  v_queue_retry_policies jsonb;
BEGIN
  IF p_requests IS NULL OR jsonb_typeof(p_requests) <> 'array' THEN
    RAISE EXCEPTION 'requests must be a JSON array';
  END IF;
  v_count := jsonb_array_length(p_requests);
  IF v_count > 1000 THEN
    RAISE EXCEPTION 'enqueue batch exceeds maximum size of 1000';
  END IF;
  -- A queue name has the limit of the policy functions. The check runs before any lock or write,
  -- so a longer name never reaches a queue_control row or a wake-up notification.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_requests) input(request)
     WHERE octet_length(input.request->>'queue') > 256
  ) THEN
    RAISE EXCEPTION 'queue name must contain at most 256 UTF-8 bytes';
  END IF;
  -- A task type has the same limit (ADR 0133), so a longer type never reaches a task row, a
  -- statistics bucket, or a dashboard read.
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_requests) input(request)
     WHERE octet_length(input.request->>'type') > 256
  ) THEN
    RAISE EXCEPTION 'task type must contain at most 256 UTF-8 bytes';
  END IF;

  -- Validate key identities before locking so malformed requests fail predictably, then acquire every
  -- batch key in one deterministic order. This prevents reverse-order overlapping batches from
  -- deadlocking while still serializing new and retained keys through the transaction boundary.
  FOR v_request IN SELECT value FROM jsonb_array_elements(p_requests)
  LOOP
    IF v_request ? 'handlerVersion' AND v_request ?| ARRAY['debounce', 'throttle'] THEN
      RAISE EXCEPTION 'handlerVersion cannot be combined with debounce or throttle';
    END IF;
    IF v_request ? 'handlerVersion' AND (
      jsonb_typeof(v_request->'handlerVersion') <> 'string'
      OR octet_length(v_request->>'handlerVersion') NOT BETWEEN 1 AND 256
    ) THEN
      RAISE EXCEPTION 'handlerVersion must be a string of 1 through 256 UTF-8 bytes';
    END IF;
    v_idempotency := v_request->'idempotency';
    IF v_idempotency IS NULL OR v_idempotency = 'null'::jsonb THEN CONTINUE; END IF;
    IF jsonb_typeof(v_idempotency) <> 'object'
       OR v_idempotency - ARRAY['key', 'scope', 'ttlMs'] <> '{}'::jsonb
       OR NOT (v_idempotency ? 'key')
       OR jsonb_typeof(v_idempotency->'key') <> 'string'
       OR (v_idempotency ? 'scope' AND jsonb_typeof(v_idempotency->'scope') <> 'string')
       OR (v_idempotency ? 'ttlMs' AND jsonb_typeof(v_idempotency->'ttlMs') <> 'number') THEN
      RAISE EXCEPTION 'idempotency requires a string key and only optional string scope and numeric ttlMs';
    END IF;
    v_key := v_idempotency->>'key';
    v_scope := COALESCE(v_idempotency->>'scope', 'default');
    v_ttl_ms := COALESCE((v_idempotency->>'ttlMs')::numeric, 86400000);
    IF v_key = '' OR octet_length(v_key) > 512 THEN
      RAISE EXCEPTION 'idempotency key must contain between 1 and 512 UTF-8 bytes';
    END IF;
    IF v_scope = '' OR octet_length(v_scope) > 256 THEN
      RAISE EXCEPTION 'idempotency scope must contain between 1 and 256 UTF-8 bytes';
    END IF;
    IF v_ttl_ms <> trunc(v_ttl_ms) OR v_ttl_ms NOT BETWEEN 1 AND 31536000000 THEN
      RAISE EXCEPTION 'idempotency ttlMs must be an integer between 1 and 31536000000';
    END IF;
  END LOOP;
  FOR v_lock IN
    SELECT locks.scope, locks.key
      FROM (
        SELECT DISTINCT COALESCE(idempotency->>'scope', 'default') AS scope,
               idempotency->>'key' AS key
          FROM jsonb_array_elements(p_requests) AS input(request)
          CROSS JOIN LATERAL (SELECT request->'idempotency' AS idempotency) parsed
         WHERE idempotency IS NOT NULL AND idempotency <> 'null'::jsonb
      ) locks
     ORDER BY locks.scope COLLATE "C", locks.key COLLATE "C"
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(v_lock.scope || chr(31) || v_lock.key, 0));
  END LOOP;

  -- A queue's tier can change only while it holds no live task. The shared tier lock keeps the
  -- tier read here valid until this batch commits, so set_queue_tier_v1 cannot switch a queue
  -- between that read and the insert of its first task.
  -- The same read gives the default retry policy of each queue of the batch (ADR 0130). A request
  -- without a policy takes the default of its queue below.
  SELECT COALESCE(array_agg(control.queue_name) FILTER (WHERE control.fast), '{}'),
         COALESCE(
           jsonb_object_agg(control.queue_name, control.default_retry_policy)
             FILTER (WHERE control.default_retry_policy IS NOT NULL),
           '{}'::jsonb
         )
    INTO v_fast_queues, v_queue_retry_policies
    FROM workhorse.lock_queue_controls_internal_v1(ARRAY(
      SELECT DISTINCT request->>'queue'
        FROM jsonb_array_elements(p_requests) input(request)
       WHERE COALESCE(request->>'queue', '') <> ''
    )) control;

  PERFORM workhorse.lock_enqueue_prerequisites_internal_v1(p_requests);

  -- Lock the stored key rows of the batch before the clock read. A purge deletes key rows without
  -- the key advisory lock. Without this lock, the key insert below can wait for that delete to
  -- commit after the clock read, and the new key then expires too early.
  PERFORM 1
    FROM workhorse.enqueue_idempotency identity
   WHERE (identity.idempotency_scope, identity.idempotency_key_hash) IN (
           SELECT DISTINCT COALESCE(input.request->'idempotency'->>'scope', 'default'),
                  workhorse.idempotency_key_hash_v1(
                    COALESCE(input.request->'idempotency'->>'scope', 'default'),
                    input.request->'idempotency'->>'key'
                  )
             FROM jsonb_array_elements(p_requests) input(request)
            WHERE jsonb_typeof(input.request->'idempotency') = 'object'
         )
   ORDER BY identity.idempotency_scope COLLATE "C", identity.idempotency_key_hash
   FOR UPDATE OF identity;

  -- The batch reads its one timestamp after its last lock and before it writes a row. A lock wait
  -- above then cannot move run_at, ready_at, or a key expiry into the past, and the expiry test of
  -- a stored key uses the same instant as the rows that the batch writes.
  v_now := clock_timestamp();

  FOR v_request, v_ordinal IN
    SELECT request, ordinality::integer
      FROM jsonb_array_elements(p_requests) WITH ORDINALITY input(request, ordinality)
     ORDER BY ordinality
  LOOP
    v_queue_name := v_request->>'queue';
    v_task_type := v_request->>'type';
    v_concurrency_key := v_request->>'concurrencyKey';
    v_budget_name := v_request->>'budget';
    v_budget_cost := workhorse.budget_cost_internal_v1(v_request);
    v_priority := COALESCE((v_request->>'priority')::numeric, 0);
    v_payload := COALESCE(v_request->'payload', 'null'::jsonb);
    v_contract_version := v_request->>'contractVersion';
    v_payload_max_bytes := COALESCE((v_request->>'payloadMaxBytes')::numeric, 1048576);
    v_result_max_bytes := COALESCE((v_request->>'resultMaxBytes')::numeric, 1048576);
    IF v_contract_version IS NOT NULL
       AND char_length(v_contract_version) NOT BETWEEN 1 AND 100 THEN
      RAISE EXCEPTION 'contractVersion must contain 1 to 100 characters';
    END IF;
    IF v_payload_max_bytes <> trunc(v_payload_max_bytes)
       OR v_payload_max_bytes NOT BETWEEN 1 AND 16777216
       OR v_result_max_bytes <> trunc(v_result_max_bytes)
       OR v_result_max_bytes NOT BETWEEN 1 AND 16777216 THEN
      RAISE EXCEPTION 'payloadMaxBytes and resultMaxBytes must be integers between 1 and 16777216';
    END IF;
    IF octet_length(v_payload::text) > v_payload_max_bytes THEN
      RAISE EXCEPTION 'payload exceeds its configured size limit';
    END IF;
    IF jsonb_typeof(COALESCE(v_request->'sensitivePayloadKeys', '[]'::jsonb)) <> 'array'
       OR jsonb_array_length(COALESCE(v_request->'sensitivePayloadKeys', '[]'::jsonb)) > 50
       OR jsonb_typeof(COALESCE(v_request->'sensitiveResultKeys', '[]'::jsonb)) <> 'array'
       OR jsonb_array_length(COALESCE(v_request->'sensitiveResultKeys', '[]'::jsonb)) > 50
       OR EXISTS (
         SELECT 1
           FROM jsonb_array_elements(
             COALESCE(v_request->'sensitivePayloadKeys', '[]'::jsonb) ||
             COALESCE(v_request->'sensitiveResultKeys', '[]'::jsonb)
           ) key
          WHERE jsonb_typeof(key) <> 'string'
             OR char_length(key #>> '{}') NOT BETWEEN 1 AND 200
       ) THEN
      RAISE EXCEPTION 'sensitive payload and result keys must contain at most 50 strings of 1 to 200 characters';
    END IF;
    v_payload_redact_keys := ARRAY(
      SELECT key
        FROM jsonb_array_elements_text(
          COALESCE(v_request->'sensitivePayloadKeys', '[]'::jsonb)
        ) key
       ORDER BY key COLLATE "C"
    );
    v_result_redact_keys := ARRAY(
      SELECT key
        FROM jsonb_array_elements_text(
          COALESCE(v_request->'sensitiveResultKeys', '[]'::jsonb)
        ) key
       ORDER BY key COLLATE "C"
    );
    IF cardinality(v_payload_redact_keys) <> (
         SELECT count(DISTINCT key) FROM unnest(v_payload_redact_keys) key
       ) OR cardinality(v_result_redact_keys) <> (
         SELECT count(DISTINCT key) FROM unnest(v_result_redact_keys) key
       ) THEN
      RAISE EXCEPTION 'sensitive payload and result keys must contain unique values';
    END IF;
    v_trace_context := v_request->'traceContext';
    IF v_concurrency_key IS NOT NULL AND (
      v_concurrency_key = '' OR octet_length(v_concurrency_key) > 256
    ) THEN
      RAISE EXCEPTION 'concurrencyKey must contain between 1 and 256 UTF-8 bytes';
    END IF;
    IF v_budget_name IS NOT NULL AND (
      v_budget_name = '' OR octet_length(v_budget_name) > 256
    ) THEN
      RAISE EXCEPTION 'budget must contain between 1 and 256 UTF-8 bytes';
    END IF;
    IF v_priority <> trunc(v_priority) OR v_priority NOT BETWEEN 0 AND 100 THEN
      RAISE EXCEPTION 'priority must be an integer between 0 and 100';
    END IF;
    IF COALESCE(v_queue_name, '') = '' OR COALESCE(v_task_type, '') = ''
       OR jsonb_typeof(COALESCE(v_request->'tags', '[]'::jsonb)) <> 'array'
       OR jsonb_array_length(COALESCE(v_request->'tags', '[]'::jsonb)) > 20
       OR EXISTS (
         SELECT 1 FROM jsonb_array_elements(COALESCE(v_request->'tags', '[]'::jsonb)) tag
          WHERE jsonb_typeof(tag) <> 'string' OR tag #>> '{}' = ''
             OR char_length(tag #>> '{}') > 100
       ) THEN
      RAISE EXCEPTION 'each request requires non-empty queue/type, maxAttempts between 1 and 100, and at most 20 non-empty tags of at most 100 characters';
    END IF;
    v_tags := ARRAY(
      SELECT jsonb_array_elements_text(COALESCE(v_request->'tags', '[]'::jsonb))
    );
    IF NOT workhorse.valid_trace_context_v1(v_trace_context) THEN
      RAISE EXCEPTION 'traceContext must contain a string traceparent, optional string tracestate, and at most 1024 UTF-8 bytes';
    END IF;
    v_max_attempts := COALESCE((v_request->>'maxAttempts')::integer, 25);
    IF v_max_attempts NOT BETWEEN 1 AND 100 THEN
      RAISE EXCEPTION 'each request requires non-empty queue/type, maxAttempts between 1 and 100, and at most 20 non-empty tags of at most 100 characters';
    END IF;
    v_retry_policy := workhorse.normalize_retry_policy_v1(v_request->'retryPolicy');
    v_run_at := COALESCE((v_request->>'runAt')::timestamptz, v_now);
    IF NOT isfinite(v_run_at) THEN RAISE EXCEPTION 'runAt must be finite'; END IF;
    v_deadline_at := (v_request->>'deadline')::timestamptz;
    IF v_deadline_at IS NOT NULL AND NOT isfinite(v_deadline_at) THEN
      RAISE EXCEPTION 'deadline must be a finite absolute timestamp';
    END IF;
    v_execution_timeout_ms := (v_request->>'executionTimeoutMs')::numeric;
    IF v_execution_timeout_ms IS NOT NULL AND (
      v_execution_timeout_ms <> trunc(v_execution_timeout_ms)
      OR v_execution_timeout_ms NOT BETWEEN 1 AND 31536000000
    ) THEN
      RAISE EXCEPTION 'executionTimeoutMs must be an integer between 1 and 31536000000';
    END IF;
    IF v_request ? 'prerequisiteTaskId'
       AND v_request->'prerequisiteTaskId' <> 'null'::jsonb
       AND jsonb_typeof(v_request->'prerequisiteTaskId') <> 'string' THEN
      RAISE EXCEPTION 'prerequisiteTaskId must be a UUID string or null';
    END IF;
    v_dependencies := v_request->'dependencies';
    IF v_request->>'prerequisiteTaskId' IS NOT NULL
       AND v_dependencies IS NOT NULL AND v_dependencies <> 'null'::jsonb THEN
      RAISE EXCEPTION 'prerequisiteTaskId and dependencies cannot be combined';
    END IF;
    IF v_dependencies IS NOT NULL AND v_dependencies <> 'null'::jsonb THEN
      IF jsonb_typeof(v_dependencies) <> 'object'
         OR v_dependencies - ARRAY['prerequisiteTaskIds', 'onSuccess', 'onFailure', 'onCancellation'] <> '{}'::jsonb
         OR jsonb_typeof(v_dependencies->'prerequisiteTaskIds') <> 'array'
         OR jsonb_array_length(v_dependencies->'prerequisiteTaskIds') NOT BETWEEN 1 AND 100
         OR v_dependencies->>'onSuccess' NOT IN ('release', 'cancel', 'fail')
         OR v_dependencies->>'onFailure' NOT IN ('release', 'cancel', 'fail')
         OR v_dependencies->>'onCancellation' NOT IN ('release', 'cancel', 'fail')
         OR EXISTS (
           SELECT 1 FROM jsonb_array_elements(v_dependencies->'prerequisiteTaskIds') item
            WHERE jsonb_typeof(item) <> 'string'
         ) THEN
        RAISE EXCEPTION 'dependencies requires 1 to 100 UUID strings and release, cancel, or fail outcome policies';
      END IF;
      v_prerequisite_task_ids := ARRAY(
        SELECT value::uuid
          FROM jsonb_array_elements_text(v_dependencies->'prerequisiteTaskIds') value
         ORDER BY value::uuid
      );
      v_on_success := v_dependencies->>'onSuccess';
      v_on_failure := v_dependencies->>'onFailure';
      v_on_cancellation := v_dependencies->>'onCancellation';
    ELSIF v_request->>'prerequisiteTaskId' IS NOT NULL THEN
      v_prerequisite_task_ids := ARRAY[(v_request->>'prerequisiteTaskId')::uuid];
      v_on_success := 'release';
      v_on_failure := 'fail';
      v_on_cancellation := 'cancel';
    ELSE
      v_prerequisite_task_ids := '{}';
      v_on_success := 'release';
      v_on_failure := 'fail';
      v_on_cancellation := 'cancel';
    END IF;
    v_is_fast := v_queue_name = ANY(v_fast_queues);
    IF v_is_fast THEN
      v_fast_feature := CASE
        WHEN v_concurrency_key IS NOT NULL THEN 'concurrency keys'
        WHEN v_budget_name IS NOT NULL THEN 'budgets'
        WHEN v_dependencies IS NOT NULL AND v_dependencies <> 'null'::jsonb THEN 'dependencies'
        WHEN cardinality(v_prerequisite_task_ids) > 0 THEN 'prerequisite tasks'
      END;
      IF v_fast_feature IS NOT NULL THEN
        PERFORM workhorse.reject_fast_feature_v1(v_queue_name, v_fast_feature, v_ordinal);
      END IF;
    END IF;
    v_prerequisite_task_id := CASE
      WHEN v_dependencies IS NULL OR v_dependencies = 'null'::jsonb
        THEN NULLIF(v_request->>'prerequisiteTaskId', '')::uuid
      ELSE NULL
    END;
    -- Most requests carry no prerequisite. The prerequisite lock, the existence check and both
    -- outcome scans answer nothing for an empty set, so a request without prerequisites states
    -- their answers directly and reaches the buffer without touching dependency relations.
    IF cardinality(v_prerequisite_task_ids) > 0 THEN
      IF cardinality(v_prerequisite_task_ids) <> (
        SELECT count(DISTINCT prerequisite_id) FROM unnest(v_prerequisite_task_ids) prerequisite_id
      ) THEN
        RAISE EXCEPTION 'dependency prerequisiteTaskIds must be unique';
      END IF;
      -- The batch already holds these rows, so locking them again waits for nothing. The lock
      -- still counts the prerequisites that exist, and it covers a spelling of a UUID that the
      -- batch pattern missed.
      PERFORM 1 FROM workhorse.task_runtime runtime
       WHERE runtime.task_id = ANY(v_prerequisite_task_ids)
       ORDER BY runtime.task_id FOR KEY SHARE;
      PERFORM 1 FROM workhorse.task prerequisite
       WHERE prerequisite.id = ANY(v_prerequisite_task_ids)
       ORDER BY prerequisite.id FOR KEY SHARE;
      GET DIAGNOSTICS v_pending_prerequisites = ROW_COUNT;
      IF v_pending_prerequisites <> cardinality(v_prerequisite_task_ids) THEN
        RAISE EXCEPTION 'prerequisite task does not exist';
      END IF;
      -- A fast-tier task never resolves dependents when it finishes, so a dependent on it would
      -- stay blocked forever.
      SELECT prerequisite_id INTO v_fast_task_id
        FROM unnest(v_prerequisite_task_ids) prerequisite_id
       WHERE EXISTS (
               SELECT 1 FROM workhorse.fast_task_runtime runtime
                WHERE runtime.task_id = prerequisite_id
             ) OR EXISTS (
               SELECT 1 FROM workhorse.fast_task_outcome outcome
                WHERE outcome.task_id = prerequisite_id
             )
       LIMIT 1;
      IF FOUND THEN
        v_diagnostic := jsonb_build_object(
          'feature', 'dependencies', 'taskId', v_fast_task_id, 'ordinal', v_ordinal
        )::text;
        RAISE EXCEPTION USING
          ERRCODE = 'P1007',
          MESSAGE = format('fast-tier task %s cannot be a prerequisite', v_fast_task_id),
          DETAIL = v_diagnostic,
          HINT = v_diagnostic;
      END IF;
      -- An edge starts pending unless its prerequisite is terminal and its policy releases. The
      -- dependent's counter starts at that count and falls as the pending edges resolve.
      SELECT count(*) FILTER (WHERE outcome.task_id IS NULL)::integer,
             count(*) FILTER (
               WHERE outcome.task_id IS NULL OR CASE outcome.state
                 WHEN 'succeeded' THEN v_on_success
                 WHEN 'failed' THEN v_on_failure
                 WHEN 'canceled' THEN v_on_cancellation
               END <> 'release'
             )::integer
        INTO v_pending_prerequisites, v_pending_edges
        FROM unnest(v_prerequisite_task_ids) prerequisite_id
        LEFT JOIN workhorse.task_outcome outcome ON outcome.task_id = prerequisite_id;
      SELECT outcome.task_id, outcome.state, action.policy_action
        INTO v_terminal_prerequisite_id, v_terminal_prerequisite_state, v_terminal_action
        FROM workhorse.task_outcome outcome
        CROSS JOIN LATERAL (
          SELECT CASE outcome.state
            WHEN 'succeeded' THEN v_on_success
            WHEN 'failed' THEN v_on_failure
            WHEN 'canceled' THEN v_on_cancellation
            ELSE 'release'
          END AS policy_action
        ) action
       WHERE outcome.task_id = ANY(v_prerequisite_task_ids)
         AND action.policy_action IN ('fail', 'cancel')
       ORDER BY CASE action.policy_action WHEN 'fail' THEN 0 ELSE 1 END, outcome.task_id
       LIMIT 1;
    ELSE
      v_pending_prerequisites := 0;
      v_pending_edges := 0;
      v_terminal_prerequisite_id := NULL;
      v_terminal_prerequisite_state := NULL;
      v_terminal_action := NULL;
    END IF;
    v_state := CASE
      WHEN v_terminal_action IS NOT NULL THEN 'blocked'
      WHEN v_pending_prerequisites > 0 THEN 'blocked'
      WHEN v_run_at <= v_now THEN 'ready'
      ELSE 'scheduled'
    END;
    v_idempotency := v_request->'idempotency';
    v_is_new := true;
    v_is_keyed := false;
    v_key_hash := NULL;
    v_key_preview := NULL;
    v_key_digest := NULL;
    v_key_length := NULL;
    v_expires_at := NULL;
    v_request_digest := NULL;

    IF v_idempotency IS NOT NULL AND v_idempotency <> 'null'::jsonb THEN
      IF jsonb_typeof(v_idempotency) <> 'object'
         OR v_idempotency - ARRAY['key', 'scope', 'ttlMs'] <> '{}'::jsonb
         OR NOT (v_idempotency ? 'key')
         OR jsonb_typeof(v_idempotency->'key') <> 'string'
         OR (v_idempotency ? 'scope' AND jsonb_typeof(v_idempotency->'scope') <> 'string')
         OR (v_idempotency ? 'ttlMs' AND jsonb_typeof(v_idempotency->'ttlMs') <> 'number') THEN
        RAISE EXCEPTION 'idempotency requires a string key and only optional string scope and numeric ttlMs';
      END IF;
      v_is_keyed := true;
      v_key := v_idempotency->>'key';
      v_scope := COALESCE(v_idempotency->>'scope', 'default');
      v_ttl_ms := COALESCE((v_idempotency->>'ttlMs')::numeric, 86400000);
      IF v_key = '' OR octet_length(v_key) > 512 THEN
        RAISE EXCEPTION 'idempotency key must contain between 1 and 512 UTF-8 bytes';
      END IF;
      IF v_scope = '' OR octet_length(v_scope) > 256 THEN
        RAISE EXCEPTION 'idempotency scope must contain between 1 and 256 UTF-8 bytes';
      END IF;
      IF v_ttl_ms <> trunc(v_ttl_ms) OR v_ttl_ms NOT BETWEEN 1 AND 31536000000 THEN
        RAISE EXCEPTION 'idempotency ttlMs must be an integer between 1 and 31536000000';
      END IF;
      v_key_hash := workhorse.idempotency_key_hash_v1(v_scope, v_key);
      v_key_digest := left(encode(v_key_hash, 'hex'), 12);
      v_key_length := char_length(v_key);
      v_key_preview := CASE
        WHEN v_key_length <= 4 THEN repeat('•', v_key_length)
        WHEN v_key_length <= 8 THEN left(v_key, 2) || '…' || right(v_key, 2)
        ELSE left(v_key, 8) || '…' || right(v_key, 4)
      END;
      v_expires_at := v_now + v_ttl_ms * interval '1 millisecond';
      v_fingerprint_tags := ARRAY(
        SELECT unique_tags.tag
          FROM (SELECT DISTINCT tag FROM unnest(v_tags) tag) unique_tags
         ORDER BY unique_tags.tag COLLATE "C"
      );
      v_fingerprint := jsonb_build_object(
        'queue', v_queue_name,
        'type', v_task_type,
        'payload', v_payload,
        'priority', v_priority,
        'concurrencyKey', to_jsonb(v_concurrency_key),
        'contractVersion', to_jsonb(v_contract_version),
        'payloadMaxBytes', v_payload_max_bytes,
        'resultMaxBytes', v_result_max_bytes,
        'sensitivePayloadKeys', to_jsonb(v_payload_redact_keys),
        'sensitiveResultKeys', to_jsonb(v_result_redact_keys),
        'tags', to_jsonb(v_fingerprint_tags),
        'runAt', CASE
          WHEN v_request->>'runAt' IS NULL THEN 'null'::jsonb
          ELSE workhorse.idempotency_instant_v1(v_run_at)
        END,
        'deadline', workhorse.idempotency_instant_v1(v_deadline_at),
        'executionTimeoutMs', to_jsonb(v_execution_timeout_ms),
        'maxAttempts', v_max_attempts,
        'retryPolicy', v_retry_policy,
        'prerequisiteTaskId', to_jsonb(v_prerequisite_task_id),
        'dependencies', CASE WHEN v_dependencies IS NULL OR v_dependencies = 'null'::jsonb
          THEN 'null'::jsonb ELSE
          jsonb_build_object(
            'prerequisiteTaskIds', to_jsonb(v_prerequisite_task_ids),
            'onSuccess', v_on_success,
            'onFailure', v_on_failure,
            'onCancellation', v_on_cancellation
          ) END,
        'ttlMs', v_ttl_ms
      ) || CASE WHEN v_budget_name IS NULL THEN '{}'::jsonb
           ELSE jsonb_strip_nulls(jsonb_build_object('budget', v_budget_name, 'budgetCost', v_budget_cost)) END
        || CASE WHEN v_request ? 'handlerVersion' THEN jsonb_build_object(
             'handlerVersion', v_request->'handlerVersion'
           ) ELSE '{}'::jsonb END;
      v_request_digest := workhorse.sha256_hex_v1(v_fingerprint::text);

      LOOP
        v_proposed_task_id := gen_random_uuid();
        INSERT INTO workhorse.enqueue_idempotency AS existing(
          idempotency_scope, idempotency_key_hash, request_fingerprint, task_id, expires_at
        ) VALUES (
          v_scope, v_key_hash, v_fingerprint, v_proposed_task_id, v_expires_at
        )
        ON CONFLICT (idempotency_scope, idempotency_key_hash) DO UPDATE
          SET idempotency_key_hash = existing.idempotency_key_hash
        RETURNING existing.* INTO v_existing;

        IF v_existing.task_id = v_proposed_task_id THEN
          task_id := v_proposed_task_id;
          EXIT;
        END IF;
        IF v_existing.expires_at <= v_now THEN
          DELETE FROM workhorse.enqueue_idempotency AS expired
           WHERE expired.idempotency_scope = v_scope
             AND expired.idempotency_key_hash = v_key_hash
             AND expired.task_id = v_existing.task_id AND expired.expires_at <= v_now
          RETURNING expired.task_id, expired.expires_at INTO v_expired_task_id, v_expired_at;
          -- The expired key held its task, so the enqueue saves the end of that hold (ADR 0122).
          -- The write takes the outcome with SKIP LOCKED and never waits. If another transaction
          -- holds the outcome, the enqueue continues without the write. A task with no outcome row
          -- needs no write. Only this branch reads the old task.
          IF FOUND THEN
            PERFORM workhorse.save_terminal_hold_ends_internal_v1(
              ARRAY[v_expired_task_id], ARRAY[v_expired_at]
            );
          END IF;
          CONTINUE;
        END IF;
        IF v_existing.request_fingerprint <> v_fingerprint THEN
          -- The timestamp members compare as instants, so the session TimeZone of either request
          -- does not matter.
          v_stored_fingerprint :=
            workhorse.canonical_enqueue_fingerprint_v1(v_existing.request_fingerprint);
          IF v_stored_fingerprint <> v_fingerprint THEN
            SELECT COALESCE(array_agg(field ORDER BY field COLLATE "C"), '{}')
              INTO v_conflicting_fields
              FROM (
                SELECT DISTINCT CASE WHEN key = 'budgetCost' THEN 'budget' ELSE key END AS field
                  FROM jsonb_object_keys(v_stored_fingerprint || v_fingerprint) key
                 WHERE v_stored_fingerprint->key IS DISTINCT FROM v_fingerprint->key
              ) differences;
            v_diagnostic := jsonb_build_object(
              'scope', v_scope,
              'keyPreview', v_key_preview,
              'keyDigest', v_key_digest,
              'keyLength', v_key_length,
              'existingTaskId', v_existing.task_id,
              'ordinal', v_ordinal,
              'conflictingFields', to_jsonb(v_conflicting_fields),
              'storedRequestDigest', workhorse.sha256_hex_v1(v_existing.request_fingerprint::text),
              'rejectedRequestDigest', v_request_digest
            )::text;
            RAISE EXCEPTION USING
              ERRCODE = 'P1001',
              MESSAGE = 'enqueue idempotency conflict with a retained request',
              DETAIL = v_diagnostic,
              HINT = v_diagnostic;
          END IF;
        END IF;
        task_id := v_existing.task_id;
        v_is_new := false;
        EXIT;
      END LOOP;
    ELSE
      task_id := gen_random_uuid();
    END IF;

    -- A request without a retry policy gets the default of its queue. The idempotency fingerprint
    -- above holds the policy of the request, so a later change of the default does not make a
    -- replay of the same request conflict (ADR 0130).
    IF v_retry_policy IS NULL THEN
      v_retry_policy := v_queue_retry_policies->v_queue_name;
    END IF;

    IF v_is_new AND v_budget_cost IS NOT NULL THEN
      PERFORM workhorse.check_budget_burst_internal_v1(v_budget_name, v_budget_cost);
    END IF;
    IF v_is_new AND v_is_fast THEN
      -- Fast-tier rows are collected here and written after the loop, one statement per table.
      v_fast_task.id := task_id;
      v_fast_task.queue_name := v_queue_name;
      v_fast_task.task_type := v_task_type;
      v_fast_task.concurrency_key := NULL;
      v_fast_task.payload := v_payload;
      v_fast_task.handler_version := v_request->>'handlerVersion';
      v_fast_task.contract_version := v_contract_version;
      v_fast_task.payload_max_bytes := v_payload_max_bytes::integer;
      v_fast_task.result_max_bytes := v_result_max_bytes::integer;
      v_fast_task.payload_redact_keys := v_payload_redact_keys;
      v_fast_task.result_redact_keys := v_result_redact_keys;
      v_fast_task.trace_context := v_trace_context;
      v_fast_task.tags := v_tags;
      v_fast_task.max_attempts := v_max_attempts;
      v_fast_task.retry_policy := v_retry_policy;
      v_fast_task.deadline_at := v_deadline_at;
      v_fast_task.execution_timeout_ms := v_execution_timeout_ms::bigint;
      v_fast_task.created_at := v_now;
      v_fast_task.priority := v_priority::integer;
      v_fast_task.budget_name := NULL;
      v_fast_tasks := array_append(v_fast_tasks, v_fast_task);

      v_fast_runtime := NULL;
      v_fast_runtime.task_id := task_id;
      v_fast_runtime.handler_route := CASE WHEN v_fast_task.handler_version IS NOT NULL
        THEN ARRAY[v_task_type, v_fast_task.handler_version] END;
      v_fast_runtime.queue_name := v_queue_name;
      v_fast_runtime.task_type := v_task_type;
      v_fast_runtime.state := 'ready';
      v_fast_runtime.priority := v_priority::integer;
      v_fast_runtime.run_at := v_run_at;
      v_fast_runtime.sequence := nextval('workhorse.ready_sequence_seq');
      v_fast_runtime.payload := v_payload;
      v_fast_runtime.contract_version := v_contract_version;
      v_fast_runtime.result_max_bytes := v_result_max_bytes::integer;
      v_fast_runtime.redact := cardinality(v_payload_redact_keys) > 0
        OR cardinality(v_result_redact_keys) > 0;
      v_fast_runtime.trace_context := v_trace_context;
      v_fast_runtime.retry_policy := v_retry_policy;
      v_fast_runtime.max_attempts := v_max_attempts;
      v_fast_runtime.attempt := 1;
      v_fast_runtime.fence_token := 0;
      v_fast_runtime.deadline_at := v_deadline_at;
      v_fast_runtime.execution_timeout_ms := v_execution_timeout_ms::bigint;
      v_fast_runtime.errors := '[]'::jsonb;
      v_fast_runtime.errors_dropped := 0;
      v_fast_runtime.enqueued_at := v_now;
      v_fast_runtimes := array_append(v_fast_runtimes, v_fast_runtime);

      IF v_deadline_at IS NOT NULL AND v_deadline_at <= v_now THEN
        v_fast_past_deadline := array_append(v_fast_past_deadline, task_id);
      ELSIF v_run_at <= v_now AND NOT v_queue_name = ANY(v_ready_queues) THEN
        v_ready_queues := array_append(v_ready_queues, v_queue_name);
      END IF;
    ELSIF v_is_new THEN
      -- Full-tier rows are collected here and written after the loop, one statement per table.
      -- A prerequisite exists before this batch starts, because the batch generates every new task
      -- identity, so no check or lock above needs a buffered row.
      v_full_task := NULL;
      v_full_task.id := task_id;
      v_full_task.queue_name := v_queue_name;
      v_full_task.task_type := v_task_type;
      v_full_task.concurrency_key := v_concurrency_key;
      v_full_task.priority := v_priority::integer;
      v_full_task.payload := v_payload;
      v_full_task.handler_version := v_request->>'handlerVersion';
      v_full_task.contract_version := v_contract_version;
      v_full_task.payload_max_bytes := v_payload_max_bytes::integer;
      v_full_task.result_max_bytes := v_result_max_bytes::integer;
      v_full_task.payload_redact_keys := v_payload_redact_keys;
      v_full_task.result_redact_keys := v_result_redact_keys;
      v_full_task.trace_context := v_trace_context;
      v_full_task.tags := v_tags;
      v_full_task.max_attempts := v_max_attempts;
      v_full_task.retry_policy := v_retry_policy;
      v_full_task.deadline_at := v_deadline_at;
      v_full_task.execution_timeout_ms := v_execution_timeout_ms::bigint;
      v_full_task.budget_name := v_budget_name;
      v_full_task.budget_cost := v_budget_cost;
      v_full_tasks := array_append(v_full_tasks, v_full_task);

      v_full_runtime := NULL;
      v_full_runtime.task_id := task_id;
      v_full_runtime.handler_route := CASE WHEN v_full_task.handler_version IS NOT NULL
        THEN ARRAY[v_task_type, v_full_task.handler_version] END;
      v_full_runtime.queue_name := v_queue_name;
      v_full_runtime.concurrency_key := v_concurrency_key;
      v_full_runtime.priority := v_priority::integer;
      v_full_runtime.state := v_state;
      v_full_runtime.current_attempt := 1;
      v_full_runtime.run_at := v_run_at;
      v_full_runtime.ready_at := CASE WHEN v_state = 'ready' THEN v_now END;
      v_full_runtime.sequence := CASE WHEN v_state = 'ready'
        THEN nextval('workhorse.ready_sequence_seq') END;
      v_full_runtime.deadline_at := v_deadline_at;
      v_full_runtime.budget_name := v_budget_name;
      v_full_runtime.budget_cost := v_budget_cost;
      v_full_runtime.pending_prerequisites := v_pending_edges;
      v_full_runtime.dependency_rejected := false;
      v_full_runtimes := array_append(v_full_runtimes, v_full_runtime);

      FOREACH v_prerequisite_task_id IN ARRAY v_prerequisite_task_ids LOOP
        v_edge := NULL;
        v_edge.dependent_task_id := task_id;
        v_edge.prerequisite_task_id := v_prerequisite_task_id;
        v_edge.on_success := v_on_success;
        v_edge.on_failure := v_on_failure;
        v_edge.on_cancellation := v_on_cancellation;
        v_edges := array_append(v_edges, v_edge);
      END LOOP;

      v_full_enqueued_details := array_append(v_full_enqueued_details,
        jsonb_build_object(
          'state', v_state,
          'priority', v_priority,
          'run_at', v_run_at,
          'deadline_at', v_deadline_at,
          'execution_timeout_ms', v_execution_timeout_ms
        ) ||
        CASE WHEN v_is_keyed THEN jsonb_build_object(
          'idempotency', jsonb_build_object(
            'scope', v_scope,
            'key_preview', v_key_preview,
            'key_digest', v_key_digest,
            'key_length', v_key_length,
            'ttl_ms', v_ttl_ms,
            'expires_at', v_expires_at,
            'request_digest', v_request_digest
          )
        ) ELSE '{}'::jsonb END
      );
      IF v_deadline_at IS NOT NULL AND v_deadline_at <= v_now THEN
        v_full_past_deadline := array_append(v_full_past_deadline, task_id);
      ELSIF v_state = 'ready' AND NOT v_queue_name = ANY(v_ready_queues) THEN
        v_ready_queues := array_append(v_ready_queues, v_queue_name);
      END IF;
    END IF;
    ordinal := v_ordinal;
    accepted := v_is_new;
    RETURN NEXT;
  END LOOP;

  -- The buffered writes keep each task's evidence in the order the one-row writes produced: its
  -- dependency events, the resolution of any terminal prerequisite, `enqueued`, then an expired
  -- deadline. Omitted columns keep their per-row defaults, so created_at, updated_at and the event
  -- identity advance with each row.
  IF cardinality(v_full_tasks) > 0 THEN
    INSERT INTO workhorse.task(
      id, queue_name, task_type, concurrency_key, priority, payload, contract_version,
      payload_max_bytes, result_max_bytes,
      payload_redact_keys, result_redact_keys, trace_context, tags, max_attempts, retry_policy,
      deadline_at, execution_timeout_ms, budget_name, budget_cost, handler_version
    )
    SELECT buffered.id, buffered.queue_name, buffered.task_type, buffered.concurrency_key,
           buffered.priority, buffered.payload, buffered.contract_version,
           buffered.payload_max_bytes, buffered.result_max_bytes,
           buffered.payload_redact_keys, buffered.result_redact_keys, buffered.trace_context,
           buffered.tags, buffered.max_attempts, buffered.retry_policy,
           buffered.deadline_at, buffered.execution_timeout_ms, buffered.budget_name, buffered.budget_cost,
           buffered.handler_version
      FROM unnest(v_full_tasks) WITH ORDINALITY buffered
     ORDER BY buffered.ordinality;
    INSERT INTO workhorse.task_runtime(
      task_id, queue_name, concurrency_key, priority, state, current_attempt, run_at, ready_at,
      sequence, deadline_at, budget_name, budget_cost, pending_prerequisites, dependency_rejected, handler_route
    )
    SELECT buffered.task_id, buffered.queue_name, buffered.concurrency_key, buffered.priority,
           buffered.state, buffered.current_attempt, buffered.run_at, buffered.ready_at,
           buffered.sequence, buffered.deadline_at, buffered.budget_name, buffered.budget_cost,
           buffered.pending_prerequisites, buffered.dependency_rejected, buffered.handler_route
      FROM unnest(v_full_runtimes) WITH ORDINALITY buffered
     ORDER BY buffered.ordinality;
    -- A batch without prerequisites has no edge to write and no dependent to resolve. Running the
    -- insert anyway would fire the statement trigger on `task_dependency`, and that trigger walks
    -- the dependency graph recursively for a transition that cannot have occurred.
    IF cardinality(v_edges) > 0 THEN
      WITH edges AS MATERIALIZED (
        SELECT edge.dependent_task_id, edge.prerequisite_task_id, edge.on_success,
               edge.on_failure, edge.on_cancellation, edge.ordinality, outcome.state,
               outcome.state IS NOT NULL AND (
                 (outcome.state = 'succeeded' AND edge.on_success = 'release')
                 OR (outcome.state = 'failed' AND edge.on_failure = 'release')
                 OR (outcome.state = 'canceled' AND edge.on_cancellation = 'release')
               ) AS releases_immediately
          FROM unnest(v_edges) WITH ORDINALITY edge
          LEFT JOIN workhorse.task_outcome outcome
            ON outcome.task_id = edge.prerequisite_task_id
      ), inserted_edges AS (
        INSERT INTO workhorse.task_dependency(
          dependent_task_id, prerequisite_task_id, on_success, on_failure, on_cancellation,
          created_at, released_at, resolution
        )
        SELECT edges.dependent_task_id, edges.prerequisite_task_id,
               edges.on_success, edges.on_failure, edges.on_cancellation, v_now,
               CASE WHEN edges.releases_immediately THEN v_now END,
               CASE WHEN edges.releases_immediately THEN 'release' END
          FROM edges
         ORDER BY edges.ordinality
        RETURNING dependent_task_id, prerequisite_task_id
      )
      INSERT INTO workhorse.task_event(task_id, event_type, details)
      SELECT edges.dependent_task_id,
             CASE WHEN edges.releases_immediately
               THEN 'dependency_released' ELSE 'dependency_blocked' END,
             jsonb_build_object(
               'prerequisite_task_id', edges.prerequisite_task_id,
               'state', runtime.state,
               'reason', CASE
                 WHEN NOT edges.releases_immediately THEN 'prerequisite_pending'
                 WHEN edges.state = 'succeeded' THEN 'prerequisite_already_succeeded'
                 ELSE 'prerequisite_terminal_policy'
               END
             )
        FROM edges
        JOIN inserted_edges USING (dependent_task_id, prerequisite_task_id)
        JOIN unnest(v_full_runtimes) runtime ON runtime.task_id = edges.dependent_task_id
       ORDER BY edges.ordinality;
      -- One resolver call resolves the pending edges to every terminal prerequisite in the batch. A
      -- dependent's fate depends only on the resolutions of its edges, so it matches the fate that
      -- one call per dependent produced.
      PERFORM workhorse.resolve_dependents_many_v1(terminal.task_ids, terminal.states)
         FROM (
           SELECT array_agg(outcome.task_id ORDER BY outcome.task_id) AS task_ids,
                  array_agg(outcome.state ORDER BY outcome.task_id) AS states
             FROM workhorse.task_outcome outcome
            WHERE outcome.task_id IN (
              SELECT edge.prerequisite_task_id FROM unnest(v_edges) edge
            )
         ) terminal
        WHERE terminal.task_ids IS NOT NULL;
    END IF;
    INSERT INTO workhorse.task_event(task_id, event_type, details)
    SELECT buffered.id, 'enqueued', event.details
      FROM unnest(v_full_tasks) WITH ORDINALITY buffered
      JOIN unnest(v_full_enqueued_details) WITH ORDINALITY event(details, ordinality)
        ON event.ordinality = buffered.ordinality
     ORDER BY buffered.ordinality;
    FOREACH v_full_task_id IN ARRAY v_full_past_deadline LOOP
      PERFORM workhorse.terminalize_deadline_v1(v_full_task_id);
    END LOOP;
  END IF;

  IF cardinality(v_fast_tasks) > 0 THEN
    INSERT INTO workhorse.task SELECT * FROM unnest(v_fast_tasks);
    INSERT INTO workhorse.fast_task_runtime SELECT * FROM unnest(v_fast_runtimes);
    FOREACH v_fast_task_id IN ARRAY v_fast_past_deadline LOOP
      PERFORM workhorse.fast_terminalize_deadline_v1(v_fast_task_id);
    END LOOP;
  END IF;

  FOREACH v_notify_queue IN ARRAY v_ready_queues LOOP
    PERFORM pg_notify('workhorse_tasks', v_notify_queue);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.enqueue_batch_v1(p_requests jsonb)
RETURNS TABLE (ordinal integer, task_id uuid, accepted boolean)
LANGUAGE plpgsql
AS $$
BEGIN
  IF jsonb_typeof(p_requests) = 'array' AND p_requests @? '$[*].handlerVersion' THEN
    RAISE EXCEPTION 'task groups and callbacks cannot use handlerVersion; a direct request requires enqueue_many_v2';
  END IF;
  RETURN QUERY SELECT * FROM workhorse.enqueue_batch_v2(p_requests);
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.enqueue_debounce_v1(p_request jsonb)
RETURNS TABLE (task_id uuid, outcome text)
LANGUAGE plpgsql
AS $$
DECLARE
  v_now timestamptz;
  v_debounce jsonb := p_request->'debounce';
  v_key text;
  v_scope text;
  v_key_hash bytea;
  v_key_preview text;
  v_key_digest text;
  v_key_length integer;
  v_window_ms numeric;
  v_schedule text;
  v_run_at timestamptz;
  v_expires_at timestamptz;
  v_normalized jsonb;
  v_existing record;
  v_existing_task_id uuid;
  v_runtime workhorse.task_runtime%ROWTYPE;
  v_has_identity boolean;
  v_validation_message text;
  v_row record;
  v_tags text[];
  v_fingerprint_tags text[];
  v_payload_redact_keys text[];
  v_result_redact_keys text[];
  v_retry_policy jsonb;
  v_fast boolean;
  v_queue_retry_policy jsonb;
  v_budget_cost integer := workhorse.budget_cost_internal_v1(p_request);
  v_fingerprint jsonb;
  v_stored_digest text;
  v_request_digest text;
  v_state text;
  v_sequence bigint;
BEGIN
  IF p_request ? 'handlerVersion' THEN
    RAISE EXCEPTION 'handlerVersion requires a direct enqueue without debounce or throttle';
  END IF;
  -- A request can return before its validation call to enqueue_batch_v1, so the queue name and
  -- task type limits of that function are also checked here, before any lock or write.
  IF octet_length(p_request->>'queue') > 256 THEN
    RAISE EXCEPTION 'queue name must contain at most 256 UTF-8 bytes';
  END IF;
  IF octet_length(p_request->>'type') > 256 THEN
    RAISE EXCEPTION 'task type must contain at most 256 UTF-8 bytes';
  END IF;
  -- The tier read also gives the default retry policy of the queue (ADR 0130).
  SELECT bool_or(control.fast), (array_agg(control.default_retry_policy))[1]
    INTO v_fast, v_queue_retry_policy
    FROM workhorse.lock_queue_controls_internal_v1(ARRAY[p_request->>'queue']) control;
  IF v_fast THEN
    PERFORM workhorse.reject_fast_feature_v1(p_request->>'queue', 'debounce');
  END IF;
  IF p_request IS NULL OR jsonb_typeof(p_request) <> 'object'
     OR v_debounce IS NULL OR jsonb_typeof(v_debounce) <> 'object'
     OR v_debounce - ARRAY['key', 'scope', 'windowMs', 'schedule'] <> '{}'::jsonb
     OR NOT (v_debounce ?& ARRAY['key', 'windowMs', 'schedule'])
     OR jsonb_typeof(v_debounce->'key') <> 'string'
     OR (v_debounce ? 'scope' AND jsonb_typeof(v_debounce->'scope') <> 'string')
     OR jsonb_typeof(v_debounce->'windowMs') <> 'number'
     OR jsonb_typeof(v_debounce->'schedule') <> 'string' THEN
    RAISE EXCEPTION 'debounce requires key, windowMs, schedule, and only an optional scope';
  END IF;
  IF p_request ? 'idempotency' THEN
    RAISE EXCEPTION 'enqueue requests cannot combine idempotency and debounce';
  END IF;
  IF p_request ? 'runAt' THEN
    RAISE EXCEPTION 'debounced enqueue uses its PostgreSQL-owned window instead of runAt';
  END IF;
  IF COALESCE(p_request->'prerequisiteTaskId', 'null'::jsonb) <> 'null'::jsonb
     OR COALESCE(p_request->'dependencies', 'null'::jsonb) <> 'null'::jsonb THEN
    RAISE EXCEPTION
      'enqueue requests cannot combine debounce or throttle with prerequisiteTaskId or dependencies';
  END IF;

  v_key := v_debounce->>'key';
  v_scope := COALESCE(v_debounce->>'scope', 'default');
  v_window_ms := (v_debounce->>'windowMs')::numeric;
  v_schedule := v_debounce->>'schedule';
  IF v_key = '' OR octet_length(v_key) > 512 THEN
    RAISE EXCEPTION 'debounce key must contain between 1 and 512 UTF-8 bytes';
  END IF;
  IF v_scope = '' OR octet_length(v_scope) > 256 THEN
    RAISE EXCEPTION 'debounce scope must contain between 1 and 256 UTF-8 bytes';
  END IF;
  IF v_window_ms <> trunc(v_window_ms) OR v_window_ms NOT BETWEEN 1 AND 31536000000 THEN
    RAISE EXCEPTION 'debounce windowMs must be an integer between 1 and 31536000000';
  END IF;
  IF v_schedule NOT IN ('reset', 'preserve') THEN
    RAISE EXCEPTION 'debounce schedule must be reset or preserve';
  END IF;

  v_key_hash := workhorse.idempotency_key_hash_v1(v_scope, v_key);
  v_key_digest := left(encode(v_key_hash, 'hex'), 12);
  v_key_length := char_length(v_key);
  v_key_preview := CASE
    WHEN v_key_length <= 4 THEN repeat('•', v_key_length)
    WHEN v_key_length <= 8 THEN left(v_key, 2) || '…' || right(v_key, 2)
    ELSE left(v_key, 8) || '…' || right(v_key, 4)
  END;
  PERFORM pg_advisory_xact_lock(hashtextextended(v_scope || chr(31) || v_key, 0));

  -- Find the keyed task with no row lock, lock its runtime row, and then lock the key row again
  -- for that task. An operator that ran the task now or purged it holds the runtime row first and
  -- deletes the key row, so the second read then finds no row.
  SELECT identity.task_id
    INTO v_existing_task_id
    FROM workhorse.enqueue_idempotency identity
   WHERE identity.idempotency_scope = v_scope
     AND identity.idempotency_key_hash = v_key_hash;
  IF v_existing_task_id IS NOT NULL THEN
    SELECT runtime.*
      INTO v_runtime
      FROM workhorse.task_runtime runtime
     WHERE runtime.task_id = v_existing_task_id
     FOR UPDATE;
  END IF;
  SELECT identity.task_id, identity.request_fingerprint, identity.expires_at,
         identity.coalescing_mode
    INTO v_existing
    FROM workhorse.enqueue_idempotency identity
   WHERE identity.idempotency_scope = v_scope
     AND identity.idempotency_key_hash = v_key_hash
     AND identity.task_id = v_existing_task_id
   FOR UPDATE OF identity;
  v_has_identity := FOUND;
  IF NOT v_has_identity THEN
    v_runtime := NULL;
  END IF;
  v_now := clock_timestamp();

  IF v_has_identity AND v_existing.expires_at > v_now THEN
    IF v_existing.coalescing_mode <> 'debounce'
       OR v_runtime.state IS NULL
       OR v_runtime.state NOT IN ('ready', 'scheduled')
       OR v_runtime.attempt_started_at IS NOT NULL
       OR v_runtime.wait_name IS NOT NULL
       OR v_runtime.current_attempt > 1 THEN
      INSERT INTO workhorse.task_event(task_id, event_type, details, occurred_at)
      VALUES (v_existing.task_id, 'debounce_rejected', jsonb_build_object(
        'state', COALESCE(v_runtime.state, 'terminal'),
        'reason', CASE WHEN v_existing.coalescing_mode <> 'debounce'
          THEN 'incompatible_key_mode' ELSE 'not_pending' END,
        'debounce', jsonb_build_object(
          'scope', v_scope, 'key_preview', v_key_preview, 'key_digest', v_key_digest,
          'key_length', v_key_length, 'window_ms', v_window_ms, 'schedule', v_schedule
        )
      ), v_now);
      IF v_runtime.state IS NULL THEN
        UPDATE workhorse.task_outcome outcome
           SET history_through_at = GREATEST(outcome.history_through_at, v_now)
         WHERE outcome.task_id = v_existing.task_id;
      END IF;
      task_id := v_existing.task_id;
      outcome := 'non_replaceable';
      RETURN NEXT;
      RETURN;
    END IF;

    v_run_at := CASE WHEN v_schedule = 'reset'
      THEN v_now + v_window_ms * interval '1 millisecond' ELSE v_runtime.run_at END;
    v_expires_at := CASE WHEN v_schedule = 'reset'
      THEN v_now + v_window_ms * interval '1 millisecond' ELSE v_existing.expires_at END;
    v_normalized := (p_request - 'debounce') || jsonb_build_object(
      'runAt', v_run_at,
      'idempotency', jsonb_build_object('key', v_key, 'scope', v_scope, 'ttlMs', v_window_ms)
    );

    -- Validate the replacement with the checks of a plain enqueue, and then roll the validation
    -- back. The batch reads a later clock than this function. If the key expired between the two
    -- reads, the batch deletes the key row and writes a new task, and the rollback removes both.
    -- An idempotency conflict (P1001) is the usual end of the validation. Any other error of the
    -- request propagates unchanged.
    BEGIN
      PERFORM 1 FROM workhorse.enqueue_batch_v1(jsonb_build_array(v_normalized));
      RAISE EXCEPTION 'workhorse debounce validation complete';
    EXCEPTION
      WHEN SQLSTATE 'P1001' THEN
        NULL;
      WHEN raise_exception THEN
        GET STACKED DIAGNOSTICS v_validation_message = MESSAGE_TEXT;
        IF v_validation_message IS DISTINCT FROM 'workhorse debounce validation complete' THEN
          RAISE;
        END IF;
    END;

    PERFORM workhorse.check_budget_burst_internal_v1(v_normalized->>'budget', v_budget_cost);
    v_tags := ARRAY(
      SELECT jsonb_array_elements_text(COALESCE(v_normalized->'tags', '[]'::jsonb))
    );
    v_fingerprint_tags := ARRAY(
      SELECT unique_tags.tag
        FROM (SELECT DISTINCT tag FROM unnest(v_tags) tag) unique_tags
       ORDER BY unique_tags.tag COLLATE "C"
    );
    v_payload_redact_keys := ARRAY(
      SELECT key FROM jsonb_array_elements_text(
        COALESCE(v_normalized->'sensitivePayloadKeys', '[]'::jsonb)
      ) key ORDER BY key COLLATE "C"
    );
    v_result_redact_keys := ARRAY(
      SELECT key FROM jsonb_array_elements_text(
        COALESCE(v_normalized->'sensitiveResultKeys', '[]'::jsonb)
      ) key ORDER BY key COLLATE "C"
    );
    v_retry_policy := workhorse.normalize_retry_policy_v1(v_normalized->'retryPolicy');
    v_fingerprint := jsonb_build_object(
      'queue', v_normalized->>'queue',
      'type', v_normalized->>'type',
      'payload', COALESCE(v_normalized->'payload', 'null'::jsonb),
      'concurrencyKey', to_jsonb(v_normalized->>'concurrencyKey'),
      'contractVersion', to_jsonb(v_normalized->>'contractVersion'),
      'payloadMaxBytes', COALESCE((v_normalized->>'payloadMaxBytes')::numeric, 1048576),
      'resultMaxBytes', COALESCE((v_normalized->>'resultMaxBytes')::numeric, 1048576),
      'sensitivePayloadKeys', to_jsonb(v_payload_redact_keys),
      'sensitiveResultKeys', to_jsonb(v_result_redact_keys),
      'tags', to_jsonb(v_fingerprint_tags),
      'runAt', workhorse.idempotency_instant_v1(v_run_at),
      'deadline', workhorse.idempotency_instant_v1((v_normalized->>'deadline')::timestamptz),
      'executionTimeoutMs', to_jsonb((v_normalized->>'executionTimeoutMs')::numeric),
      'maxAttempts', COALESCE((v_normalized->>'maxAttempts')::integer, 25),
      'retryPolicy', v_retry_policy,
      'priority', COALESCE((v_normalized->>'priority')::integer, 0),
      'ttlMs', v_window_ms
    ) || CASE WHEN v_normalized->>'budget' IS NULL THEN '{}'::jsonb
         ELSE jsonb_strip_nulls(jsonb_build_object('budget', v_normalized->>'budget', 'budgetCost', v_budget_cost)) END;
    v_stored_digest := workhorse.sha256_hex_v1(v_existing.request_fingerprint::text);
    v_request_digest := workhorse.sha256_hex_v1(v_fingerprint::text);
    -- A replacement without a retry policy gets the default of its queue, as a new task does
    -- (ADR 0130). The fingerprint above holds the policy of the request.
    IF v_retry_policy IS NULL THEN
      v_retry_policy := v_queue_retry_policy;
    END IF;

    UPDATE workhorse.task SET
      queue_name = v_normalized->>'queue',
      task_type = v_normalized->>'type',
      concurrency_key = v_normalized->>'concurrencyKey',
      payload = COALESCE(v_normalized->'payload', 'null'::jsonb),
      contract_version = v_normalized->>'contractVersion',
      payload_max_bytes = COALESCE((v_normalized->>'payloadMaxBytes')::integer, 1048576),
      result_max_bytes = COALESCE((v_normalized->>'resultMaxBytes')::integer, 1048576),
      payload_redact_keys = v_payload_redact_keys,
      result_redact_keys = v_result_redact_keys,
      trace_context = v_normalized->'traceContext',
      tags = v_tags,
      priority = COALESCE((v_normalized->>'priority')::integer, 0),
      max_attempts = COALESCE((v_normalized->>'maxAttempts')::integer, 25),
      retry_policy = v_retry_policy,
      deadline_at = (v_normalized->>'deadline')::timestamptz,
      execution_timeout_ms = (v_normalized->>'executionTimeoutMs')::bigint,
      budget_name = v_normalized->>'budget',
      budget_cost = v_budget_cost
    WHERE id = v_existing.task_id;

    v_state := CASE WHEN v_run_at <= v_now THEN 'ready' ELSE 'scheduled' END;
    v_sequence := CASE
      WHEN v_state = 'ready' AND v_runtime.state = 'ready' THEN v_runtime.sequence
      WHEN v_state = 'ready' THEN nextval('workhorse.ready_sequence_seq')
      ELSE NULL
    END;
    UPDATE workhorse.task_runtime runtime SET
      queue_name = v_normalized->>'queue',
      concurrency_key = v_normalized->>'concurrencyKey',
      budget_name = v_normalized->>'budget',
      budget_cost = v_budget_cost,
      priority = COALESCE((v_normalized->>'priority')::integer, 0),
      state = v_state,
      run_at = v_run_at,
      ready_at = CASE WHEN v_state = 'ready'
        THEN COALESCE(v_runtime.ready_at, v_now) ELSE NULL END,
      sequence = v_sequence,
      deadline_at = (v_normalized->>'deadline')::timestamptz,
      updated_at = v_now
    WHERE runtime.task_id = v_existing.task_id;

    UPDATE workhorse.enqueue_idempotency SET
      request_fingerprint = v_fingerprint,
      expires_at = v_expires_at
    WHERE idempotency_scope = v_scope AND idempotency_key_hash = v_key_hash
      AND enqueue_idempotency.task_id = v_existing.task_id;

    INSERT INTO workhorse.task_event(task_id, event_type, details)
    VALUES (v_existing.task_id, 'debounced', jsonb_build_object(
      'state', v_state, 'run_at', v_run_at,
      'stored_request_digest', v_stored_digest, 'request_digest', v_request_digest,
      'debounce', jsonb_build_object(
        'scope', v_scope, 'key_preview', v_key_preview, 'key_digest', v_key_digest,
        'key_length', v_key_length, 'window_ms', v_window_ms, 'schedule', v_schedule,
        'expires_at', v_expires_at
      )
    ));
    IF (v_normalized->>'deadline')::timestamptz <= v_now THEN
      PERFORM workhorse.terminalize_deadline_v1(v_existing.task_id);
    ELSIF v_state = 'ready' THEN
      PERFORM pg_notify('workhorse_tasks', v_normalized->>'queue');
    END IF;
    task_id := v_existing.task_id;
    outcome := 'replaced';
    RETURN NEXT;
    RETURN;
  END IF;

  IF v_has_identity AND v_existing.expires_at <= v_now
     AND v_runtime.state IN ('ready', 'scheduled') THEN
    INSERT INTO workhorse.task_event(task_id, event_type, details)
    VALUES (v_existing.task_id, 'debounce_rejected', jsonb_build_object(
      'state', v_runtime.state, 'reason', 'window_elapsed_pending',
      'debounce', jsonb_build_object(
        'scope', v_scope, 'key_preview', v_key_preview, 'key_digest', v_key_digest,
        'key_length', v_key_length, 'window_ms', v_window_ms, 'schedule', v_schedule
      )
    ));
    task_id := v_existing.task_id;
    outcome := 'non_replaceable';
    RETURN NEXT;
    RETURN;
  END IF;

  v_run_at := v_now + v_window_ms * interval '1 millisecond';
  v_normalized := (p_request - 'debounce') || jsonb_build_object(
    'runAt', v_run_at,
    'idempotency', jsonb_build_object('key', v_key, 'scope', v_scope, 'ttlMs', v_window_ms)
  );
  SELECT * INTO v_row FROM workhorse.enqueue_batch_v1(jsonb_build_array(v_normalized));
  UPDATE workhorse.enqueue_idempotency SET coalescing_mode = 'debounce', expires_at = v_run_at
   WHERE idempotency_scope = v_scope AND idempotency_key_hash = v_key_hash;
  UPDATE workhorse.task_event event SET details = event.details || jsonb_build_object(
    'debounce', jsonb_build_object(
      'scope', v_scope, 'key_preview', v_key_preview, 'key_digest', v_key_digest,
      'key_length', v_key_length, 'window_ms', v_window_ms, 'schedule', v_schedule,
      'expires_at', v_run_at
    )
  ) || jsonb_build_object(
    'idempotency', jsonb_set(event.details->'idempotency', '{expires_at}', to_jsonb(v_run_at))
  ) WHERE event.task_id = v_row.task_id AND event.event_type = 'enqueued';
  task_id := v_row.task_id;
  outcome := CASE WHEN v_row.accepted THEN 'accepted' ELSE 'replayed' END;
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.enqueue_throttle_v1(p_request jsonb)
RETURNS TABLE (task_id uuid, outcome text)
LANGUAGE plpgsql
AS $$
DECLARE
  v_now timestamptz;
  v_throttle jsonb := p_request->'throttle';
  v_key text;
  v_scope text;
  v_key_hash bytea;
  v_key_digest text;
  v_key_length integer;
  v_window_ms numeric;
  v_expires_at timestamptz;
  v_existing record;
  v_normalized jsonb;
  v_row record;
BEGIN
  IF p_request ? 'handlerVersion' THEN
    RAISE EXCEPTION 'handlerVersion requires a direct enqueue without debounce or throttle';
  END IF;
  -- A throttled request returns before its call to enqueue_batch_v1, so the task type limit of
  -- that function is also checked here, before any lock (ADR 0133). The tier lock checks the queue
  -- name limit.
  IF octet_length(p_request->>'type') > 256 THEN
    RAISE EXCEPTION 'task type must contain at most 256 UTF-8 bytes';
  END IF;
  -- Throttle works on both tiers. The tier lock comes before the key lock, as in every enqueue.
  PERFORM workhorse.lock_queue_tiers_v1(ARRAY[p_request->>'queue']);
  IF p_request IS NULL OR jsonb_typeof(p_request) <> 'object'
     OR v_throttle IS NULL OR jsonb_typeof(v_throttle) <> 'object'
     OR v_throttle - ARRAY['key', 'scope', 'windowMs'] <> '{}'::jsonb
     OR NOT (v_throttle ?& ARRAY['key', 'windowMs'])
     OR jsonb_typeof(v_throttle->'key') <> 'string'
     OR (v_throttle ? 'scope' AND jsonb_typeof(v_throttle->'scope') <> 'string')
     OR jsonb_typeof(v_throttle->'windowMs') <> 'number' THEN
    RAISE EXCEPTION 'throttle requires key, windowMs, and only an optional scope';
  END IF;
  IF p_request ? 'idempotency' OR p_request ? 'debounce' THEN
    RAISE EXCEPTION 'enqueue requests cannot combine idempotency, debounce, or throttle';
  END IF;
  IF COALESCE(p_request->'prerequisiteTaskId', 'null'::jsonb) <> 'null'::jsonb
     OR COALESCE(p_request->'dependencies', 'null'::jsonb) <> 'null'::jsonb THEN
    RAISE EXCEPTION
      'enqueue requests cannot combine debounce or throttle with prerequisiteTaskId or dependencies';
  END IF;

  v_key := v_throttle->>'key';
  v_scope := COALESCE(v_throttle->>'scope', 'default');
  v_window_ms := (v_throttle->>'windowMs')::numeric;
  IF v_key = '' OR octet_length(v_key) > 512 THEN
    RAISE EXCEPTION 'throttle key must contain between 1 and 512 UTF-8 bytes';
  END IF;
  IF v_scope = '' OR octet_length(v_scope) > 256 THEN
    RAISE EXCEPTION 'throttle scope must contain between 1 and 256 UTF-8 bytes';
  END IF;
  IF v_window_ms <> trunc(v_window_ms) OR v_window_ms NOT BETWEEN 1 AND 31536000000 THEN
    RAISE EXCEPTION 'throttle windowMs must be an integer between 1 and 31536000000';
  END IF;

  v_key_hash := workhorse.idempotency_key_hash_v1(v_scope, v_key);
  v_key_digest := left(encode(v_key_hash, 'hex'), 12);
  v_key_length := char_length(v_key);
  PERFORM pg_advisory_xact_lock(hashtextextended(v_scope || chr(31) || v_key, 0));
  v_now := clock_timestamp();
  SELECT identity.task_id, identity.expires_at, identity.coalescing_mode
    INTO v_existing
    FROM workhorse.enqueue_idempotency identity
   WHERE identity.idempotency_scope = v_scope
     AND identity.idempotency_key_hash = v_key_hash
   FOR UPDATE OF identity;
  IF FOUND AND v_existing.expires_at > v_now
     AND v_existing.coalescing_mode <> 'throttle' THEN
    RAISE EXCEPTION 'throttle key is retained for incompatible coalescing mode';
  END IF;

  v_normalized := (p_request - 'throttle') || jsonb_build_object(
    'idempotency', jsonb_build_object('key', v_key, 'scope', v_scope, 'ttlMs', v_window_ms)
  );
  SELECT * INTO v_row FROM workhorse.enqueue_batch_v1(jsonb_build_array(v_normalized));
  IF v_row.accepted THEN
    UPDATE workhorse.enqueue_idempotency SET coalescing_mode = 'throttle'
    WHERE idempotency_scope = v_scope AND idempotency_key_hash = v_key_hash;
  END IF;
  SELECT expires_at INTO v_expires_at
    FROM workhorse.enqueue_idempotency
   WHERE idempotency_scope = v_scope AND idempotency_key_hash = v_key_hash;
  IF v_row.accepted THEN
    UPDATE workhorse.task_event event SET details = event.details || jsonb_build_object(
      'throttle', jsonb_build_object(
        'scope', v_scope, 'key_digest', v_key_digest, 'key_length', v_key_length,
        'window_ms', v_window_ms, 'expires_at', v_expires_at
      )
    ) WHERE event.task_id = v_row.task_id AND event.event_type = 'enqueued';
  -- A fast-tier task writes no throttled event (ADR 0077). The retained task decides, because one
  -- scoped key can name a task on another queue. Exactly one fast row exists for a fast-tier task.
  ELSIF NOT EXISTS (
          SELECT 1 FROM workhorse.fast_task_runtime runtime WHERE runtime.task_id = v_row.task_id
        )
    AND NOT EXISTS (
          SELECT 1 FROM workhorse.fast_task_outcome outcome WHERE outcome.task_id = v_row.task_id
        ) THEN
    INSERT INTO workhorse.task_event(task_id, event_type, details)
    VALUES (v_row.task_id, 'throttled', jsonb_build_object(
      'throttle', jsonb_build_object(
        'scope', v_scope, 'key_digest', v_key_digest, 'key_length', v_key_length,
        'window_ms', v_window_ms, 'expires_at', v_expires_at
      )
    ));
  END IF;
  task_id := v_row.task_id;
  outcome := CASE WHEN v_row.accepted THEN 'accepted' ELSE 'coalesced' END;
  RETURN NEXT;
END;
$$;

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
BEGIN
  IF p_children @? '$[*].request.handlerVersion' THEN
    RAISE EXCEPTION 'child tasks cannot use handlerVersion';
  END IF;
  IF p_mode NOT IN ('settled', 'all_success') THEN
    RAISE EXCEPTION 'child join mode must be settled or all_success';
  END IF;
  IF p_children IS NULL OR jsonb_typeof(p_children) <> 'array' THEN
    RAISE EXCEPTION 'children must be a JSON array';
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

  SELECT runtime.* INTO v_runtime
    FROM workhorse.task_runtime runtime
    JOIN workhorse.task task ON task.id = runtime.task_id
   WHERE runtime.task_id = p_parent_task_id
     AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id
     AND runtime.fence_token = p_fence_token
   FOR UPDATE OF runtime;
  IF FOUND THEN
    SELECT task.result_max_bytes INTO STRICT v_result_limit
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

  PERFORM 1 FROM workhorse.task_child edge
   WHERE edge.parent_task_id = p_parent_task_id
   ORDER BY edge.child_name FOR UPDATE;
  SELECT count(*)::integer INTO v_existing_count FROM workhorse.task_child edge
   WHERE edge.parent_task_id = p_parent_task_id;

  IF jsonb_array_length(p_children) = 0 THEN
    IF v_existing_count > 0 THEN
      RETURN QUERY VALUES (
        'conflict'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit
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
        ON edge.parent_task_id = p_parent_task_id AND edge.child_name = item->>'name'
      WHERE edge.child_task_id IS NULL
         OR workhorse.child_budget_identity_internal_v1(edge.request_fingerprint)
           <> workhorse.child_budget_identity_internal_v1(item->'request')
    ) OR EXISTS (
      SELECT 1 FROM workhorse.task_child edge
       WHERE edge.parent_task_id = p_parent_task_id AND NOT edge.created_as_set
    ) OR EXISTS (
      SELECT 1
        FROM workhorse.task_dependency dependency
        JOIN workhorse.task_child edge
          ON edge.parent_task_id = p_parent_task_id
         AND edge.child_task_id = dependency.prerequisite_task_id
       WHERE dependency.dependent_task_id = p_parent_task_id
         AND (
           dependency.on_success <> 'release'
           OR dependency.on_failure <> CASE WHEN p_mode = 'settled' THEN 'release' ELSE 'fail' END
           OR dependency.on_cancellation <> CASE WHEN p_mode = 'settled' THEN 'release' ELSE 'cancel' END
         )
    ) THEN
      RETURN QUERY VALUES (
        'conflict'::text, NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit
      );
      RETURN;
    END IF;
    IF EXISTS (
      SELECT 1 FROM workhorse.task_child edge
      LEFT JOIN workhorse.task_outcome outcome ON outcome.task_id = edge.child_task_id
       WHERE edge.parent_task_id = p_parent_task_id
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

    SELECT jsonb_object_agg(edge.child_name, joined.value),
           jsonb_agg(jsonb_build_object(
             'childTaskId', edge.child_task_id,
             'name', edge.child_name,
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
        ON edge.parent_task_id = p_parent_task_id AND edge.child_name = input.item->>'name'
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
    v_result_bytes := octet_length(v_results::text);
    IF v_result_bytes > v_result_limit THEN
      RETURN QUERY VALUES (
        'result_too_large'::text, NULL::jsonb, NULL::jsonb, v_result_bytes, v_result_limit
      );
      RETURN;
    END IF;
    IF v_had_unjoined THEN
      UPDATE workhorse.task_child edge SET joined_at = v_now
       WHERE edge.parent_task_id = p_parent_task_id AND edge.joined_at IS NULL;
      INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
        VALUES (
          p_parent_task_id, v_runtime.current_attempt, 'children_joined',
          jsonb_build_object(
            'child_count', v_existing_count,
            'names', (SELECT jsonb_agg(item->>'name' ORDER BY ordinality)
              FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)),
            'fence_token', p_fence_token::text,
            'result_bytes', v_result_bytes
          )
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
      SELECT * INTO v_enqueue
        FROM workhorse.enqueue_many_v1(jsonb_build_array(v_item.item->'request'));
      IF v_enqueue.outcome <> 'accepted' THEN
        RAISE EXCEPTION 'child enqueue must create one new task';
      END IF;
      INSERT INTO workhorse.task_child(
        parent_task_id, child_task_id, child_name, request_fingerprint, created_at, created_as_set
      ) VALUES (
        p_parent_task_id, v_enqueue.task_id, v_item.item->>'name', v_item.item->'request', v_now, true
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
             'name', edge.child_name,
             'type', task.task_type,
             'createdAt', edge.created_at,
             'joinedAt', edge.joined_at
           ) ORDER BY input.ordinality)
      INTO v_children
      FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)
      JOIN workhorse.task_child edge
        ON edge.parent_task_id = p_parent_task_id AND edge.child_name = input.item->>'name'
      JOIN workhorse.task task ON task.id = edge.child_task_id;
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
      VALUES (
        p_parent_task_id, v_runtime.current_attempt, 'children_created',
        jsonb_build_object(
          'child_count', jsonb_array_length(p_children),
          'names', (SELECT jsonb_agg(item->>'name' ORDER BY ordinality)
            FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)),
          'fence_token', p_fence_token::text
        )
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
BEGIN
  IF p_children @? '$[*].request.handlerVersion' THEN
    RAISE EXCEPTION 'child tasks cannot use handlerVersion';
  END IF;
  IF p_mode NOT IN ('settled', 'all_success') THEN
    RAISE EXCEPTION 'child join mode must be settled or all_success';
  END IF;
  IF p_children IS NULL OR jsonb_typeof(p_children) <> 'array' THEN
    RAISE EXCEPTION 'children must be a JSON array';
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

  SELECT runtime.* INTO v_runtime
    FROM workhorse.task_runtime runtime
    JOIN workhorse.task task ON task.id = runtime.task_id
   WHERE runtime.task_id = p_parent_task_id
     AND runtime.state = 'active'
     AND runtime.worker_id = p_worker_id
     AND runtime.fence_token = p_fence_token
   FOR UPDATE OF runtime;
  IF FOUND THEN
    SELECT task.result_max_bytes INTO STRICT v_result_limit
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

  PERFORM 1 FROM workhorse.task_child edge
   WHERE edge.parent_task_id = p_parent_task_id
   ORDER BY edge.child_name FOR UPDATE;
  SELECT count(*)::integer, COALESCE(bool_or(edge.last_seen_fence_token = p_fence_token), false)
    INTO v_existing_count, v_same_activation
    FROM workhorse.task_child edge
   WHERE edge.parent_task_id = p_parent_task_id;
  v_same_names := v_existing_count = jsonb_array_length(p_children) AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_children) input(item)
    LEFT JOIN workhorse.task_child edge
      ON edge.parent_task_id = p_parent_task_id AND edge.child_name = item->>'name'
     WHERE edge.child_task_id IS NULL
  );

  IF jsonb_array_length(p_children) = 0 THEN
    IF v_existing_count > 0 THEN
      RETURN QUERY VALUES (
        CASE WHEN v_same_activation AND NOT v_same_names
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
        ON edge.parent_task_id = p_parent_task_id AND edge.child_name = item->>'name'
      WHERE edge.child_task_id IS NULL
         OR workhorse.child_budget_identity_internal_v1(edge.request_fingerprint)
           <> workhorse.child_budget_identity_internal_v1(item->'request')
    ) OR EXISTS (
      SELECT 1 FROM workhorse.task_child edge
       WHERE edge.parent_task_id = p_parent_task_id AND NOT edge.created_as_set
    ) OR EXISTS (
      SELECT 1
        FROM workhorse.task_dependency dependency
        JOIN workhorse.task_child edge
          ON edge.parent_task_id = p_parent_task_id
         AND edge.child_task_id = dependency.prerequisite_task_id
       WHERE dependency.dependent_task_id = p_parent_task_id
         AND (
           dependency.on_success <> 'release'
           OR dependency.on_failure <> CASE WHEN p_mode = 'settled' THEN 'release' ELSE 'fail' END
           OR dependency.on_cancellation <> CASE WHEN p_mode = 'settled' THEN 'release' ELSE 'cancel' END
         )
    ) THEN
      RETURN QUERY VALUES (
        CASE WHEN v_same_activation AND NOT v_same_names
          THEN 'limit_exceeded' ELSE 'conflict' END::text,
        NULL::jsonb, NULL::jsonb, NULL::integer, v_result_limit
      );
      RETURN;
    END IF;
    IF EXISTS (
      SELECT 1 FROM workhorse.task_child edge
      LEFT JOIN workhorse.task_outcome outcome ON outcome.task_id = edge.child_task_id
       WHERE edge.parent_task_id = p_parent_task_id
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

    SELECT jsonb_object_agg(edge.child_name, joined.value),
           jsonb_agg(jsonb_build_object(
             'childTaskId', edge.child_task_id,
             'name', edge.child_name,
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
        ON edge.parent_task_id = p_parent_task_id AND edge.child_name = input.item->>'name'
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
    v_result_bytes := octet_length(v_results::text);
    IF v_result_bytes > v_result_limit THEN
      RETURN QUERY VALUES (
        'result_too_large'::text, NULL::jsonb, NULL::jsonb, v_result_bytes, v_result_limit
      );
      RETURN;
    END IF;
    -- Record the join of this activation even if a previous run already joined the set.
    UPDATE workhorse.task_child edge SET last_seen_fence_token = p_fence_token
     WHERE edge.parent_task_id = p_parent_task_id;
    IF v_had_unjoined THEN
      UPDATE workhorse.task_child edge SET joined_at = v_now
       WHERE edge.parent_task_id = p_parent_task_id AND edge.joined_at IS NULL;
      INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
        VALUES (
          p_parent_task_id, v_runtime.current_attempt, 'children_joined',
          jsonb_build_object(
            'child_count', v_existing_count,
            'names', (SELECT jsonb_agg(item->>'name' ORDER BY ordinality)
              FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)),
            'fence_token', p_fence_token::text,
            'result_bytes', v_result_bytes
          )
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
      SELECT * INTO v_enqueue
        FROM workhorse.enqueue_many_v1(jsonb_build_array(v_item.item->'request'));
      IF v_enqueue.outcome <> 'accepted' THEN
        RAISE EXCEPTION 'child enqueue must create one new task';
      END IF;
      INSERT INTO workhorse.task_child(
        parent_task_id, child_task_id, child_name, request_fingerprint, created_at, created_as_set,
        last_seen_fence_token
      ) VALUES (
        p_parent_task_id, v_enqueue.task_id, v_item.item->>'name', v_item.item->'request', v_now, true,
        p_fence_token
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
             'name', edge.child_name,
             'type', task.task_type,
             'createdAt', edge.created_at,
             'joinedAt', edge.joined_at
           ) ORDER BY input.ordinality)
      INTO v_children
      FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)
      JOIN workhorse.task_child edge
        ON edge.parent_task_id = p_parent_task_id AND edge.child_name = input.item->>'name'
      JOIN workhorse.task task ON task.id = edge.child_task_id;
    INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
      VALUES (
        p_parent_task_id, v_runtime.current_attempt, 'children_created',
        jsonb_build_object(
          'child_count', jsonb_array_length(p_children),
          'names', (SELECT jsonb_agg(item->>'name' ORDER BY ordinality)
            FROM jsonb_array_elements(p_children) WITH ORDINALITY input(item, ordinality)),
          'fence_token', p_fence_token::text
        )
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

CREATE OR REPLACE FUNCTION workhorse.enqueue_many_v2(p_requests jsonb)
RETURNS TABLE (ordinal integer, task_id uuid, outcome text, reason text)
LANGUAGE plpgsql
AS $$
DECLARE
  v_diagnostic text;
  v_request jsonb;
  v_ordinal integer;
  v_row record;
  v_lock record;
  v_error_message text;
  v_error_detail text;
  v_contract_mismatch jsonb;
  v_fast_queue text;
  v_fast_queues text[];
BEGIN
  IF p_requests IS NULL OR jsonb_typeof(p_requests) <> 'array' THEN
    RAISE EXCEPTION 'requests must be a JSON array';
  END IF;
  IF jsonb_array_length(p_requests) > 1000 THEN
    RAISE EXCEPTION 'enqueue batch exceeds maximum size of 1000';
  END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_requests) input(request)
     WHERE request ? 'handlerVersion' AND request ?| ARRAY['debounce', 'throttle']
  ) THEN
    RAISE EXCEPTION 'handlerVersion cannot be combined with debounce or throttle';
  END IF;

  SELECT jsonb_build_object(
           'taskTypes', jsonb_agg(mismatch.task_type ORDER BY mismatch.task_type COLLATE "C")
         )
    INTO v_contract_mismatch
    FROM (
      SELECT DISTINCT request->>'type' AS task_type
        FROM jsonb_array_elements(p_requests) input(request)
        JOIN workhorse.contract_policy policy ON policy.task_type = request->>'type'
       WHERE request ? 'contractVersion'
         AND request->>'contractVersion' IS DISTINCT FROM policy.current_version
  ) mismatch;
  IF jsonb_typeof(v_contract_mismatch->'taskTypes') = 'array' THEN
    ordinal := 0;
    task_id := NULL;
    outcome := 'contract_mismatch';
    reason := v_contract_mismatch::text;
    RETURN NEXT;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1
      FROM jsonb_array_elements(p_requests) input(request)
     WHERE (request ? 'idempotency')::integer
         + (request ? 'debounce')::integer
         + (request ? 'throttle')::integer > 1
  ) THEN
    RAISE EXCEPTION 'enqueue requests cannot combine idempotency, debounce, or throttle';
  END IF;

  IF EXISTS (
    SELECT keyed.scope, keyed.key
      FROM (
        SELECT COALESCE(request->'idempotency'->>'scope', 'default') AS scope,
               request->'idempotency'->>'key' AS key, 'idempotency' AS mode
          FROM jsonb_array_elements(p_requests) input(request) WHERE request ? 'idempotency'
        UNION ALL
        SELECT COALESCE(request->'debounce'->>'scope', 'default') AS scope,
               request->'debounce'->>'key' AS key, 'debounce' AS mode
          FROM jsonb_array_elements(p_requests) input(request) WHERE request ? 'debounce'
        UNION ALL
        SELECT COALESCE(request->'throttle'->>'scope', 'default') AS scope,
               request->'throttle'->>'key' AS key, 'throttle' AS mode
          FROM jsonb_array_elements(p_requests) input(request) WHERE request ? 'throttle'
      ) keyed
     WHERE keyed.key IS NOT NULL
     GROUP BY keyed.scope, keyed.key
    HAVING count(DISTINCT keyed.mode) > 1
  ) THEN
    RAISE EXCEPTION 'one enqueue batch cannot reuse a scoped key across incompatible coalescing modes';
  END IF;

  FOR v_lock IN
    SELECT ordered.scope, ordered.key
      FROM (
        SELECT DISTINCT keyed.scope COLLATE "C" AS scope, keyed.key COLLATE "C" AS key
          FROM (
        SELECT COALESCE(request->'debounce'->>'scope', 'default') AS scope,
               request->'debounce'->>'key' AS key
          FROM jsonb_array_elements(p_requests) input(request) WHERE request ? 'debounce'
        UNION ALL
        SELECT COALESCE(request->'throttle'->>'scope', 'default') AS scope,
               request->'throttle'->>'key' AS key
          FROM jsonb_array_elements(p_requests) input(request) WHERE request ? 'throttle'
        UNION ALL
        SELECT COALESCE(request->'idempotency'->>'scope', 'default') AS scope,
               request->'idempotency'->>'key' AS key
          FROM jsonb_array_elements(p_requests) input(request) WHERE request ? 'idempotency'
          ) keyed
         WHERE keyed.key IS NOT NULL
      ) ordered
     ORDER BY ordered.scope, ordered.key
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(v_lock.scope || chr(31) || v_lock.key, 0));
  END LOOP;

  IF EXISTS (
    SELECT 1
      FROM jsonb_array_elements(p_requests) input(request)
      JOIN workhorse.enqueue_idempotency identity
        ON identity.idempotency_scope = COALESCE(request->'idempotency'->>'scope', 'default')
       AND identity.idempotency_key_hash = workhorse.idempotency_key_hash_v1(
             COALESCE(request->'idempotency'->>'scope', 'default'),
             request->'idempotency'->>'key'
           )
     WHERE request ? 'idempotency'
       AND jsonb_typeof(request->'idempotency') = 'object'
       AND jsonb_typeof(request->'idempotency'->'key') = 'string'
       AND identity.expires_at > clock_timestamp()
       AND identity.coalescing_mode <> 'idempotency'
  ) THEN
    RAISE EXCEPTION 'idempotency key is retained for incompatible coalescing mode';
  END IF;

  -- Every enqueue call takes its key locks, then its tier locks, then its row locks (SM-2006). A
  -- batch with a debounce or throttle member enqueues member by member after the prerequisite row
  -- locks below. Outside read committed, a tier lock creates the queue_control row of a new queue,
  -- so the batch locks the tier of every member queue here, in name order, before any request
  -- runs. At read committed a tier lock takes no row lock, so the plain members keep their own
  -- tier locks and the call runs as before. A plain batch passes no queue, and enqueue_batch_v1
  -- locks its tiers before its row locks. A queue name that enqueue_batch_v1 rejects is left to
  -- that rejection.
  v_fast_queues := workhorse.lock_queue_tiers_v1(ARRAY(
    SELECT DISTINCT candidate->>'queue'
      FROM jsonb_array_elements(p_requests) candidate
     WHERE candidate ? 'debounce' OR candidate ? 'throttle'
        OR (COALESCE(candidate->>'queue', '') <> ''
            AND octet_length(candidate->>'queue') <= 256
            AND current_setting('transaction_isolation')
                NOT IN ('read committed', 'read uncommitted')
            AND EXISTS (
                  SELECT 1 FROM jsonb_array_elements(p_requests) keyed(request)
                   WHERE keyed.request ? 'debounce' OR keyed.request ? 'throttle'
                ))
  ));
  -- Report a debounce request on a fast-tier queue with its ordinal.
  SELECT input.request->>'queue', input.ordinality::integer
    INTO v_fast_queue, v_ordinal
    FROM jsonb_array_elements(p_requests) WITH ORDINALITY input(request, ordinality)
   WHERE input.request ? 'debounce'
     AND input.request->>'queue' = ANY(v_fast_queues)
   ORDER BY input.ordinality
   LIMIT 1;
  IF FOUND THEN
    PERFORM workhorse.reject_fast_feature_v1(v_fast_queue, 'debounce', v_ordinal);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(p_requests) input(request)
     WHERE request ? 'debounce' OR request ? 'throttle'
  ) THEN
    RETURN QUERY
      SELECT result.ordinal, result.task_id,
             CASE WHEN result.accepted THEN 'accepted' ELSE 'replayed' END,
             NULL::text
        FROM workhorse.enqueue_batch_v2(p_requests) result ORDER BY result.ordinal;
    RETURN;
  END IF;

  -- A debounce or throttle member makes the batch enqueue member by member. Each plain member
  -- would then lock only its own prerequisites, so lock every member's prerequisites first.
  PERFORM workhorse.lock_enqueue_prerequisites_internal_v1(p_requests);

  FOR v_request, v_ordinal IN
    SELECT request, ordinality::integer
      FROM jsonb_array_elements(p_requests) WITH ORDINALITY input(request, ordinality)
     ORDER BY ordinality
  LOOP
    IF v_request ? 'debounce' THEN
      SELECT * INTO v_row FROM workhorse.enqueue_debounce_v1(v_request);
      ordinal := v_ordinal;
      task_id := v_row.task_id;
      outcome := v_row.outcome;
      reason := CASE WHEN outcome = 'non_replaceable' THEN (
        SELECT event.details->>'reason'
          FROM workhorse.task_event event
         WHERE event.task_id = v_row.task_id
           AND event.event_type = 'debounce_rejected'
         ORDER BY event.occurred_at DESC, event.event_id DESC
         LIMIT 1
      ) ELSE NULL END;
    ELSIF v_request ? 'throttle' THEN
      BEGIN
        SELECT * INTO v_row FROM workhorse.enqueue_throttle_v1(v_request);
      EXCEPTION
        WHEN SQLSTATE 'P1001' THEN
          GET STACKED DIAGNOSTICS
            v_error_message = MESSAGE_TEXT,
            v_error_detail = PG_EXCEPTION_DETAIL;
          v_diagnostic := (v_error_detail::jsonb || jsonb_build_object('ordinal', v_ordinal))::text;
          RAISE EXCEPTION USING
            ERRCODE = 'P1001',
            MESSAGE = v_error_message,
            DETAIL = v_diagnostic,
            HINT = v_diagnostic;
        -- A fast-tier rejection of the member reports the ordinal of the member in the batch.
        WHEN SQLSTATE 'P1007' THEN
          GET STACKED DIAGNOSTICS
            v_error_message = MESSAGE_TEXT,
            v_error_detail = PG_EXCEPTION_DETAIL;
          v_diagnostic := (v_error_detail::jsonb || jsonb_build_object('ordinal', v_ordinal))::text;
          RAISE EXCEPTION USING
            ERRCODE = 'P1007',
            MESSAGE = v_error_message,
            DETAIL = v_diagnostic,
            HINT = v_diagnostic;
      END;
      ordinal := v_ordinal;
      task_id := v_row.task_id;
      outcome := v_row.outcome;
      reason := NULL;
    ELSE
      BEGIN
        SELECT * INTO v_row FROM workhorse.enqueue_batch_v2(jsonb_build_array(v_request));
      EXCEPTION
        WHEN SQLSTATE 'P1001' THEN
          GET STACKED DIAGNOSTICS
            v_error_message = MESSAGE_TEXT,
            v_error_detail = PG_EXCEPTION_DETAIL;
          v_diagnostic := (v_error_detail::jsonb || jsonb_build_object('ordinal', v_ordinal))::text;
          RAISE EXCEPTION USING
            ERRCODE = 'P1001',
            MESSAGE = v_error_message,
            DETAIL = v_diagnostic,
            HINT = v_diagnostic;
        -- A fast-tier rejection of the member reports the ordinal of the member in the batch.
        WHEN SQLSTATE 'P1007' THEN
          GET STACKED DIAGNOSTICS
            v_error_message = MESSAGE_TEXT,
            v_error_detail = PG_EXCEPTION_DETAIL;
          v_diagnostic := (v_error_detail::jsonb || jsonb_build_object('ordinal', v_ordinal))::text;
          RAISE EXCEPTION USING
            ERRCODE = 'P1007',
            MESSAGE = v_error_message,
            DETAIL = v_diagnostic,
            HINT = v_diagnostic;
      END;
      ordinal := v_ordinal;
      task_id := v_row.task_id;
      outcome := CASE WHEN v_row.accepted THEN 'accepted' ELSE 'replayed' END;
      reason := NULL;
    END IF;
    RETURN NEXT;
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.enqueue_many_v1(p_requests jsonb)
RETURNS TABLE (ordinal integer, task_id uuid, outcome text, reason text)
LANGUAGE plpgsql
AS $$
BEGIN
  IF jsonb_typeof(p_requests) = 'array' AND p_requests @? '$[*].handlerVersion' THEN
    RAISE EXCEPTION 'task groups and callbacks cannot use handlerVersion; a direct request requires enqueue_many_v2';
  END IF;
  RETURN QUERY SELECT * FROM workhorse.enqueue_many_v2(p_requests);
END;
$$;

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
  v_route text[];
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
  PERFORM workhorse.check_budget_burst_internal_v1(v_task.budget_name, v_task.budget_cost);

  v_route := CASE WHEN v_task.handler_version IS NOT NULL
    THEN ARRAY[v_task.task_type, v_task.handler_version] END;
  target_task_id := gen_random_uuid();
  INSERT INTO workhorse.task(
    id, queue_name, task_type, concurrency_key, priority, payload, contract_version,
    payload_max_bytes, result_max_bytes,
    payload_redact_keys, result_redact_keys, tags, max_attempts, retry_policy,
    deadline_at, execution_timeout_ms, budget_name, budget_cost, handler_version
  ) VALUES (
    target_task_id, v_task.queue_name, v_task.task_type, v_task.concurrency_key, v_task.priority,
    v_task.payload, v_task.contract_version,
    v_task.payload_max_bytes, v_task.result_max_bytes,
    v_task.payload_redact_keys, v_task.result_redact_keys, v_task.tags,
    v_task.max_attempts, v_task.retry_policy, NULL, v_task.execution_timeout_ms,
    v_task.budget_name, v_task.budget_cost, v_task.handler_version
  );
  IF v_target_fast THEN
    INSERT INTO workhorse.fast_task_runtime(
      task_id, queue_name, task_type, state, priority, run_at, sequence, payload, contract_version,
      result_max_bytes, redact, retry_policy, max_attempts, execution_timeout_ms, enqueued_at, handler_route
    ) VALUES (
      target_task_id, v_task.queue_name, v_task.task_type, 'ready', v_task.priority, v_now,
      nextval('workhorse.ready_sequence_seq'), v_task.payload, v_task.contract_version,
      v_task.result_max_bytes,
      cardinality(v_task.payload_redact_keys) > 0 OR cardinality(v_task.result_redact_keys) > 0,
      v_task.retry_policy, v_task.max_attempts, v_task.execution_timeout_ms, v_now, v_route
    );
  ELSE
    INSERT INTO workhorse.task_runtime(
      task_id, queue_name, concurrency_key, priority, state, current_attempt, run_at, ready_at, sequence,
      deadline_at, budget_name, budget_cost, handler_route
    ) VALUES (
      target_task_id, v_task.queue_name, v_task.concurrency_key, v_task.priority, 'ready', 1, v_now, v_now,
      nextval('workhorse.ready_sequence_seq'), NULL, v_task.budget_name, v_task.budget_cost, v_route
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

CREATE OR REPLACE FUNCTION workhorse.handler_version_backlog_v1(
  p_queue_name text, p_served jsonb, p_after_task_id uuid DEFAULT NULL
) RETURNS TABLE (
  task_type text, handler_version text, state text, tasks bigint, oldest_run_at timestamptz,
  matched boolean, next_after_task_id uuid
)
LANGUAGE sql STABLE
AS $$
  WITH live AS MATERIALIZED (
    (SELECT task_id, handler_route, state, run_at FROM workhorse.task_runtime
      WHERE queue_name = p_queue_name AND handler_route IS NOT NULL
        AND task_id > COALESCE(p_after_task_id, '00000000-0000-0000-0000-000000000000'::uuid)
      ORDER BY task_id LIMIT 1001)
    UNION ALL
    (SELECT task_id, handler_route,
            CASE WHEN state = 'ready' AND run_at > statement_timestamp() THEN 'scheduled'
                 ELSE state END, run_at FROM workhorse.fast_task_runtime
      WHERE queue_name = p_queue_name AND handler_route IS NOT NULL
        AND task_id > COALESCE(p_after_task_id, '00000000-0000-0000-0000-000000000000'::uuid)
      ORDER BY task_id LIMIT 1001)
    ORDER BY task_id LIMIT 1001
  ), page AS (
    SELECT * FROM live ORDER BY task_id LIMIT 1000
  )
  SELECT handler_route[1], handler_route[2], state, count(*), min(run_at),
         COALESCE((p_served -> handler_route[1]) @> jsonb_build_array(handler_route[2]), false),
         CASE WHEN (SELECT count(*) FROM live) > 1000 THEN
           (SELECT task_id FROM live ORDER BY task_id OFFSET 999 LIMIT 1) END
    FROM page GROUP BY handler_route, state;
$$;

CREATE OR REPLACE FUNCTION workhorse.check_handler_versions_internal_v1(
  p_handler_versions jsonb, p_task_types text[]
)
RETURNS void
LANGUAGE plpgsql IMMUTABLE
AS $$
BEGIN
  IF p_handler_versions IS NULL THEN RETURN; END IF;
  IF jsonb_typeof(p_handler_versions) <> 'object' THEN
    RAISE EXCEPTION 'handler versions must be a JSON object';
  END IF;
  IF (SELECT count(*) FROM jsonb_object_keys(p_handler_versions)) > 100 THEN
    RAISE EXCEPTION 'handler versions can name at most 100 task types';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_each(p_handler_versions) entry
     WHERE octet_length(entry.key) NOT BETWEEN 1 AND 256
        OR (p_task_types IS NOT NULL AND NOT COALESCE(entry.key COLLATE "C" = ANY(p_task_types), false))
        OR jsonb_typeof(entry.value) <> 'string'
        OR octet_length(entry.value #>> '{}') NOT BETWEEN 1 AND 256
  ) THEN
    RAISE EXCEPTION 'handler versions must map selected task types to strings of 1 through 256 UTF-8 bytes';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.handler_ready_head_internal_v1(
  p_queue_name text, p_task_types text[], p_handler_versions jsonb
) RETURNS TABLE (
  task_id uuid, priority integer, sequence bigint, deadline_at timestamptz,
  budget_name text, budget_cost integer, concurrency_key text, execution_used_ms bigint
)
LANGUAGE sql STABLE
AS $$
  (SELECT runtime.task_id, runtime.priority, runtime.sequence, runtime.deadline_at,
            runtime.budget_name, runtime.budget_cost, runtime.concurrency_key, runtime.execution_used_ms
     FROM workhorse.task_runtime runtime
    WHERE runtime.queue_name = p_queue_name AND runtime.state = 'ready'
      AND runtime.handler_route IS NULL
    ORDER BY priority DESC, sequence, task_id
    LIMIT 1000)
  UNION ALL
  SELECT matched.*
    FROM jsonb_each_text(p_handler_versions) route
    CROSS JOIN LATERAL (
      SELECT runtime.task_id, runtime.priority, runtime.sequence, runtime.deadline_at,
            runtime.budget_name, runtime.budget_cost, runtime.concurrency_key, runtime.execution_used_ms
        FROM workhorse.task_runtime runtime
       WHERE runtime.queue_name = p_queue_name AND runtime.state = 'ready'
         AND runtime.handler_route = ARRAY[route.key, route.value] COLLATE "C"
       ORDER BY priority DESC, sequence, task_id
       LIMIT 1000
    ) matched
   WHERE p_task_types IS NULL OR route.key = ANY (p_task_types)
   ORDER BY priority DESC, sequence, task_id
   LIMIT 1000;
$$;

CREATE OR REPLACE FUNCTION workhorse.fast_handler_ready_head_internal_v1(
  p_queue_name text, p_task_types text[], p_handler_versions jsonb
) RETURNS TABLE (
  task_id uuid, priority integer, sequence bigint, deadline_at timestamptz,
  task_type text, run_at timestamptz
)
LANGUAGE sql STABLE
AS $$
  (SELECT runtime.task_id, runtime.priority, runtime.sequence, runtime.deadline_at,
            runtime.task_type, runtime.run_at
     FROM workhorse.fast_task_runtime runtime
    WHERE runtime.queue_name = p_queue_name AND runtime.state = 'ready'
      AND runtime.handler_route IS NULL
    ORDER BY priority DESC, run_at, sequence
    LIMIT 1000)
  UNION ALL
  SELECT matched.*
    FROM jsonb_each_text(p_handler_versions) route
    CROSS JOIN LATERAL (
      SELECT runtime.task_id, runtime.priority, runtime.sequence, runtime.deadline_at,
            runtime.task_type, runtime.run_at
        FROM workhorse.fast_task_runtime runtime
       WHERE runtime.queue_name = p_queue_name AND runtime.state = 'ready'
         AND runtime.handler_route = ARRAY[route.key, route.value] COLLATE "C"
       ORDER BY priority DESC, run_at, sequence
       LIMIT 1000
    ) matched
   WHERE p_task_types IS NULL OR route.key = ANY (p_task_types)
   ORDER BY priority DESC, run_at, sequence
   LIMIT 1000;
$$;

CREATE OR REPLACE FUNCTION workhorse.fast_claim_v3(
  p_queue_name text,
  p_worker_id text,
  p_limit integer,
  p_lease_ms integer,
  p_record_claims boolean,
  p_task_types text[],
  p_handler_versions jsonb
) RETURNS TABLE (
  task_id uuid, task_type text, priority integer, payload jsonb, contract_version text, result_max_bytes integer,
  redact_error_details boolean,
  trace_context jsonb,
  attempt integer, max_attempts integer,
  retry_policy jsonb, deadline_at timestamptz, execution_timeout_ms bigint,
  attempt_timeout_at timestamptz, fence_token bigint, lease_expires_at timestamptz
)
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
SET lock_timeout = '50ms'
AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz := clock_timestamp();
  v_claimed workhorse.fast_task_runtime[];
  v_ids uuid[];
BEGIN
  PERFORM workhorse.check_handler_versions_internal_v1(p_handler_versions, p_task_types);
  BEGIN
    -- Lock the rows to claim first. Without a filter, the claim locks the first ready rows that it
    -- can lock. With a filter, it reads the first 1,000 route-compatible rows without a lock, also the rows
    -- that are not due or whose deadline passed, keeps the due rows whose type the filter names,
    -- and locks only those. The bound keeps the read finite when many
    -- ready rows of other types come first, and a row that the filter skips gets no lock. Between
    -- the read and the lock, another worker can claim a row, fail it, and commit a delayed retry.
    -- The lock follows that newer version, so it rechecks the state, run_at, and deadline_at of the
    -- row and not only those of the read. That recheck is one IS TRUE test, which no index can
    -- serve, so the lookup of the candidate stays on the primary key. A plain run_at predicate let
    -- a plan with no table statistics scan fast_task_runtime_ready_idx for each candidate. The
    -- claim holds the lock, so the update below has
    -- no state predicate. That predicate let a plan with no table statistics read the whole partial
    -- ready index instead of the primary key.
    IF p_task_types IS NULL AND p_handler_versions IS NULL THEN
      v_ids := ARRAY(
        SELECT candidate.task_id FROM workhorse.fast_task_runtime candidate
         WHERE candidate.handler_route IS NULL
           AND candidate.state = 'ready' AND candidate.queue_name = p_queue_name
           AND candidate.run_at <= v_now
           AND (candidate.deadline_at IS NULL OR candidate.deadline_at > v_now)
         ORDER BY candidate.priority DESC, candidate.run_at, candidate.sequence
         LIMIT p_limit
         FOR UPDATE OF candidate SKIP LOCKED
      );
    ELSE
      v_ids := ARRAY(
        SELECT candidate.task_id
          FROM workhorse.fast_handler_ready_head_internal_v1(
                 p_queue_name, p_task_types, p_handler_versions
               ) head
          JOIN workhorse.fast_task_runtime candidate ON candidate.task_id = head.task_id
         WHERE (p_task_types IS NULL OR head.task_type = ANY (p_task_types))
           AND head.run_at <= v_now
           AND (head.deadline_at IS NULL OR head.deadline_at > v_now)
           AND (candidate.state = 'ready' AND candidate.run_at <= v_now
             AND (candidate.deadline_at IS NULL OR candidate.deadline_at > v_now)) IS TRUE
         ORDER BY head.priority DESC, head.run_at, head.sequence
         LIMIT p_limit
         FOR UPDATE OF candidate SKIP LOCKED
      );
    END IF;
    IF NOT p_record_claims THEN
      WITH claimed AS (
        UPDATE workhorse.fast_task_runtime runtime
           SET state = 'active', claimed_handler_version = p_handler_versions->>runtime.handler_route[1],
               fence_token = nextval('workhorse.fence_token_seq'),
               worker_id = p_worker_id, claimed_at = v_now,
               expires_at = v_now + p_lease_ms * interval '1 millisecond',
               attempt_timeout_at = v_now + runtime.execution_timeout_ms * interval '1 millisecond'
         WHERE runtime.task_id = ANY (v_ids)
        RETURNING runtime.*
      )
      SELECT array_agg(
               claimed::workhorse.fast_task_runtime
               ORDER BY claimed.priority DESC, claimed.run_at, claimed.sequence
             )
        INTO v_claimed
        FROM claimed;
    ELSE
      WITH claimed AS (
        UPDATE workhorse.fast_task_runtime runtime
           SET state = 'active', claimed_handler_version = p_handler_versions->>runtime.handler_route[1],
               fence_token = nextval('workhorse.fence_token_seq'),
               worker_id = p_worker_id, claimed_at = v_now,
               expires_at = v_now + p_lease_ms * interval '1 millisecond',
               attempt_timeout_at = v_now + runtime.execution_timeout_ms * interval '1 millisecond'
         WHERE runtime.task_id = ANY (v_ids)
        RETURNING runtime.*
      ), claim_events AS (
        INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
        SELECT claimed.task_id, claimed.attempt, 'claimed',
               jsonb_build_object(
                 'worker_id', p_worker_id, 'fence_token', claimed.fence_token::text,
                 'expires_at', claimed.expires_at
               )
          FROM claimed
      )
      SELECT array_agg(
               claimed::workhorse.fast_task_runtime
               ORDER BY claimed.priority DESC, claimed.run_at, claimed.sequence
             )
        INTO v_claimed
        FROM claimed;
    END IF;
  EXCEPTION WHEN lock_not_available THEN
    RETURN;
  END;
  RETURN QUERY
    SELECT claimed.task_id, claimed.task_type, claimed.priority, claimed.payload,
           claimed.contract_version, claimed.result_max_bytes, claimed.redact,
           claimed.trace_context, claimed.attempt, claimed.max_attempts, claimed.retry_policy,
           claimed.deadline_at, claimed.execution_timeout_ms, claimed.attempt_timeout_at,
           claimed.fence_token, claimed.expires_at
      FROM unnest(v_claimed) WITH ORDINALITY AS claimed
     ORDER BY claimed.ordinality;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.fast_claim_v2(
  p_queue_name text,
  p_worker_id text,
  p_limit integer,
  p_lease_ms integer,
  p_record_claims boolean,
  p_task_types text[]
) RETURNS TABLE (
  task_id uuid, task_type text, priority integer, payload jsonb, contract_version text, result_max_bytes integer,
  redact_error_details boolean,
  trace_context jsonb,
  attempt integer, max_attempts integer,
  retry_policy jsonb, deadline_at timestamptz, execution_timeout_ms bigint,
  attempt_timeout_at timestamptz, fence_token bigint, lease_expires_at timestamptz
)
LANGUAGE sql
AS $$
  SELECT * FROM workhorse.fast_claim_v3(
    p_queue_name, p_worker_id, p_limit, p_lease_ms, p_record_claims, p_task_types, NULL
  );
$$;

CREATE OR REPLACE FUNCTION workhorse.complete_many_and_claim_v3(
  p_worker_id text,
  p_task_ids uuid[],
  p_fence_tokens bigint[],
  p_results jsonb[],
  p_queue_name text,
  p_limit integer,
  p_lease_ms integer,
  p_task_types text[],
  p_handler_versions jsonb
) RETURNS TABLE (
  accepted uuid[],
  task_id uuid, task_type text, priority integer, payload jsonb, contract_version text, result_max_bytes integer,
  redact_error_details boolean,
  trace_context jsonb,
  attempt integer, max_attempts integer,
  retry_policy jsonb, deadline_at timestamptz, execution_timeout_ms bigint,
  attempt_timeout_at timestamptz, fence_token bigint, lease_expires_at timestamptz
)
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_diagnostic text;
  v_accepted uuid[];
  v_control workhorse.queue_control%ROWTYPE;
  v_first boolean := true;
BEGIN
  PERFORM workhorse.check_handler_versions_internal_v1(p_handler_versions, p_task_types);
  IF p_worker_id IS NULL OR p_worker_id = '' THEN RAISE EXCEPTION 'worker_id must not be empty'; END IF;
  IF p_lease_ms IS NULL OR p_lease_ms NOT BETWEEN 100 AND 86400000 THEN
    RAISE EXCEPTION 'lease_ms must be between 100 and 86400000';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 0 AND 100 THEN
    RAISE EXCEPTION 'limit must be between 0 and 100';
  END IF;
  IF p_task_ids IS NULL OR p_fence_tokens IS NULL OR p_results IS NULL
     OR cardinality(p_task_ids) > 100
     OR cardinality(p_task_ids) <> cardinality(p_fence_tokens)
     OR cardinality(p_task_ids) <> cardinality(p_results) THEN
    RAISE EXCEPTION 'completions must contain at most 100 entries with one fence token and result each';
  END IF;
  -- Admission counts active leases after it takes its locks, and only a statement snapshot taken
  -- after those locks sees every committed lease. PostgreSQL runs read uncommitted as read committed.
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING
      ERRCODE = '0A000',
      MESSAGE = format(
        'Workhorse claims require read committed isolation, not %s',
        current_setting('transaction_isolation')
      );
  END IF;
  SELECT * INTO v_control FROM workhorse.queue_control control
   WHERE control.queue_name = p_queue_name;
  IF NOT FOUND OR v_control.tier <> 'fast' THEN
    v_diagnostic := jsonb_build_object('queue', p_queue_name, 'feature', 'batched completion')::text;
    RAISE EXCEPTION USING
      ERRCODE = 'P1007',
      MESSAGE = format('queue %s is not a fast-tier queue', p_queue_name),
      DETAIL = v_diagnostic,
      HINT = v_diagnostic;
  END IF;
  v_accepted := workhorse.fast_complete_many_v1(p_worker_id, p_task_ids, p_fence_tokens, p_results);
  IF p_limit > 0 AND NOT v_control.paused THEN
    -- One set-returning query streams the claims. A per-row RETURN NEXT loop costs measurably more
    -- per claim on the hot path.
    RETURN QUERY
      SELECT CASE WHEN claim.ordinality = 1 THEN v_accepted END,
             claim.task_id, claim.task_type, claim.priority, claim.payload, claim.contract_version,
             claim.result_max_bytes, claim.redact_error_details, claim.trace_context, claim.attempt,
             claim.max_attempts, claim.retry_policy, claim.deadline_at, claim.execution_timeout_ms,
             claim.attempt_timeout_at, claim.fence_token, claim.lease_expires_at
        FROM workhorse.fast_claim_v3(
          p_queue_name, p_worker_id, p_limit, p_lease_ms, v_control.record_claims, p_task_types, p_handler_versions
        ) WITH ORDINALITY AS claim
       ORDER BY claim.ordinality;
    v_first := NOT FOUND;
  END IF;
  IF v_first THEN
    accepted := v_accepted;
    RETURN NEXT;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.complete_many_and_claim_v2(
  p_worker_id text,
  p_task_ids uuid[],
  p_fence_tokens bigint[],
  p_results jsonb[],
  p_queue_name text,
  p_limit integer,
  p_lease_ms integer DEFAULT 30000,
  p_task_types text[] DEFAULT NULL
) RETURNS TABLE (
  accepted uuid[],
  task_id uuid, task_type text, priority integer, payload jsonb, contract_version text, result_max_bytes integer,
  redact_error_details boolean,
  trace_context jsonb,
  attempt integer, max_attempts integer,
  retry_policy jsonb, deadline_at timestamptz, execution_timeout_ms bigint,
  attempt_timeout_at timestamptz, fence_token bigint, lease_expires_at timestamptz
)
LANGUAGE sql
AS $$
  SELECT * FROM workhorse.complete_many_and_claim_v3(
    p_worker_id, p_task_ids, p_fence_tokens, p_results, p_queue_name, p_limit, p_lease_ms, p_task_types, NULL
  );
$$;

CREATE OR REPLACE FUNCTION workhorse.claim_policy_batch_v3(
  p_queue_name text,
  p_worker_id text,
  p_limit integer,
  p_lease_ms integer,
  p_wait_for_budgets boolean,
  p_task_types text[],
  p_handler_versions jsonb
) RETURNS TABLE (
  task_id uuid, task_type text, priority integer, payload jsonb, contract_version text, result_max_bytes integer,
  redact_error_details boolean,
  trace_context jsonb,
  attempt integer, max_attempts integer,
  retry_policy jsonb, deadline_at timestamptz, execution_timeout_ms bigint,
  attempt_timeout_at timestamptz, fence_token bigint, lease_expires_at timestamptz
)
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
AS $$
DECLARE
  v_claimed integer;
  v_policy workhorse.concurrency_policy%ROWTYPE;
  v_rate_policy workhorse.rate_limit_policy%ROWTYPE;
  v_budget_name text;
  v_waiting_budgets text[] := '{}';
  v_budget_names text[] := '{}';
  v_first_round boolean := true;
  v_now timestamptz;
  v_expires timestamptz;
  v_lease_at timestamptz;
  v_room integer;
  v_take integer;
  v_queue_capped boolean;
  v_window integer;
  v_mixed boolean;
  v_fit integer;
  v_picked uuid[];
  v_ready_at timestamptz[];
  v_fences bigint[];
  v_ids uuid[];
  v_keys text[];
  v_budgets text[];
  v_budget_costs integer[];
  v_total integer := 0;
  v_direct boolean;
  v_index integer;
  v_shards integer;
  v_home integer;
  v_shard integer;
  v_held integer[] := '{}';
  v_rebalanced boolean := false;
  v_skipped boolean := false;
  v_short boolean := false;
  v_capped_out boolean := false;
  v_shard_room integer[];
  v_shard_tokens numeric[];
  v_conc_room integer;
  v_rate_room integer;
  v_all_room integer;
  v_all_tokens integer;
  v_want integer;
  v_gain_room integer;
  v_gain_tokens numeric;
  v_slots integer[];
  v_left integer;
  v_part integer;
  v_rest numeric;
  v_charge numeric;
  v_charged integer[];
  v_charges numeric[];
  v_filtered boolean := p_task_types IS NOT NULL OR p_handler_versions IS NOT NULL;
  v_head integer := CASE WHEN NOT v_filtered THEN 100 ELSE 1000 END;
  v_scanned integer;
  v_sample text[];
BEGIN
  PERFORM workhorse.check_handler_versions_internal_v1(p_handler_versions, p_task_types);
  IF p_worker_id IS NULL OR p_worker_id = '' THEN RAISE EXCEPTION 'worker_id must not be empty'; END IF;
  IF p_lease_ms IS NULL OR p_lease_ms NOT BETWEEN 100 AND 86400000 THEN
    RAISE EXCEPTION 'lease_ms must be between 100 and 86400000';
  END IF;
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'limit must be between 1 and 100';
  END IF;
  -- Admission counts active leases after it takes its locks, and only a statement snapshot taken
  -- after those locks sees every committed lease. PostgreSQL runs read uncommitted as read committed.
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING
      ERRCODE = '0A000',
      MESSAGE = format(
        'Workhorse claims require read committed isolation, not %s',
        current_setting('transaction_isolation')
      );
  END IF;
  -- Shared queue locks allow claims to overlap while holding every deployment synchronization of
  -- this queue's policies, and the rebalance it performs, back until this claim commits.
  PERFORM pg_advisory_xact_lock_shared(
    hashtextextended('workhorse:concurrency-policy:' || p_queue_name, 0)
  );
  PERFORM pg_advisory_xact_lock_shared(
    hashtextextended('workhorse:rate-limit-policy:' || p_queue_name, 0)
  );
  SELECT policy.* INTO v_policy
    FROM workhorse.concurrency_policy policy WHERE policy.queue_name = p_queue_name;
  SELECT policy.* INTO v_rate_policy
    FROM workhorse.rate_limit_policy policy WHERE policy.queue_name = p_queue_name;
  v_shards := workhorse.admission_shard_count_v1(
    v_policy.max_active, v_policy.max_active_per_key, v_rate_policy.rate_burst,
    v_rate_policy.per_key_limit
  );
  v_home := CASE WHEN v_shards > 0 THEN pg_backend_pid() % v_shards END;
  -- A queue whose shard rows do not match its policies has not been rebalanced since a policy
  -- changed outside deployment synchronization. The rebalance leaves this claim holding every shard.
  -- A queue with no policy has no shards, and its stored rows are left alone.
  IF v_shards > 0 AND NOT EXISTS (
    SELECT 1 FROM workhorse.admission_shard stored
     WHERE stored.queue_name = p_queue_name
    HAVING count(*) = v_shards AND max(stored.shard) = v_shards - 1
  ) THEN
    PERFORM workhorse.rebalance_admission_shards_v1(p_queue_name, clock_timestamp());
    v_rebalanced := true;
    v_held := ARRAY(SELECT generate_series(0, v_shards - 1));
  END IF;

  LOOP
    -- Lock each budget the window can name, in name order, before reading the clock. Only a first
    -- round that holds no shard may wait; any other round takes only the locks it can get at once.
    -- A queue with no ready row that names a budget skips the sample.
    IF EXISTS (
      SELECT 1 FROM workhorse.task_runtime runtime
       WHERE runtime.state = 'ready' AND runtime.queue_name = p_queue_name
         AND runtime.budget_name IS NOT NULL
    ) THEN
      -- With a filter, the sample is the window of the rows that the filter names: the first 100
      -- of them among the first 1,000 route-compatible ready rows.
      IF NOT v_filtered THEN
        v_sample := ARRAY(
          SELECT DISTINCT sample.budget_name
            FROM (
              SELECT runtime.budget_name
                FROM workhorse.task_runtime runtime
               WHERE runtime.handler_route IS NULL
                 AND runtime.state = 'ready' AND runtime.queue_name = p_queue_name
               ORDER BY runtime.priority DESC, runtime.sequence, runtime.task_id
               LIMIT 100
            ) sample
           WHERE sample.budget_name IS NOT NULL
           ORDER BY sample.budget_name
        );
      ELSE
        v_sample := ARRAY(
          SELECT DISTINCT sample.budget_name
            FROM (
              SELECT head.budget_name
                FROM workhorse.handler_ready_head_internal_v1(
                       p_queue_name, p_task_types, p_handler_versions
                     ) head
                JOIN workhorse.task task ON task.id = head.task_id
               WHERE p_task_types IS NULL OR task.task_type = ANY (p_task_types)
               ORDER BY head.priority DESC, head.sequence, head.task_id
               LIMIT 100
            ) sample
           WHERE sample.budget_name IS NOT NULL
           ORDER BY sample.budget_name
        );
      END IF;
      FOREACH v_budget_name IN ARRAY v_sample LOOP
        CONTINUE WHEN v_budget_name = ANY(v_budget_names);
        IF v_first_round AND p_wait_for_budgets AND NOT v_rebalanced THEN
          PERFORM pg_advisory_xact_lock(hashtextextended('workhorse:budget:' || v_budget_name, 0));
        ELSIF NOT pg_try_advisory_xact_lock(
          hashtextextended('workhorse:budget:' || v_budget_name, 0)
        ) THEN
          CONTINUE;
        END IF;
        v_budget_names := v_budget_names || v_budget_name;
      END LOOP;
    END IF;

    IF v_first_round AND NOT v_rebalanced AND v_shards > 0 THEN
      -- Take the first shard that is free, starting at home. When every shard is busy, wait for the
      -- home shard, or give up when this claim may not wait.
      FOR v_index IN 0..v_shards - 1 LOOP
        v_shard := (v_home + v_index) % v_shards;
        IF pg_try_advisory_xact_lock(
          hashtextextended('workhorse:admission-shard:' || p_queue_name || ':' || v_shard, 0)
        ) THEN
          v_held := ARRAY[v_shard];
          EXIT;
        END IF;
      END LOOP;
      IF cardinality(v_held) = 0 THEN
        IF NOT p_wait_for_budgets THEN
          v_skipped := true;
          v_short := true;
          v_capped_out := true;
          EXIT;
        END IF;
        PERFORM pg_advisory_xact_lock(
          hashtextextended('workhorse:admission-shard:' || p_queue_name || ':' || v_home, 0)
        );
        v_held := ARRAY[v_home];
      END IF;
    END IF;
    v_now := clock_timestamp();

    IF v_first_round THEN
      WITH oldest_key_buckets AS MATERIALIZED (
        SELECT bucket.bucket_key, bucket.tokens, bucket.refilled_at
          FROM workhorse.rate_limit_bucket bucket
         WHERE bucket.queue_name = p_queue_name AND bucket.bucket_scope = 'key'
         ORDER BY bucket.refilled_at, bucket.bucket_key
         FOR UPDATE SKIP LOCKED
         LIMIT 100
      ), full_key_buckets AS (
        SELECT oldest.bucket_key
          FROM oldest_key_buckets oldest
         WHERE v_rate_policy.per_key_limit IS NULL OR LEAST(
           v_rate_policy.per_key_burst::numeric,
           oldest.tokens + GREATEST(
             0::numeric,
             extract(epoch FROM v_now - oldest.refilled_at) * 1000
           ) * v_rate_policy.per_key_limit::numeric / v_rate_policy.per_key_interval_ms::numeric
         ) >= v_rate_policy.per_key_burst
      )
      DELETE FROM workhorse.rate_limit_bucket bucket
       USING full_key_buckets refilled
       WHERE bucket.queue_name = p_queue_name AND bucket.bucket_scope = 'key'
         AND bucket.bucket_key = refilled.bucket_key;
    END IF;
    v_first_round := false;

    -- Read every shard's room and refilled tokens. A shard's room is its share of max_active less
    -- its unexpired active leases, and a null value means no rule limits it. The held room adds the
    -- overdraft of every shard this claim does not hold. When the held shards cannot cover what the
    -- whole queue could start, borrow the shards that have capacity and are free now, then read again.
    -- A queue with no shards has no queue-wide rule, so its room stays null.
    v_room := NULL;
    v_short := false;
    FOR v_index IN 1..2 LOOP
      EXIT WHEN v_shards = 0;
      WITH shard AS (
        SELECT slot.shard,
               CASE WHEN v_policy.queue_name IS NOT NULL THEN
                 workhorse.admission_share_v1(v_policy.max_active, v_shards, slot.shard)
                   - COALESCE(active.leases, 0)
               END AS room,
               CASE WHEN v_rate_policy.queue_name IS NOT NULL THEN LEAST(
                 workhorse.admission_share_v1(v_rate_policy.rate_burst, v_shards, slot.shard)::numeric,
                 COALESCE(
                   stored.tokens + GREATEST(
                     0::numeric,
                     extract(epoch FROM v_now - stored.refilled_at) * 1000
                   ) * v_rate_policy.rate_limit::numeric
                     * workhorse.admission_share_v1(v_rate_policy.rate_burst, v_shards, slot.shard)
                     / (v_rate_policy.rate_interval_ms::numeric * v_rate_policy.rate_burst),
                   workhorse.admission_share_v1(v_rate_policy.rate_burst, v_shards, slot.shard)::numeric
                 )
               ) END AS tokens,
               slot.shard = ANY(v_held) AS held
          FROM generate_series(0, v_shards - 1) AS slot(shard)
          LEFT JOIN (
            SELECT COALESCE(active.admission_shard, 0) % v_shards AS shard,
                   count(*)::integer AS leases
              FROM workhorse.task_runtime active
             WHERE active.state = 'active' AND active.queue_name = p_queue_name
               AND active.expires_at > v_now
             GROUP BY 1
          ) active ON active.shard = slot.shard
          LEFT JOIN workhorse.admission_shard stored
            ON stored.queue_name = p_queue_name AND stored.shard = slot.shard
      )
      SELECT array_agg(shard.room ORDER BY shard.shard),
             array_agg(shard.tokens ORDER BY shard.shard),
             -- GREATEST and LEAST skip a null, so a queue with no concurrency policy tests for it.
             CASE WHEN v_policy.queue_name IS NOT NULL THEN LEAST(
               sum(GREATEST(shard.room, 0)) FILTER (WHERE shard.held),
               sum(shard.room) FILTER (WHERE shard.held)
                 + COALESCE(sum(LEAST(shard.room, 0)) FILTER (WHERE NOT shard.held), 0)
             ) END::integer,
             floor(sum(shard.tokens) FILTER (WHERE shard.held))::integer,
             sum(shard.room)::integer,
             floor(sum(shard.tokens))::integer
        INTO v_shard_room, v_shard_tokens, v_conc_room, v_rate_room, v_all_room, v_all_tokens
        FROM shard;
      v_room := LEAST(v_conc_room, v_rate_room);
      v_want := LEAST(p_limit - v_total, v_all_room, v_all_tokens);
      v_short := v_room < v_want;
      EXIT WHEN v_index = 2 OR NOT v_short OR cardinality(v_held) = v_shards;
      v_gain_room := 0;
      v_gain_tokens := 0;
      FOR v_offset IN 0..v_shards - 1 LOOP
        v_shard := (v_home + v_offset) % v_shards;
        CONTINUE WHEN v_shard = ANY(v_held)
          OR NOT (
            (v_conc_room IS NOT NULL AND v_conc_room + v_gain_room < v_want
              AND COALESCE(v_shard_room[v_shard + 1], 0) > 0)
            OR (v_rate_room IS NOT NULL AND v_rate_room + v_gain_tokens < v_want
              AND COALESCE(v_shard_tokens[v_shard + 1], 0) > 0)
          );
        IF pg_try_advisory_xact_lock(
          hashtextextended('workhorse:admission-shard:' || p_queue_name || ':' || v_shard, 0)
        ) THEN
          v_held := v_held || v_shard;
          v_gain_room := v_gain_room + GREATEST(COALESCE(v_shard_room[v_shard + 1], 0), 0);
          v_gain_tokens := v_gain_tokens + GREATEST(COALESCE(v_shard_tokens[v_shard + 1], 0), 0);
          EXIT WHEN (v_conc_room IS NULL OR v_conc_room + v_gain_room >= v_want)
            AND (v_rate_room IS NULL OR v_rate_room + v_gain_tokens >= v_want);
        ELSE
          v_skipped := true;
        END IF;
      END LOOP;
    END LOOP;

    v_take := p_limit - v_total;
    v_queue_capped := false;
    IF v_room <= v_take THEN v_take := v_room; v_queue_capped := true; END IF;
    IF v_take <= 0 THEN
      v_capped_out := true;
      EXIT;
    END IF;

    v_direct := v_policy.max_active_per_key IS NULL AND v_rate_policy.per_key_limit IS NULL
      AND cardinality(v_budget_names) = 0;
    IF v_direct AND NOT v_filtered THEN
      -- No per-key rule and no budget lock, so no rule passes over a row, and the first ready rows
      -- this claim can lock are the rows it takes. As in claim_one_v1, a row that names a budget
      -- holds the line, and the rows after it stay ready.
      SELECT array_agg(line.task_id ORDER BY line.priority DESC, line.sequence, line.task_id)
        INTO v_picked
        FROM (
          SELECT locked.task_id, locked.priority, locked.sequence,
                 bool_or(locked.budget_name IS NOT NULL) OVER (
                   ORDER BY locked.priority DESC, locked.sequence, locked.task_id
                 ) AS reached_budget
            FROM (
              SELECT runtime.task_id, runtime.budget_name, runtime.priority, runtime.sequence
                FROM workhorse.task_runtime runtime
                JOIN workhorse.task task ON task.id = runtime.task_id
               WHERE runtime.state = 'ready' AND runtime.queue_name = p_queue_name
                 AND runtime.handler_route IS NULL
                 AND (runtime.deadline_at IS NULL OR runtime.deadline_at > v_now)
                 AND (task.execution_timeout_ms IS NULL
                   OR runtime.execution_used_ms < task.execution_timeout_ms)
                 AND NOT EXISTS (
                   SELECT 1 FROM workhorse.queue_control control
                    WHERE control.queue_name = p_queue_name AND control.paused
                 )
               ORDER BY runtime.priority DESC, runtime.sequence, runtime.task_id
               FOR NO KEY UPDATE OF runtime SKIP LOCKED
               LIMIT v_take
            ) locked
        ) line
       WHERE NOT line.reached_budget;
    ELSIF v_direct THEN
      -- The direct round with a filter. It reads the first 1,000 route-compatible rows without a lock, also
      -- the rows whose deadline or execution budget is over, keeps the other rows whose type the
      -- filter names, and locks the first of them that it can lock. A row
      -- that the filter skips gets no lock and holds no line. A row that names a budget holds the
      -- line, as above.
      SELECT array_agg(line.task_id ORDER BY line.priority DESC, line.sequence, line.task_id)
        INTO v_picked
        FROM (
          SELECT locked.task_id, locked.priority, locked.sequence,
                 bool_or(locked.budget_name IS NOT NULL) OVER (
                   ORDER BY locked.priority DESC, locked.sequence, locked.task_id
                 ) AS reached_budget
            FROM (
              SELECT runtime.task_id, runtime.budget_name, head.priority, head.sequence
                FROM workhorse.handler_ready_head_internal_v1(
                       p_queue_name, p_task_types, p_handler_versions
                     ) head
                JOIN workhorse.task_runtime runtime ON runtime.task_id = head.task_id
                JOIN workhorse.task task ON task.id = head.task_id
               WHERE (p_task_types IS NULL OR task.task_type = ANY (p_task_types))
                 AND (head.deadline_at IS NULL OR head.deadline_at > v_now)
                 AND (task.execution_timeout_ms IS NULL
                   OR head.execution_used_ms < task.execution_timeout_ms)
                 AND NOT EXISTS (
                   SELECT 1 FROM workhorse.queue_control control
                    WHERE control.queue_name = p_queue_name AND control.paused
                 )
                 AND runtime.state = 'ready'
               ORDER BY head.priority DESC, head.sequence, head.task_id
               FOR NO KEY UPDATE OF runtime SKIP LOCKED
               LIMIT v_take
            ) locked
        ) line
       WHERE NOT line.reached_budget;
    ELSE
      -- The window reads without locking, and only the admitted rows are locked (SM-801). A null
      -- room means no rule limits that key or budget. The window holds the first 100 ready rows
      -- that the filter names among the first v_head ready rows. Without a filter, v_head is 100,
      -- and the window is the first 100 ready rows whose deadline and execution budget allow a
      -- start. With a filter, the head counts every ready row, also one whose deadline or
      -- execution budget is over, so the read stays at 1,000 rows. The window then drops such a
      -- row. A row that the filter skips gets no key rank and
      -- no budget rank, so it changes no admission count.
      WITH RECURSIVE ready_head AS MATERIALIZED (
        (SELECT runtime.task_id, runtime.concurrency_key, runtime.budget_name, runtime.budget_cost, runtime.priority,
                runtime.sequence, task.task_type, runtime.deadline_at, runtime.execution_used_ms,
                task.execution_timeout_ms
           FROM workhorse.task_runtime runtime
           JOIN workhorse.task task ON task.id = runtime.task_id
          WHERE NOT v_filtered AND runtime.handler_route IS NULL
            AND runtime.state = 'ready' AND runtime.queue_name = p_queue_name
            AND (runtime.deadline_at IS NULL OR runtime.deadline_at > v_now)
            AND (task.execution_timeout_ms IS NULL OR runtime.execution_used_ms < task.execution_timeout_ms)
          ORDER BY runtime.priority DESC, runtime.sequence, runtime.task_id
          LIMIT 100)
        UNION ALL
        SELECT ready.task_id, ready.concurrency_key, ready.budget_name, ready.budget_cost, ready.priority,
               ready.sequence, task.task_type, ready.deadline_at, ready.execution_used_ms,
               task.execution_timeout_ms
          FROM workhorse.handler_ready_head_internal_v1(
                 p_queue_name, p_task_types, p_handler_versions
               ) ready
          JOIN workhorse.task task ON task.id = ready.task_id
         WHERE v_filtered
      ), ready_window AS MATERIALIZED (
        SELECT head.task_id, head.concurrency_key, head.budget_name, head.budget_cost, head.priority, head.sequence
          FROM ready_head head
         WHERE (p_task_types IS NULL OR head.task_type = ANY (p_task_types))
           AND (head.deadline_at IS NULL OR head.deadline_at > v_now)
           AND (head.execution_timeout_ms IS NULL OR head.execution_used_ms < head.execution_timeout_ms)
           AND NOT EXISTS (
             SELECT 1 FROM workhorse.queue_control control
              WHERE control.queue_name = p_queue_name AND control.paused
           )
         ORDER BY head.priority DESC, head.sequence, head.task_id
         LIMIT 100
      ), key_room AS (
        SELECT keys.concurrency_key, LEAST(
          CASE WHEN v_policy.max_active_per_key IS NOT NULL THEN
            v_policy.max_active_per_key - (
              SELECT count(*)::integer
                FROM workhorse.task_runtime active
               WHERE active.state = 'active'
                 AND active.queue_name = p_queue_name
                 AND active.concurrency_key = keys.concurrency_key
                 AND active.expires_at > v_now
            )
          END,
          CASE WHEN v_rate_policy.per_key_limit IS NOT NULL THEN floor(LEAST(
            v_rate_policy.per_key_burst::numeric,
            COALESCE(
              bucket.tokens + GREATEST(
                0::numeric,
                extract(epoch FROM v_now - bucket.refilled_at) * 1000
              ) * v_rate_policy.per_key_limit::numeric / v_rate_policy.per_key_interval_ms::numeric,
              v_rate_policy.per_key_burst::numeric
            )
          ))::integer END
        ) AS room
          FROM (
            SELECT DISTINCT ready.concurrency_key FROM ready_window ready
             WHERE ready.concurrency_key IS NOT NULL
          ) keys
          LEFT JOIN workhorse.rate_limit_bucket bucket
            ON bucket.queue_name = p_queue_name AND bucket.bucket_scope = 'key'
           AND bucket.bucket_key = keys.concurrency_key
      ), budget_room AS (
        -- A budget this claim never locked has no room, whether or not it exists.
        SELECT names.budget_name, CASE
          WHEN NOT (names.budget_name = ANY(v_budget_names))
            OR names.budget_name = ANY(v_waiting_budgets) THEN 0
          WHEN budget.max_active IS NOT NULL THEN
            budget.max_active - (
              SELECT count(*)::integer
                FROM workhorse.task_runtime active
               WHERE active.state = 'active'
                 AND active.budget_name = names.budget_name
                 AND active.expires_at > v_now
            )
        END AS room, budget.rate_burst,
        CASE WHEN budget.rate_limit IS NOT NULL THEN floor(LEAST(
              budget.rate_burst::numeric,
              COALESCE(
                bucket.tokens + GREATEST(
                  0::numeric,
                  extract(epoch FROM v_now - bucket.refilled_at) * 1000
                ) * budget.rate_limit::numeric / budget.rate_interval_ms::numeric,
                budget.rate_burst::numeric
              )
            ))::integer END AS tokens
          FROM (
            SELECT DISTINCT ready.budget_name FROM ready_window ready
             WHERE ready.budget_name IS NOT NULL
          ) names
          LEFT JOIN workhorse.budget budget ON budget.budget_name = names.budget_name
          LEFT JOIN workhorse.budget_bucket bucket ON bucket.budget_name = names.budget_name
      ), eligible AS (
        SELECT ready.*, key_room.room AS key_room, budget_room.room AS budget_room,
               budget_room.tokens, COALESCE(ready.budget_cost > budget_room.tokens, false) AS waits,
               row_number() OVER (
                 PARTITION BY ready.concurrency_key
                 ORDER BY ready.priority DESC, ready.sequence, ready.task_id
               ) AS key_rank
          FROM ready_window ready
          LEFT JOIN key_room ON key_room.concurrency_key = ready.concurrency_key
          LEFT JOIN budget_room ON budget_room.budget_name = ready.budget_name
         WHERE COALESCE(key_room.room, 1) >= 1 AND COALESCE(budget_room.room, 1) >= 1
           AND COALESCE(budget_room.tokens, 1) >= 1
           AND (budget_room.rate_burst IS NULL
             OR COALESCE(ready.budget_cost, 1) <= budget_room.rate_burst)
      ), candidates AS MATERIALIZED (
        SELECT eligible.task_id, eligible.concurrency_key, eligible.key_room,
               eligible.budget_name, eligible.waits, row_number() OVER (
                 ORDER BY eligible.priority DESC, eligible.sequence, eligible.task_id
               ) AS position
          FROM eligible
         WHERE (v_policy.max_active_per_key IS NOT NULL OR v_rate_policy.per_key_limit IS NOT NULL)
           AND EXISTS (SELECT 1 FROM eligible shortage WHERE shortage.waits)
      ), key_order(position, task_id, used_keys, waiting_budgets, admitted) AS (
        SELECT 0::bigint, NULL::uuid, '{}'::text[], '{}'::text[], false
        UNION ALL
        SELECT candidate.position, candidate.task_id,
               CASE WHEN room.available AND NOT candidate.waits AND candidate.key_room IS NOT NULL
                 THEN prior.used_keys || candidate.concurrency_key ELSE prior.used_keys END,
               CASE WHEN room.available AND candidate.waits
                 THEN prior.waiting_budgets || candidate.budget_name ELSE prior.waiting_budgets END,
               room.available AND NOT candidate.waits
          FROM key_order prior
          JOIN candidates candidate ON candidate.position = prior.position + 1
          CROSS JOIN LATERAL (
            SELECT (candidate.budget_name IS NULL
                    OR NOT (candidate.budget_name = ANY(prior.waiting_budgets)))
               AND (candidate.key_room IS NULL OR candidate.key_room >
                    cardinality(array_positions(prior.used_keys, candidate.concurrency_key))) AS available
          ) room
      ), ranked AS (
        SELECT eligible.*,
               row_number() OVER budget_order AS budget_rank,
               sum(COALESCE(eligible.budget_cost, 1)) OVER budget_order AS token_cost
          FROM eligible
          LEFT JOIN key_order ON key_order.task_id = eligible.task_id
         WHERE COALESCE(key_order.admitted,
                        eligible.key_room IS NULL OR eligible.key_rank <= eligible.key_room)
        WINDOW budget_order AS (
          PARTITION BY eligible.budget_name
          ORDER BY eligible.priority DESC, eligible.sequence, eligible.task_id
          ROWS UNBOUNDED PRECEDING
        )
      ), fits AS MATERIALIZED (
        SELECT ranked.* FROM ranked
         WHERE (ranked.budget_room IS NULL OR ranked.budget_rank <= ranked.budget_room)
           AND (ranked.tokens IS NULL OR ranked.token_cost <= ranked.tokens)
      ), picked AS (
        SELECT runtime.task_id, runtime.ready_at, fits.priority, fits.sequence
          FROM fits
          JOIN workhorse.task_runtime runtime ON runtime.task_id = fits.task_id
         WHERE runtime.state = 'ready'
           AND runtime.queue_name = p_queue_name
           AND runtime.budget_name IS NOT DISTINCT FROM fits.budget_name
           AND runtime.budget_cost IS NOT DISTINCT FROM fits.budget_cost
           AND runtime.concurrency_key IS NOT DISTINCT FROM fits.concurrency_key
         ORDER BY fits.priority DESC, fits.sequence, fits.task_id
         FOR NO KEY UPDATE OF runtime SKIP LOCKED
         LIMIT v_take
      )
      SELECT (SELECT array_agg(picked.task_id ORDER BY picked.priority DESC, picked.sequence,
                               picked.task_id)
                FROM picked),
             CASE WHEN cardinality(v_budget_names) > 0 THEN
               (SELECT array_agg(picked.ready_at ORDER BY picked.priority DESC, picked.sequence,
                                 picked.task_id)
                  FROM picked)
             END,
             (SELECT count(*)::integer FROM ready_window),
             (SELECT COALESCE(bool_or(eligible.key_room IS NOT NULL
                                      AND (eligible.budget_room IS NOT NULL
                                        OR eligible.tokens IS NOT NULL)), false)
                FROM eligible),
             (SELECT count(*)::integer FROM fits),
             (SELECT count(*)::integer FROM ready_head),
             v_waiting_budgets || (SELECT waiting_budgets FROM key_order ORDER BY position DESC LIMIT 1)
        INTO v_picked, v_ready_at, v_window, v_mixed, v_fit, v_scanned, v_waiting_budgets;
    END IF;
    v_claimed := COALESCE(cardinality(v_picked), 0);
    EXIT WHEN v_claimed = 0;

    -- Spread the picked rows over the held shards' room. A queue with no concurrency policy puts
    -- them all on the first held shard, because only the rate bucket limits it.
    v_slots := '{}';
    v_left := v_claimed;
    FOREACH v_shard IN ARRAY v_held LOOP
      EXIT WHEN v_left = 0;
      v_part := CASE WHEN v_policy.queue_name IS NULL THEN v_left
        ELSE LEAST(v_left, GREATEST(v_shard_room[v_shard + 1], 0)) END;
      CONTINUE WHEN v_part = 0;
      v_slots := v_slots || array_fill(v_shard, ARRAY[v_part]);
      v_left := v_left - v_part;
    END LOOP;

    SELECT array_agg(fence ORDER BY fence) INTO v_fences
      FROM (
        SELECT nextval('workhorse.fence_token_seq') AS fence
          FROM generate_series(1, v_claimed)
      ) allocated;
    -- The lease starts from a clock sample taken after the row locks of this round. A locked row
    -- can make the pick wait for the update chain of a concurrent transaction, and a lease from
    -- the sample before that wait could already be over when the worker gets the task. Admission
    -- and the shard charge keep v_now, because the shard tokens were counted at that instant. The
    -- key and budget buckets refill from their stored rows, so they charge at the lease instant.
    -- The foreign key check of the claim event takes a key-share lock on each task row, and that
    -- lock can wait. The claim takes the same lock before the sample, in identity order, so the
    -- check later finds it held and writes nothing more. The key bucket charge below can still
    -- wait after the sample.
    PERFORM 1 FROM workhorse.task task
     WHERE task.id = ANY(v_picked)
     ORDER BY task.id
     FOR KEY SHARE;
    v_lease_at := clock_timestamp();
    v_expires := v_lease_at + make_interval(secs => p_lease_ms::double precision / 1000.0);
    WITH activated AS (
      UPDATE workhorse.task_runtime runtime
         SET state = 'active', claimed_handler_version = p_handler_versions->>runtime.handler_route[1],
             fence_token = v_fences[array_position(v_picked, runtime.task_id)],
             worker_id = p_worker_id,
             acquired_at = v_lease_at, heartbeat_at = v_lease_at, expires_at = v_expires,
             ready_at = NULL, sequence = NULL, wait_name = NULL,
             attempt_started_at = COALESCE(runtime.attempt_started_at, v_lease_at),
             attempt_timeout_at = CASE
               WHEN task.execution_timeout_ms IS NULL THEN NULL
               ELSE v_lease_at + make_interval(secs =>
                 (task.execution_timeout_ms - runtime.execution_used_ms)::double precision / 1000.0)
             END,
             error = NULL, updated_at = v_lease_at,
             admission_shard = v_slots[array_position(v_picked, runtime.task_id)]
        FROM workhorse.task task
       WHERE runtime.task_id = ANY(v_picked) AND runtime.state = 'ready'
         AND task.id = runtime.task_id
         AND (runtime.deadline_at IS NULL OR runtime.deadline_at > v_now)
      RETURNING runtime.task_id, runtime.current_attempt, runtime.fence_token,
                runtime.concurrency_key, runtime.budget_name, runtime.budget_cost
    ), events AS (
      INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
      SELECT activated.task_id, activated.current_attempt, 'claimed',
             CASE WHEN activated.budget_name IS NULL THEN event.details
             ELSE event.details || (
               SELECT jsonb_build_object('claim_budget', jsonb_build_object(
                 'name', activated.budget_name, 'cost', picked.cost,
                 'rate_limit', budget.rate_limit, 'rate_interval_ms', budget.rate_interval_ms,
                 'burst', budget.rate_burst,
                 'ready_wait_ms', LEAST(9007199254740991, GREATEST(0,
                   floor(extract(epoch FROM v_lease_at - picked.ready_at) * 1000))),
                 'rate_wait_ms', CASE WHEN budget.rate_limit IS NOT NULL
                     AND bucket.tokens < picked.cost AND budget.updated_at <= bucket.refilled_at
                     AND bucket.refilled_at < statement_timestamp() AND bucket.refilled_at <= v_now
                     AND v_now <= v_lease_at AND picked.ready_at < v_lease_at THEN
                   NULLIF(GREATEST(0, LEAST(
                     floor(extract(epoch FROM v_lease_at - shortage.start_at) * 1000),
                     div((picked.cost - bucket.tokens) * budget.rate_interval_ms
                         - extract(epoch FROM shortage.start_at - bucket.refilled_at) * 1000
                           * budget.rate_limit, budget.rate_limit)
                   )), 0)
                 END
               ))
                 FROM (SELECT v_ready_at[array_position(v_picked, activated.task_id)] AS ready_at,
                              COALESCE(activated.budget_cost, 1) AS cost) picked
                 LEFT JOIN workhorse.budget budget ON budget.budget_name = activated.budget_name
                 LEFT JOIN workhorse.budget_bucket bucket ON bucket.budget_name = budget.budget_name
                 CROSS JOIN LATERAL (
                   SELECT GREATEST(picked.ready_at, bucket.refilled_at) AS start_at
                 ) shortage
             ) END
        FROM activated
        CROSS JOIN LATERAL (
          SELECT jsonb_build_object(
            'worker_id', p_worker_id, 'fence_token', activated.fence_token::text,
            'expires_at', v_expires
          ) AS details
        ) event
       ORDER BY activated.fence_token
    )
    SELECT array_agg(activated.task_id ORDER BY activated.fence_token),
           array_agg(activated.concurrency_key ORDER BY activated.fence_token),
           array_agg(activated.budget_name ORDER BY activated.fence_token),
           array_agg(activated.budget_cost ORDER BY activated.fence_token)
      INTO v_ids, v_keys, v_budgets, v_budget_costs
      FROM activated;
    v_claimed := COALESCE(cardinality(v_ids), 0);

    -- Charge each bucket once for the starts this round admitted. The queue charge falls on the
    -- held shards in order, and each shard gives at most the tokens it holds. A missing bucket
    -- starts full, as in rate_limit_bucket_v1 and budget_bucket_v1, and refill never runs from a
    -- clock ahead of this claim.
    IF v_claimed > 0 AND v_rate_policy.queue_name IS NOT NULL THEN
      v_rest := v_claimed;
      v_charged := '{}';
      v_charges := '{}';
      FOREACH v_shard IN ARRAY v_held LOOP
        EXIT WHEN v_rest <= 0;
        v_charge := LEAST(v_shard_tokens[v_shard + 1], v_rest);
        CONTINUE WHEN v_charge <= 0;
        v_charged := v_charged || v_shard;
        v_charges := v_charges || (v_shard_tokens[v_shard + 1] - v_charge);
        v_rest := v_rest - v_charge;
      END LOOP;
      INSERT INTO workhorse.admission_shard AS shard_row(queue_name, shard, tokens, refilled_at)
      SELECT p_queue_name, charged.shard, charged.tokens, v_now
        FROM unnest(v_charged, v_charges) AS charged(shard, tokens)
      ON CONFLICT (queue_name, shard) DO UPDATE
         SET tokens = EXCLUDED.tokens,
             refilled_at = GREATEST(v_now, shard_row.refilled_at);
    END IF;
    IF v_claimed > 0 AND v_rate_policy.per_key_limit IS NOT NULL THEN
      INSERT INTO workhorse.rate_limit_bucket(
        queue_name, bucket_scope, bucket_key, tokens, refilled_at
      )
      SELECT DISTINCT p_queue_name, 'key', claimed.bucket_key, v_rate_policy.per_key_burst, v_lease_at
        FROM unnest(v_keys) AS claimed(bucket_key)
       WHERE claimed.bucket_key IS NOT NULL
      ON CONFLICT DO NOTHING;
      UPDATE workhorse.rate_limit_bucket bucket
         SET tokens = LEAST(
               v_rate_policy.per_key_burst::numeric,
               bucket.tokens + GREATEST(
                 0::numeric,
                 extract(epoch FROM v_lease_at - bucket.refilled_at) * 1000
               ) * v_rate_policy.per_key_limit::numeric / v_rate_policy.per_key_interval_ms::numeric
             ) - started.starts,
             refilled_at = GREATEST(v_lease_at, bucket.refilled_at)
        FROM (
          SELECT claimed.bucket_key, count(*)::integer AS starts
            FROM unnest(v_keys) AS claimed(bucket_key)
           WHERE claimed.bucket_key IS NOT NULL
           GROUP BY claimed.bucket_key
        ) started
       WHERE bucket.queue_name = p_queue_name AND bucket.bucket_scope = 'key'
         AND bucket.bucket_key = started.bucket_key;
    END IF;
    IF v_claimed > 0 AND EXISTS (
      SELECT 1 FROM unnest(v_budgets) AS claimed(budget_name) WHERE claimed.budget_name IS NOT NULL
    ) THEN
      INSERT INTO workhorse.budget_bucket(budget_name, tokens, refilled_at)
      SELECT budget.budget_name, budget.rate_burst, v_lease_at
        FROM workhorse.budget budget
       WHERE budget.rate_limit IS NOT NULL AND budget.budget_name = ANY(v_budgets)
      ON CONFLICT DO NOTHING;
      UPDATE workhorse.budget_bucket bucket
         SET tokens = LEAST(
               budget.rate_burst::numeric,
               bucket.tokens + GREATEST(
                 0::numeric,
                 extract(epoch FROM v_lease_at - bucket.refilled_at) * 1000
               ) * budget.rate_limit::numeric / budget.rate_interval_ms::numeric
             ) - started.cost,
             refilled_at = GREATEST(v_lease_at, bucket.refilled_at)
        FROM workhorse.budget budget, (
          SELECT claimed.budget_name, sum(COALESCE(claimed.budget_cost, 1)) AS cost
            FROM unnest(v_budgets, v_budget_costs) AS claimed(budget_name, budget_cost)
           WHERE claimed.budget_name IS NOT NULL
           GROUP BY claimed.budget_name
        ) started
       WHERE budget.budget_name = started.budget_name AND budget.rate_limit IS NOT NULL
         AND bucket.budget_name = started.budget_name;
    END IF;

    RETURN QUERY
      SELECT task.id, task.task_type, task.priority, task.payload, task.contract_version,
             task.result_max_bytes,
             cardinality(task.payload_redact_keys) > 0 OR cardinality(task.result_redact_keys) > 0,
             task.trace_context,
             runtime.current_attempt, task.max_attempts,
             task.retry_policy, task.deadline_at, task.execution_timeout_ms,
             runtime.attempt_timeout_at, runtime.fence_token, runtime.expires_at
        FROM unnest(v_ids) WITH ORDINALITY AS claimed(task_id, ordinality)
        JOIN workhorse.task task ON task.id = claimed.task_id
        JOIN workhorse.task_runtime runtime ON runtime.task_id = claimed.task_id
       ORDER BY claimed.ordinality;
    v_total := v_total + v_claimed;
    v_capped_out := v_queue_capped AND v_claimed >= v_take;
    -- A round stops the batch when it fills the limit or the held room. A direct round always stops
    -- it, because a short one found no further row it could take. A window round also stops the
    -- batch when its window held every ready row that the filter names, no row had both a limited
    -- key and a limited budget, and it activated every row that fit. The window held every such
    -- row only when it is not full and the head that it came from held every ready row.
    EXIT WHEN v_direct OR v_total >= p_limit OR v_capped_out
      OR (v_window < 100 AND v_scanned < v_head AND NOT v_mixed AND v_claimed >= v_fit);
  END LOOP;
  -- Capacity this claim could not reach sat in a shard another claim held. Wake a worker for it,
  -- so a queue never waits with room for longer than one claim round.
  IF v_skipped AND v_short AND v_capped_out THEN
    PERFORM pg_notify('workhorse_tasks', p_queue_name);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.claim_policy_batch_v2(
  p_queue_name text,
  p_worker_id text,
  p_limit integer,
  p_lease_ms integer,
  p_wait_for_budgets boolean,
  p_task_types text[]
) RETURNS TABLE (
  task_id uuid, task_type text, priority integer, payload jsonb, contract_version text, result_max_bytes integer,
  redact_error_details boolean,
  trace_context jsonb,
  attempt integer, max_attempts integer,
  retry_policy jsonb, deadline_at timestamptz, execution_timeout_ms bigint,
  attempt_timeout_at timestamptz, fence_token bigint, lease_expires_at timestamptz
)
LANGUAGE sql
AS $$
  SELECT * FROM workhorse.claim_policy_batch_v3(
    p_queue_name, p_worker_id, p_limit, p_lease_ms, p_wait_for_budgets, p_task_types, NULL
  );
$$;

CREATE OR REPLACE FUNCTION workhorse.claim_many_v3(
  p_queue_name text,
  p_worker_id text,
  p_limit integer,
  p_lease_ms integer,
  p_task_types text[],
  p_handler_versions jsonb
) RETURNS TABLE (
  task_id uuid, task_type text, priority integer, payload jsonb, contract_version text, result_max_bytes integer,
  redact_error_details boolean,
  trace_context jsonb,
  attempt integer, max_attempts integer,
  retry_policy jsonb, deadline_at timestamptz, execution_timeout_ms bigint,
  attempt_timeout_at timestamptz, fence_token bigint, lease_expires_at timestamptz
)
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
AS $$
DECLARE
  v_control workhorse.queue_control%ROWTYPE;
BEGIN
  PERFORM workhorse.check_handler_versions_internal_v1(p_handler_versions, p_task_types);
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'limit must be between 1 and 100';
  END IF;
  -- Admission counts active leases after it takes its locks, and only a statement snapshot taken
  -- after those locks sees every committed lease. PostgreSQL runs read uncommitted as read committed.
  IF current_setting('transaction_isolation') NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION USING
      ERRCODE = '0A000',
      MESSAGE = format(
        'Workhorse claims require read committed isolation, not %s',
        current_setting('transaction_isolation')
      );
  END IF;
  -- A fast-tier queue has no admission policy to apply row by row, so it claims the whole batch in
  -- one statement.
  SELECT * INTO v_control FROM workhorse.queue_control control
   WHERE control.queue_name = p_queue_name;
  IF FOUND AND v_control.tier = 'fast' THEN
    IF p_worker_id IS NULL OR p_worker_id = '' THEN
      RAISE EXCEPTION 'worker_id must not be empty';
    END IF;
    IF p_lease_ms IS NULL OR p_lease_ms NOT BETWEEN 100 AND 86400000 THEN
      RAISE EXCEPTION 'lease_ms must be between 100 and 86400000';
    END IF;
    IF NOT v_control.paused THEN
      RETURN QUERY SELECT * FROM workhorse.fast_claim_v3(
        p_queue_name, p_worker_id, p_limit, p_lease_ms, v_control.record_claims, p_task_types, p_handler_versions
      );
    END IF;
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM workhorse.claim_policy_batch_v3(
    p_queue_name, p_worker_id, p_limit, p_lease_ms, true, p_task_types, p_handler_versions
  );
END;
$$;

CREATE OR REPLACE FUNCTION workhorse.claim_many_v2(
  p_queue_name text,
  p_worker_id text,
  p_limit integer,
  p_lease_ms integer DEFAULT 30000,
  p_task_types text[] DEFAULT NULL
) RETURNS TABLE (
  task_id uuid, task_type text, priority integer, payload jsonb, contract_version text, result_max_bytes integer,
  redact_error_details boolean,
  trace_context jsonb,
  attempt integer, max_attempts integer,
  retry_policy jsonb, deadline_at timestamptz, execution_timeout_ms bigint,
  attempt_timeout_at timestamptz, fence_token bigint, lease_expires_at timestamptz
)
LANGUAGE sql
AS $$
  SELECT * FROM workhorse.claim_many_v3(
    p_queue_name, p_worker_id, p_limit, p_lease_ms, p_task_types, NULL
  );
$$;
