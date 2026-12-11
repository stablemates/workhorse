-- workhorse-migration: {"kind":"additive"}

-- Export the rolling statistics and the current settings of one database as one document.
--
-- A user gives the document to an AI, and the AI tells the user what to change: rate limits,
-- concurrency, worker slots, timeouts, retries. Workhorse supplies the data only. It does not
-- analyze the data and does not apply a change.
--
-- dashboard_stats_export_v1 is a new read. Each dashboard host serves it as the statsExport
-- procedure, and `workhorse admin stats-export` calls it. It reads base tables, not the dashboard
-- views, because some views withhold setting values and the queue-health document lists at most
-- 100 policies. Each read has a hard row limit on an index or on a small table, so a large history
-- cannot make the read unbounded where no statement timeout applies. A hit limit, a window past
-- retention, a stopped rollup, or the 15,000,000-byte size budget gives a smaller document and a
-- coverage entry. The function does not raise an error for such a request.
--
-- stats_export_text_internal_v1 cuts one text so that its JSON form is at most a number of bytes.
-- stats_export_label_key_internal_v1 gives the bounded label key of one stored name.
-- stats_export_worker_queues_internal_v1 returns the live workers and slots of each queue name as
-- grouped rows, so the export builds no jsonb value over every live queue name.
--
-- No stored data changes. The new function raises the schema floor of each SDK.

-- p_text, cut so that its JSON string form, with the quotes and the escapes, has at most
-- p_max_bytes UTF-8 bytes. A cut text ends with the character U+2026. A text that fits does not
-- change. The byte count of an escape is the count that JSON.stringify and jsonb write.
--
-- Each character has at least one serialized byte, so only the first p_max_bytes characters can
-- stay. The function cuts the text to those characters before it serializes a value, so a long
-- text, such as a time zone name with no length check, never becomes one jsonb value.
CREATE OR REPLACE FUNCTION workhorse.stats_export_text_internal_v1(
  p_text text, p_max_bytes integer
) RETURNS text
LANGUAGE plpgsql
IMMUTABLE
PARALLEL SAFE
AS $$
DECLARE
  v_total integer := 2;
  v_size integer;
  v_kept integer := 0;
  v_char text;
  v_head text;
BEGIN
  IF p_text IS NULL THEN
    RETURN NULL;
  END IF;
  -- The cut is inside this prefix. octet_length of a stored value reads no data.
  v_head := left(p_text, GREATEST(p_max_bytes, 0));
  IF octet_length(v_head) = octet_length(p_text)
     AND octet_length(convert_to(to_jsonb(v_head)::text, 'UTF8')) <= p_max_bytes THEN
    RETURN p_text;
  END IF;
  FOREACH v_char IN ARRAY regexp_split_to_array(v_head, '') LOOP
    v_size := CASE
      WHEN v_char IN ('"', E'\\', E'\b', E'\f', E'\n', E'\r', E'\t') THEN 2
      WHEN ascii(v_char) < 32 THEN 6
      ELSE octet_length(convert_to(v_char, 'UTF8'))
    END;
    -- The ellipsis has three bytes.
    EXIT WHEN v_total + v_size + 3 > p_max_bytes;
    v_total := v_total + v_size;
    v_kept := v_kept + 1;
  END LOOP;
  RETURN left(p_text, v_kept) || U&'\2026';
END;
$$;

-- The label key of a stored name: the name itself when it has at most 256 bytes, else the longest
-- prefix of at most 256 UTF-8 bytes (utf8_prefix_v1, cut on a character boundary), the character
-- ':', and the SHA-256 digest of the UTF-8 form of the full name in hexadecimal (sha256_hex_v1), at
-- most 256 + 1 + 64 = 321 bytes. The export reads each queue
-- name, task type, budget name, namespace, concurrency key and error name through this function
-- at its first read, so no jsonb value and no aggregate key holds a longer stored text. Enqueue
-- limits a queue name to 256 bytes, but worker registration keeps the secondary queue names at any
-- length, a task type has no limit, and a direct write can put a long name into any table.
--
-- Two different names have two different keys. In a UTF8 database the key of a long name has more
-- than 256 bytes, so it is never the key of a short name, and two long names with the same prefix
-- have different digests. The one exception is a SHA-256 collision, which nobody can make. If one
-- occurred, the export would give the two names one id and add their counts.
--
-- Order. Each id and each tie numbers or breaks by the byte order of the key. For names of at most
-- 256 bytes, that is the byte order of the name. For a longer name, it is the byte order of the
-- prefix, then ':', then the digest: two names that differ only after their prefixes sort by
-- digest, and ':' can sort before a character that the prefix did not hold.
--
-- The label cut of a key is the label cut of the full name: stats_export_text_internal_v1(key, 256)
-- = stats_export_text_internal_v1(name, 256). The cut keeps characters whose JSON form has at most
-- 251 bytes, so at most 251 UTF-8 bytes, and stops at the next character, which ends at byte 255
-- or before. The prefix holds every character that ends at byte 256 or before, so the cut reads
-- the same characters in the key and in the name.
--
-- The short case is one expression, and PostgreSQL inlines this function into the calling
-- statement, so a short name costs no function call.
CREATE OR REPLACE FUNCTION workhorse.stats_export_label_key_internal_v1(p_text text)
RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN octet_length(p_text) <= 256 THEN p_text
    ELSE workhorse.utf8_prefix_v1(p_text, 256) || ':' || workhorse.sha256_hex_v1(p_text)
  END;
$$;

-- enable_bitmapscan is off for the function: a bitmap scan reads every index entry of its range
-- before a limit applies, and the active leases of one budget have no bound. With it off, the lease
-- read walks task_runtime_active_budget_expiry_idx in order and stops at its limit.
--
-- All bucket arithmetic is in UTC: a step is a fixed interval of 1 hour or 24 hours, never a
-- calendar day, so a daylight saving change in the session time zone does not move a boundary.
--
-- The live registered workers of each queue at p_now, as grouped rows: one row for the label key of
-- each queue name in the queue list of a live worker. The live rule is the rule of
-- dashboard_settings_v1: a worker is live while its last heartbeat is within GREATEST(30 seconds, 3
-- registry intervals). A worker that names a queue twice counts once. The function returns rows,
-- not a jsonb value, so the export keeps the counts relational until the queue cap and serializes
-- only the kept queues. A jsonb object over every distinct live queue name could pass the jsonb
-- size limit before the cap. A LANGUAGE sql set-returning function that is STABLE is inlined into
-- the calling statement.
--
-- stored_name is the stored name when it has more than 256 bytes, so that its key is not the name,
-- and null for a shorter name. The queue cap carries it to the settings read, which finds a
-- settings row by its primary key. A query that does not read the column does not compute it.
CREATE OR REPLACE FUNCTION workhorse.stats_export_worker_queues_internal_v1(p_now timestamptz)
RETURNS TABLE (queue_name text, workers bigint, slots bigint, stored_name text)
LANGUAGE sql
STABLE
AS $$
  SELECT names.name, count(*), sum(worker.concurrency)::bigint,
         min(names.stored_name COLLATE "C") COLLATE "default"
    FROM workhorse.worker_registry worker
   CROSS JOIN LATERAL (
     SELECT workhorse.stats_export_label_key_internal_v1(name) AS name,
            min(CASE WHEN octet_length(name) > 256 THEN name END COLLATE "C") AS stored_name
       FROM unnest(worker.queue_names) name
      GROUP BY 1
   ) names
   WHERE worker.last_heartbeat_at >= p_now - GREATEST(
           interval '30 seconds',
           worker.registry_interval_ms::bigint * 3 * interval '1 millisecond'
         )
     AND names.name IS NOT NULL
   GROUP BY names.name;
$$;

-- Queue cap. The queues table holds at most 2,000 queues. The function keeps them in this order:
-- the queues of the named pairs, then the other queues of the stats and live rows by load, then the
-- queues of the settings tables and of the live workers, then the queues seen only in the task
-- read, then the queues seen only in the attempt read; each group in byte order of the label key
-- of the name where the load is equal. Every row of a queue that the cap drops folds into one
-- queueOverflow pair, so each pair refers to a queue row or is that one pair.
--
-- Worst-case size of each jsonb value at the row limits, with label keys of 321 bytes, labels of
-- 256 bytes, the largest counts, the widest double precision cells and the longest retry policy.
-- The jsonb limit is 268,435,455 bytes. The test "keeps every intermediate jsonb value far under
-- the jsonb limit" in integration-stats-export-labels.test.ts measures the widest element of each
-- and multiplies:
--   v_errors        50,000 attempt rows x 845 bytes     42,225,000
--   v_hourly        50,000 attempt rows x 777 bytes     38,840,000
--   v_settings      4,201 pairs x 6 rows x 1,533 bytes  38,635,757
--   v_stats         20,000 output rows x 1,105 bytes    22,092,000
--   v_queues        2,000 queues x 2,345 bytes           4,689,000
--   v_backlog       4,201 pairs x 893 bytes              3,749,813
--   v_spread        4,201 pairs x 781 bytes              3,279,301
--   v_budgets       2,000 budgets x 1,321 bytes          2,641,200
--   v_queue_ids, v_kept, v_task_queues, v_attempt_queues, v_error_names: 2,000 entries, each value
--   under 700,000. v_named: 200 pairs, about 133,000. v_policies, v_columns and v_clamped have a
--   fixed size. The document keeps the rows that fit the 15,000,000-byte budget and the tables
--   that no cut removes. v_error_messages is a text array, with a limit of 1 GB, of at most
--   50,000 messages of 2,048 bytes.
--
-- v_long_names is a text array of at most 2,000 stored queue names, each a primary-key value of
-- queue_control, rate_limit_policy or concurrency_policy. A btree entry has at most 2,704 bytes
-- after compression, so such a name has at most about 235,000 bytes with pglz, the default
-- compression (2,000 names: about 470 MB, under the array limit of 1 GB), and at most about 683,000
-- bytes with lz4. With lz4, more than about 1,570 kept queues with names of that length, each with
-- a settings row, make the array pass 1 GB, and the function raises an error. No jsonb value holds
-- a stored name.
CREATE OR REPLACE FUNCTION workhorse.dashboard_stats_export_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SET jit = off
SET enable_bitmapscan = off
SET extra_float_digits = 1
AS $$
DECLARE
  c_stat_rows constant integer := 200000;
  c_stat_output_rows constant integer := 20000;
  c_task_rows constant integer := 100000;
  c_attempt_rows constant integer := 50000;
  c_live_rows constant integer := 200000;
  c_small_rows constant integer := 2000;
  c_queue_rows constant integer := 2000;
  c_error_names constant integer := 2000;
  c_pair_errors constant integer := 10;
  c_budget_status constant integer := 100;
  c_budget_leases constant integer := 1001;
  c_workers constant integer := 1000;
  c_worker_queues constant integer := 32;
  c_label_bytes constant integer := 256;
  -- A name with more bytes has a label key that is not the name (stats_export_label_key_internal_v1).
  c_key_bytes constant integer := 256;
  c_message_bytes constant integer := 2048;
  c_budget_bytes constant bigint := 15000000;
  -- Room for the coverage entries that the cuts add, and for the separators of the outer members.
  c_size_reserve constant bigint := 65536;
  c_max_integer constant numeric := 9007199254740991;
  c_origin constant timestamptz := timestamp '2000-01-01' AT TIME ZONE 'UTC';
  c_overflow_type constant text := workhorse.stat_overflow_type_v1();
  v_now timestamptz := statement_timestamp();
  -- No input and a JSON null both mean the defaults.
  v_input jsonb := CASE WHEN p_input IS NULL OR p_input = 'null'::jsonb THEN '{}'::jsonb
    ELSE p_input END;
  v_field text;
  v_value jsonb;
  v_number double precision;
  v_applied integer;
  v_clamped jsonb := '[]'::jsonb;
  v_grain text := 'hour';
  v_window_days integer := 7;
  v_pair_limit integer := 50;
  v_messages boolean := false;
  v_step interval;
  v_state workhorse.task_stat_state%ROWTYPE;
  v_maintenance workhorse.maintenance_policy%ROWTYPE;
  v_retention workhorse.retention_policy%ROWTYPE;
  v_health workhorse.queue_health_policy%ROWTYPE;
  v_schema_version integer;
  v_to timestamptz;
  v_requested_from timestamptz;
  v_retention_days integer;
  v_cutoff timestamptz;
  v_read_from timestamptz;
  v_earliest timestamptz;
  -- The live rows folded into their export pairs: at most 4,201 rows.
  v_backlog jsonb;
  v_live_read integer;
  v_live_hit boolean;
  -- The named pairs as {queue: {taskType: true}}, and the kept queues as {queue: true}. A key
  -- lookup in a jsonb object is a binary search.
  v_named jsonb;
  v_named_pairs integer;
  v_kept jsonb;
  v_kept_count integer;
  -- The kept queues whose key is not the stored name (a name of more than 256 bytes) and whose
  -- stored name has a row in queue_control, rate_limit_policy or concurrency_policy: the key, and at
  -- the same place the stored name, for the primary-key reads of the settings. Text arrays have a
  -- limit of 1 GB, not the jsonb limit, and hold at most 2,000 names.
  v_long_keys text[] := '{}';
  v_long_names text[] := '{}';
  v_add_keys text[];
  v_add_names text[];
  v_queue_dropped boolean := false;
  v_setting_hit boolean;
  v_stats jsonb;
  v_stat_read integer;
  v_stat_hit boolean;
  v_stat_cut timestamptz;
  v_obs_from timestamptz := v_now - interval '24 hours';
  v_settings jsonb;
  v_spread jsonb;
  v_task_read integer;
  v_task_hit boolean;
  v_task_oldest timestamptz;
  v_task_queues jsonb;
  v_task_dropped boolean;
  v_errors jsonb;
  -- The message of each v_errors row, in the same order. A text array has a limit of 1 GB, not the
  -- jsonb limit of 268,435,455 bytes, and 50,000 messages of 2,048 bytes need about 103 MB.
  v_error_messages text[];
  v_hourly jsonb;
  v_error_names jsonb;
  v_attempt_read integer;
  v_attempt_hit boolean;
  v_attempt_oldest timestamptz;
  v_attempt_queues jsonb;
  v_attempt_dropped boolean;
  v_hour_from timestamptz;
  v_hour_to timestamptz;
  v_budgets jsonb;
  v_budget_hit boolean;
  v_worker_rows integer;
  v_worker_hit boolean;
  v_error_cap_hit boolean;
  v_queues jsonb;
  v_queue_ids jsonb;
  v_policies jsonb;
  v_columns jsonb;
  v_result jsonb;
  v_size bigint;
  v_size_text integer;
BEGIN
  IF jsonb_typeof(v_input) <> 'object' THEN
    RAISE EXCEPTION 'statistics export input must be an object' USING ERRCODE = '22023';
  END IF;

  -- Request. A number out of range is truncated toward zero, clamped, and reported. A value of a
  -- wrong type is an error; each host rejects it before SQL runs.
  v_value := v_input->'grain';
  IF v_value IS NOT NULL AND v_value <> 'null'::jsonb THEN
    IF jsonb_typeof(v_value) <> 'string' OR v_value->>0 NOT IN ('hour', 'day') THEN
      RAISE EXCEPTION 'grain must be hour or day' USING ERRCODE = '22023';
    END IF;
    v_grain := v_value->>0;
  END IF;
  v_value := v_input->'includeErrorMessages';
  IF v_value IS NOT NULL AND v_value <> 'null'::jsonb THEN
    IF jsonb_typeof(v_value) <> 'boolean' THEN
      RAISE EXCEPTION 'includeErrorMessages must be a boolean' USING ERRCODE = '22023';
    END IF;
    v_messages := (v_value->>0)::boolean;
  END IF;
  -- A number is first read as the nearest double precision value, and the rule applies to that
  -- value. Each dashboard host sends the double that it read, but another caller can send any
  -- decimal, so 1.9999999999999999 and 2 must give one answer (ADR 0040). The text cast rounds to
  -- the nearest double. A number nearer to zero than the smallest double reads as 0, as JSON.parse
  -- reads it. A number past the double range is an error; each host refuses it before SQL runs.
  FOREACH v_field IN ARRAY ARRAY['windowDays', 'pairLimit'] LOOP
    v_value := v_input->v_field;
    CONTINUE WHEN v_value IS NULL OR v_value = 'null'::jsonb;
    IF jsonb_typeof(v_value) <> 'number' THEN
      RAISE EXCEPTION '% must be a number', v_field USING ERRCODE = '22023';
    END IF;
    BEGIN
      v_number := (v_value->>0)::double precision;
    EXCEPTION WHEN numeric_value_out_of_range THEN
      IF abs((v_value->>0)::numeric) >= 1 THEN
        RAISE EXCEPTION '% must be inside the double precision range', v_field
          USING ERRCODE = '22023';
      END IF;
      v_number := 0;
    END;
    v_applied := LEAST(GREATEST(trunc(v_number), 1), CASE
      WHEN v_field = 'pairLimit' THEN 200 WHEN v_grain = 'hour' THEN 90 ELSE 400
    END);
    IF v_applied <> v_number THEN
      -- The function sets extra_float_digits to 1, so the text of the double is its shortest
      -- exact text, as JSON.stringify writes it.
      v_clamped := v_clamped || jsonb_build_array(jsonb_build_object(
        'field', v_field, 'requested', to_jsonb(v_number), 'applied', v_applied
      ));
    END IF;
    IF v_field = 'windowDays' THEN
      v_window_days := v_applied;
    ELSE
      v_pair_limit := v_applied;
    END IF;
  END LOOP;
  -- A fixed step. interval '1 day' would add a calendar day in the session time zone.
  v_step := CASE v_grain WHEN 'hour' THEN interval '1 hour' ELSE interval '24 hours' END;

  SELECT * INTO STRICT v_state FROM workhorse.task_stat_state WHERE singleton;
  SELECT * INTO STRICT v_maintenance FROM workhorse.maintenance_policy WHERE singleton;
  SELECT * INTO STRICT v_retention FROM workhorse.retention_policy WHERE singleton;
  SELECT * INTO STRICT v_health FROM workhorse.queue_health_policy WHERE singleton;
  SELECT max(version) INTO v_schema_version FROM workhorse.schema_version;

  -- Stats window. Retention arithmetic uses generatedAt and fixed 24-hour days, as the retention
  -- pass of run_stat_rollup_v1 does.
  v_to := CASE v_grain
    WHEN 'hour' THEN v_state.hourly_rolled_up_through
    ELSE v_state.daily_rolled_up_through
  END;
  v_requested_from := v_to - make_interval(hours => 24 * v_window_days);
  v_retention_days := CASE v_grain
    WHEN 'hour' THEN LEAST(COALESCE(v_retention.statistics_retention_days, 90), 90)
    ELSE v_retention.statistics_retention_days
  END;
  IF v_retention_days IS NOT NULL THEN
    v_cutoff := v_now - make_interval(hours => 24 * v_retention_days);
    IF date_bin(v_step, v_cutoff, c_origin) < v_cutoff THEN
      v_cutoff := date_bin(v_step, v_cutoff, c_origin) + v_step;
    END IF;
  END IF;
  v_read_from := GREATEST(v_requested_from, v_cutoff);
  IF v_grain = 'hour' THEN
    SELECT min(bucket.bucket_start) INTO v_earliest FROM workhorse.task_stat_bucket_hour bucket;
  ELSE
    SELECT min(bucket.bucket_start) INTO v_earliest FROM workhorse.task_stat_bucket_day bucket;
  END IF;

  -- Live registered workers, with the live rule of dashboard_settings_v1: a worker is live while
  -- its last heartbeat is within GREATEST(30 seconds, 3 registry intervals). worker_registry is a
  -- small table: it holds one row for each worker process, and registry pruning removes a row after
  -- GREATEST(1 minute, 3 registry intervals) without a heartbeat. Each worker calls
  -- run_maintenance_v1 from its slow maintenance cycle, and run_maintenance_v1 calls
  -- prune_worker_registry_v1. Thus this is a plain read of the table, with no row limit.
  --
  -- The workers table keeps the first c_workers live workers, most recently seen first, then in
  -- byte order of the worker ID, with the first c_worker_queues queue names of each.
  -- coverage.tables.workers.limitHit is true when more workers are live. liveWorkers,
  -- liveWorkerSlots and the queue candidates of the live workers come from
  -- stats_export_worker_queues_internal_v1, over the full queue list of each live worker.
  --
  -- This statement only counts the live workers: v_worker_rows is the number of workers rows, for
  -- the size budget. worker_out reads the rows in the last statement, after the queue cap. No jsonb
  -- value in the worker path holds a queue name or a worker ID. Registration accepts long queue
  -- lists, so the queue names of 1,000 workers in one jsonb value could pass the jsonb size limit
  -- of 268,435,455 bytes before the size budget applies.
  --
  -- worker_out reads the same live workers as this statement. The function is STABLE, and a STABLE
  -- PL/pgSQL function takes no new snapshot for each statement: each statement uses the snapshot of
  -- the calling query (PostgreSQL documentation, "Function Volatility Categories"). A VOLATILE
  -- function takes a new snapshot for each statement, so do not make this function VOLATILE without
  -- a change to the worker read. v_now does not change either, so the live rule gives the same rows.
  SELECT LEAST(count(*), c_workers)::integer, count(*) > c_workers
    INTO v_worker_rows, v_worker_hit
    FROM workhorse.worker_registry worker
   WHERE worker.last_heartbeat_at >= v_now - GREATEST(
           interval '30 seconds',
           worker.registry_interval_ms::bigint * 3 * interval '1 millisecond'
         );

  -- Label keys. Each queue name, task type, budget name, namespace, concurrency key and error name
  -- goes through stats_export_label_key_internal_v1 at its first read, so every name in a jsonb
  -- value or in an aggregate key has at most 321 bytes. Each id numbers the distinct keys, which
  -- are the distinct full names, in byte order of the key, and each tie breaks by the byte order
  -- of the key: the byte order of the name for names of at most 256 bytes. Each label cell is the
  -- 256-byte cut of the key, which is the cut of the name. A read that finds a row of a base table
  -- by name compares the stored name.
  --
  -- Live rows at the snapshot. Each runtime table is read in task_id order on its primary key with
  -- a hard row limit, so the rows kept at the limit do not depend on the physical order of the
  -- table. The full tier finds the task type of a row through the primary key of task.
  --
  -- Stats rows, newest first on the primary key, with a hard row limit. When the limit hits, the
  -- oldest bucket read can be partial, so the export drops it. Then the pairs are ranked over the
  -- stats rows kept and the live rows read, every pair past the pair limit folds into the export
  -- overflow pair of its queue, and the queue cap picks the kept queues.
  --
  -- stored_q is the stored queue name of a row when the name has more than c_key_bytes bytes, else
  -- null. The queue cap carries it, in rows, to the kept queues, and the settings read finds each
  -- settings row by its primary key with it. Without it, a long key would need a scan of each
  -- settings table.
  --
  -- The live rows fold into their export pairs in this statement too, so no jsonb value holds a
  -- row for each live pair: 400,000 live pairs with long names could pass the jsonb size limit.
  -- The fold uses the kept queues of this statement. The task and attempt reads that follow add no
  -- queue that the live rows name: each live queue is a candidate of the queue cap here, so a live
  -- queue that the cap drops means that the cap is full.
  WITH full_read AS MATERIALIZED (
    SELECT runtime.task_id,
           workhorse.stats_export_label_key_internal_v1(runtime.queue_name) AS queue_name,
           CASE WHEN octet_length(runtime.queue_name) > c_key_bytes THEN runtime.queue_name END
             AS stored_q,
           runtime.state, runtime.wait_name, runtime.ready_at
      FROM workhorse.task_runtime runtime
     ORDER BY runtime.task_id
     LIMIT c_live_rows + 1
  ), fast_read AS MATERIALIZED (
    SELECT runtime.task_id,
           workhorse.stats_export_label_key_internal_v1(runtime.queue_name) AS queue_name,
           CASE WHEN octet_length(runtime.queue_name) > c_key_bytes THEN runtime.queue_name END
             AS stored_q,
           workhorse.stats_export_label_key_internal_v1(runtime.task_type) AS task_type,
           runtime.state, runtime.run_at
      FROM workhorse.fast_task_runtime runtime
     ORDER BY runtime.task_id
     LIMIT c_live_rows + 1
  ), live_row AS (
    -- One primary-key lookup of task for each row read. A join could scan the whole task table.
    SELECT kept.queue_name, kept.stored_q,
           (SELECT workhorse.stats_export_label_key_internal_v1(task.task_type)
              FROM workhorse.task task WHERE task.id = kept.task_id) AS task_type,
           CASE
             WHEN kept.state = 'scheduled' AND kept.wait_name IS NOT NULL THEN 'waiting'
             ELSE kept.state
           END AS state,
           kept.ready_at
      FROM (SELECT * FROM full_read ORDER BY task_id LIMIT c_live_rows) kept
     UNION ALL
    SELECT kept.queue_name, kept.stored_q, kept.task_type,
           CASE
             WHEN kept.state = 'ready' AND kept.run_at > v_now THEN 'scheduled'
             ELSE kept.state
           END,
           CASE WHEN kept.state = 'ready' AND kept.run_at <= v_now THEN kept.run_at END
      FROM (SELECT * FROM fast_read ORDER BY task_id LIMIT c_live_rows) kept
  ), live_pair AS (
    SELECT live_row.queue_name AS q, live_row.task_type AS t,
           count(*) FILTER (WHERE state = 'ready') AS ready,
           count(*) FILTER (WHERE state = 'scheduled') AS scheduled,
           count(*) FILTER (WHERE state = 'waiting') AS waiting,
           count(*) FILTER (WHERE state = 'blocked') AS blocked,
           count(*) FILTER (WHERE state = 'active') AS active,
           count(*) AS n,
           min(live_row.ready_at) AS oldest,
           min(live_row.stored_q COLLATE "C") COLLATE "default" AS stored_q
      FROM live_row
     WHERE live_row.task_type IS NOT NULL
     GROUP BY 1, 2
  ), stat_read AS MATERIALIZED (
    SELECT * FROM (
      (SELECT bucket.bucket_start,
              workhorse.stats_export_label_key_internal_v1(bucket.queue_name) AS queue_name,
              CASE WHEN octet_length(bucket.queue_name) > c_key_bytes THEN bucket.queue_name END
                AS stored_q,
              workhorse.stats_export_label_key_internal_v1(bucket.task_type) AS task_type,
              bucket.enqueued,
              bucket.task_succeeded, bucket.task_failed, bucket.task_canceled,
              bucket.attempt_succeeded, bucket.attempt_failed, bucket.attempt_retry,
              bucket.attempt_lease_expired, bucket.attempt_canceled, bucket.attempt_other,
              bucket.attempt_duration_ms, bucket.wait_sketch
         FROM workhorse.task_stat_bucket_hour bucket
        WHERE v_grain = 'hour' AND bucket.bucket_start >= v_read_from
          AND bucket.bucket_start < v_to
        ORDER BY bucket.bucket_start DESC
        LIMIT c_stat_rows + 1)
      UNION ALL
      (SELECT bucket.bucket_start,
              workhorse.stats_export_label_key_internal_v1(bucket.queue_name) AS queue_name,
              CASE WHEN octet_length(bucket.queue_name) > c_key_bytes THEN bucket.queue_name END
                AS stored_q,
              workhorse.stats_export_label_key_internal_v1(bucket.task_type) AS task_type,
              bucket.enqueued,
              bucket.task_succeeded, bucket.task_failed, bucket.task_canceled,
              bucket.attempt_succeeded, bucket.attempt_failed, bucket.attempt_retry,
              bucket.attempt_lease_expired, bucket.attempt_canceled, bucket.attempt_other,
              bucket.attempt_duration_ms, bucket.wait_sketch
         FROM workhorse.task_stat_bucket_day bucket
        WHERE v_grain = 'day' AND bucket.bucket_start >= v_read_from
          AND bucket.bucket_start < v_to
        ORDER BY bucket.bucket_start DESC
        LIMIT c_stat_rows + 1)
    ) source
  ), stat_limit AS (
    SELECT count(*) AS n,
           CASE WHEN count(*) > c_stat_rows THEN min(stat_read.bucket_start) END AS cut
      FROM stat_read
  ), stat_kept AS (
    SELECT stat_read.*,
           stat_read.attempt_succeeded + stat_read.attempt_failed + stat_read.attempt_retry
             + stat_read.attempt_lease_expired + stat_read.attempt_canceled
             + stat_read.attempt_other AS attempts
      FROM stat_read, stat_limit
     WHERE stat_limit.cut IS NULL OR stat_read.bucket_start > stat_limit.cut
  ), activity AS (
    SELECT stat_kept.queue_name AS q, stat_kept.task_type AS t,
           stat_kept.enqueued + stat_kept.attempts AS weight, stat_kept.stored_q
      FROM stat_kept
     UNION ALL
    SELECT live_pair.q, live_pair.t, live_pair.n, live_pair.stored_q FROM live_pair
  ), ranked AS (
    SELECT activity.q, activity.t, sum(activity.weight) AS weight
      FROM activity
     WHERE activity.t <> c_overflow_type
     GROUP BY 1, 2
  ), named AS (
    -- Equal weights break by the byte order of the label keys of the queue, then of the task type:
    -- the byte order of the names for names of at most 256 bytes.
    SELECT ranked.q, ranked.t,
           row_number() OVER (
             ORDER BY ranked.weight DESC, ranked.q COLLATE "C", ranked.t COLLATE "C"
           ) AS position
      FROM ranked
  ), named_kept AS (
    SELECT named.q, named.t FROM named WHERE named.position <= v_pair_limit
  ), control_name AS (
    -- ORDER BY names the stored column, so the read walks the primary key.
    SELECT workhorse.stats_export_label_key_internal_v1(stored.queue_name) AS queue_name,
           CASE WHEN octet_length(stored.queue_name) > c_key_bytes THEN stored.queue_name END
             AS stored_q
      FROM workhorse.queue_control stored ORDER BY stored.queue_name LIMIT c_small_rows + 1
  ), rate_name AS (
    SELECT workhorse.stats_export_label_key_internal_v1(stored.queue_name) AS queue_name,
           CASE WHEN octet_length(stored.queue_name) > c_key_bytes THEN stored.queue_name END
             AS stored_q
      FROM workhorse.rate_limit_policy stored ORDER BY stored.queue_name LIMIT c_small_rows + 1
  ), concurrency_name AS (
    SELECT workhorse.stats_export_label_key_internal_v1(stored.queue_name) AS queue_name,
           CASE WHEN octet_length(stored.queue_name) > c_key_bytes THEN stored.queue_name END
             AS stored_q
      FROM workhorse.concurrency_policy stored ORDER BY stored.queue_name LIMIT c_small_rows + 1
  ), queue_candidate AS (
    -- Group 1: queues of the named pairs. Group 2: the other queues with stats or live rows, by
    -- activity. Group 3: queues of the settings tables and of the live workers.
    -- All stored names of one key are equal, so min picks one. The "C" collation compares bytes;
    -- the result gets the default collation back, the collation of the primary keys, so that a
    -- comparison with a stored name is an index condition and not a filter.
    SELECT q, min(grp) AS grp, sum(weight) AS weight,
           min(stored_q COLLATE "C") COLLATE "default" AS stored_q
      FROM (
        SELECT named_kept.q, 1 AS grp, 0::numeric AS weight, NULL::text AS stored_q
          FROM named_kept
        UNION ALL SELECT activity.q, 2, activity.weight, activity.stored_q FROM activity
        UNION ALL SELECT queue_name, 3, 0, stored_q FROM control_name
        UNION ALL SELECT queue_name, 3, 0, stored_q FROM rate_name
        UNION ALL SELECT queue_name, 3, 0, stored_q FROM concurrency_name
        UNION ALL SELECT served.queue_name, 3, 0, served.stored_name
                    FROM workhorse.stats_export_worker_queues_internal_v1(v_now) served
      ) candidate
     GROUP BY q
  ), queue_ranked AS (
    SELECT q, stored_q,
           row_number() OVER (ORDER BY grp, weight DESC, q COLLATE "C") AS position
      FROM queue_candidate
  ), kept_queue AS (
    SELECT queue_ranked.q, queue_ranked.stored_q
      FROM queue_ranked WHERE queue_ranked.position <= c_queue_rows
  ), kept_long AS (
    -- The kept queues with a long name that has a settings row, found by primary key. A long name
    -- without a settings row needs no settings read, so a long queue name of a worker, which has no
    -- length limit, goes no further.
    -- A LATERAL read with a LIMIT stays a primary-key read for each row. PostgreSQL can turn an
    -- EXISTS test into a hashed subplan, which reads the whole table.
    SELECT kept_queue.q, kept_queue.stored_q
      FROM kept_queue
      CROSS JOIN LATERAL (
        SELECT 1 FROM workhorse.queue_control stored WHERE stored.queue_name = kept_queue.stored_q
         UNION ALL
        SELECT 1 FROM workhorse.rate_limit_policy stored WHERE stored.queue_name = kept_queue.stored_q
         UNION ALL
        SELECT 1 FROM workhorse.concurrency_policy stored WHERE stored.queue_name = kept_queue.stored_q
        LIMIT 1
      ) found
     WHERE kept_queue.stored_q IS NOT NULL
  ), stat_pair AS (
    SELECT stat_kept.*,
           CASE
             WHEN kept_queue.q IS NULL THEN 'queueOverflow'
             WHEN stat_kept.task_type = c_overflow_type THEN 'rollupOverflow'
             WHEN named_kept.q IS NOT NULL THEN 'named'
             ELSE 'exportOverflow'
           END AS k,
           kept_queue.q IS NOT NULL AS kept
      FROM stat_kept
      LEFT JOIN named_kept ON named_kept.q = stat_kept.queue_name
       AND named_kept.t = stat_kept.task_type
      LEFT JOIN kept_queue ON kept_queue.q = stat_kept.queue_name
  ), stat_fold AS (
    SELECT stat_pair.bucket_start,
           CASE WHEN stat_pair.k = 'queueOverflow' THEN NULL ELSE stat_pair.queue_name END AS q,
           stat_pair.k,
           CASE WHEN stat_pair.k IN ('named', 'rollupOverflow') THEN stat_pair.task_type END AS t,
           sum(stat_pair.enqueued) AS enqueued,
           sum(stat_pair.task_succeeded) AS task_succeeded,
           sum(stat_pair.task_failed) AS task_failed,
           sum(stat_pair.task_canceled) AS task_canceled,
           sum(stat_pair.attempts) AS attempts,
           sum(stat_pair.attempt_succeeded) AS attempt_succeeded,
           sum(stat_pair.attempt_failed) AS attempt_failed,
           sum(stat_pair.attempt_retry) AS attempt_retry,
           sum(stat_pair.attempt_lease_expired) AS attempt_lease_expired,
           sum(stat_pair.attempt_canceled) AS attempt_canceled,
           sum(stat_pair.attempt_other) AS attempt_other,
           sum(stat_pair.attempt_duration_ms) AS attempt_duration_ms,
           CASE WHEN count(*) = 1 THEN (array_agg(stat_pair.wait_sketch))[1]
             ELSE workhorse.stat_sketch_merge_v1(array_agg(stat_pair.wait_sketch))
           END AS wait_sketch
      FROM stat_pair
     GROUP BY 1, 2, 3, 4
  ), stat_bucket_size AS (
    -- The newest buckets that fit the output row limit. A bucket is never half present.
    SELECT bucket_start,
           sum(count(*)) OVER (ORDER BY bucket_start DESC) AS rows_through
      FROM stat_fold
     GROUP BY bucket_start
  ), stat_out AS (
    SELECT stat_fold.*
      FROM stat_fold
      JOIN stat_bucket_size size ON size.bucket_start = stat_fold.bucket_start
     WHERE size.rows_through <= c_stat_output_rows
  ), live_fold AS (
    -- The live pairs folded as stat_pair folds the stats rows: at most one row for each export
    -- pair, so at most 200 + 2 x 2,000 + 1 = 4,201 rows.
    SELECT CASE WHEN folded.k = 'queueOverflow' THEN NULL ELSE folded.q END AS q, folded.k,
           CASE WHEN folded.k IN ('named', 'rollupOverflow') THEN folded.t END AS t,
           sum(folded.ready) AS ready, sum(folded.scheduled) AS scheduled,
           sum(folded.waiting) AS waiting, sum(folded.blocked) AS blocked,
           sum(folded.active) AS active, min(folded.oldest) AS oldest
      FROM (
        SELECT live_pair.*,
               CASE
                 WHEN kept_queue.q IS NULL THEN 'queueOverflow'
                 WHEN live_pair.t = c_overflow_type THEN 'rollupOverflow'
                 WHEN named_kept.q IS NOT NULL THEN 'named'
                 ELSE 'exportOverflow'
               END AS k
          FROM live_pair
          LEFT JOIN named_kept ON named_kept.q = live_pair.q AND named_kept.t = live_pair.t
          LEFT JOIN kept_queue ON kept_queue.q = live_pair.q
      ) folded
     GROUP BY 1, 2, 3
  )
  SELECT COALESCE((
           SELECT jsonb_object_agg(grouped.q, grouped.types)
             FROM (
               SELECT named_kept.q, jsonb_object_agg(named_kept.t, true) AS types
                 FROM named_kept GROUP BY named_kept.q
             ) grouped
         ), '{}'::jsonb),
         (SELECT count(*) FROM named),
         COALESCE((SELECT jsonb_object_agg(kept_queue.q, true) FROM kept_queue), '{}'::jsonb),
         (SELECT count(*) FROM queue_ranked) > c_queue_rows,
         (SELECT count(*) FROM control_name) > c_small_rows
           OR (SELECT count(*) FROM rate_name) > c_small_rows
           OR (SELECT count(*) FROM concurrency_name) > c_small_rows,
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
                    'b', stat_out.bucket_start, 'q', stat_out.q, 'k', stat_out.k, 't', stat_out.t,
                    'v', jsonb_build_array(
                      stat_out.enqueued, stat_out.task_succeeded, stat_out.task_failed,
                      stat_out.task_canceled, stat_out.attempts, stat_out.attempt_succeeded,
                      stat_out.attempt_failed, stat_out.attempt_retry,
                      stat_out.attempt_lease_expired, stat_out.attempt_canceled,
                      stat_out.attempt_other,
                      -- Means and ratios are double precision, then rounded as numeric, so a cell
                      -- has at most 15 significant digits. A direct write can store a duration
                      -- sum of any size; a mean past c_max_integer gets no cell, and 'm' makes the
                      -- check below raise an error.
                      CASE WHEN stat_out.attempts > 0
                        AND abs(stat_out.attempt_duration_ms) <= c_max_integer * stat_out.attempts
                        THEN round((stat_out.attempt_duration_ms::double precision
                                    / stat_out.attempts)::numeric, 3) END,
                      CASE WHEN stat_out.attempts > 0
                        THEN round((stat_out.attempt_retry::double precision
                                    / stat_out.attempts)::numeric, 6) END,
                      round(workhorse.stat_sketch_percentile_v1(stat_out.wait_sketch, 0.5)::numeric, 3),
                      round(workhorse.stat_sketch_percentile_v1(stat_out.wait_sketch, 0.95)::numeric, 3),
                      round(workhorse.stat_sketch_percentile_v1(stat_out.wait_sketch, 0.99)::numeric, 3)
                    ),
                    'm', GREATEST(stat_out.enqueued, stat_out.attempts, stat_out.task_succeeded,
                                  stat_out.task_failed, stat_out.task_canceled,
                                  CASE WHEN stat_out.attempts > 0
                                    AND abs(stat_out.attempt_duration_ms)
                                      > c_max_integer * stat_out.attempts
                                    THEN c_max_integer + 1 END)
                  ))
             FROM stat_out
         ), '[]'::jsonb),
         LEAST((SELECT n FROM stat_limit), c_stat_rows),
         (SELECT n FROM stat_limit) > c_stat_rows
           OR EXISTS (SELECT 1 FROM stat_bucket_size WHERE rows_through > c_stat_output_rows),
         GREATEST(
           (SELECT cut FROM stat_limit),
           (SELECT max(bucket_start) FROM stat_bucket_size WHERE rows_through > c_stat_output_rows)
         ),
         COALESCE((SELECT jsonb_agg(to_jsonb(live_fold)) FROM live_fold), '[]'::jsonb),
         LEAST((SELECT count(*) FROM full_read), c_live_rows)
           + LEAST((SELECT count(*) FROM fast_read), c_live_rows),
         (SELECT count(*) FROM full_read) > c_live_rows
           OR (SELECT count(*) FROM fast_read) > c_live_rows,
         COALESCE((SELECT array_agg(q ORDER BY q COLLATE "C") FROM kept_long), '{}'),
         COALESCE((SELECT array_agg(stored_q ORDER BY q COLLATE "C") FROM kept_long), '{}')
    INTO v_named, v_named_pairs, v_kept, v_queue_dropped, v_setting_hit, v_stats, v_stat_read,
         v_stat_hit, v_stat_cut, v_backlog, v_live_read, v_live_hit, v_long_keys, v_long_names;
  v_kept_count := (SELECT count(*) FROM jsonb_object_keys(v_kept));

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(v_stats) row WHERE (row->>'m')::numeric > c_max_integer
  ) THEN
    RAISE EXCEPTION 'a statistics count or mean duration exceeds the safe JSON integer range';
  END IF;

  -- Task rows created in the observed window, newest first on task_created_retention_idx, with a
  -- hard row limit. The settings are the values as stored on the task row. A queue that only this
  -- read names takes a free place of the queue cap, in byte order; the others fold into the
  -- queueOverflow pair.
  WITH task_read AS MATERIALIZED (
    SELECT workhorse.stats_export_label_key_internal_v1(task.queue_name) AS queue_name,
           CASE WHEN octet_length(task.queue_name) > c_key_bytes THEN task.queue_name END
             AS stored_q,
           workhorse.stats_export_label_key_internal_v1(task.task_type) AS task_type,
           task.max_attempts, task.retry_policy,
           task.execution_timeout_ms, task.deadline_at IS NOT NULL AS has_deadline,
           task.priority,
           workhorse.stats_export_label_key_internal_v1(task.budget_name) AS budget_name,
           workhorse.stats_export_label_key_internal_v1(task.concurrency_key) AS concurrency_key,
           task.created_at, task.id
      FROM workhorse.task task
     WHERE task.created_at >= v_obs_from AND task.created_at < v_now
     ORDER BY task.created_at DESC, task.id DESC
     LIMIT c_task_rows + 1
  ), task_limited AS (
    SELECT * FROM task_read ORDER BY created_at DESC, id DESC LIMIT c_task_rows
  ), new_queue AS (
    SELECT fresh.queue_name, fresh.stored_q
      FROM (
        SELECT task_limited.queue_name,
               min(task_limited.stored_q COLLATE "C") COLLATE "default" AS stored_q
          FROM task_limited
         WHERE NOT (v_kept ? task_limited.queue_name)
         GROUP BY task_limited.queue_name
      ) fresh
     ORDER BY fresh.queue_name COLLATE "C"
     LIMIT GREATEST(c_queue_rows - v_kept_count, 0)
  ), new_long AS (
    -- The new queues with a long name that has a settings row, as kept_long of the queue cap.
    SELECT new_queue.queue_name, new_queue.stored_q
      FROM new_queue
      CROSS JOIN LATERAL (
        SELECT 1 FROM workhorse.queue_control stored WHERE stored.queue_name = new_queue.stored_q
         UNION ALL
        SELECT 1 FROM workhorse.rate_limit_policy stored WHERE stored.queue_name = new_queue.stored_q
         UNION ALL
        SELECT 1 FROM workhorse.concurrency_policy stored WHERE stored.queue_name = new_queue.stored_q
        LIMIT 1
      ) found
     WHERE new_queue.stored_q IS NOT NULL
  ), task_kept AS (
    SELECT task_limited.*,
           CASE
             WHEN NOT (v_kept ? task_limited.queue_name)
               AND task_limited.queue_name NOT IN (SELECT queue_name FROM new_queue)
               THEN 'queueOverflow'
             WHEN task_limited.task_type = c_overflow_type THEN 'rollupOverflow'
             WHEN COALESCE((v_named -> task_limited.queue_name) ? task_limited.task_type, false)
               THEN 'named'
             ELSE 'exportOverflow'
           END AS k
      FROM task_limited
  ), task_pair AS (
    SELECT task_kept.*,
           CASE WHEN task_kept.k = 'queueOverflow' THEN NULL ELSE task_kept.queue_name END AS q,
           CASE WHEN task_kept.k IN ('named', 'rollupOverflow') THEN task_kept.task_type END AS t
      FROM task_kept
  ), combination AS (
    SELECT q, k, t, max_attempts, retry_policy, execution_timeout_ms, has_deadline, priority,
           budget_name, count(*) AS tasks,
           row_number() OVER (
             PARTITION BY q, k, t
             ORDER BY count(*) DESC, max_attempts, priority, execution_timeout_ms NULLS FIRST,
                      has_deadline, budget_name COLLATE "C" NULLS FIRST,
                      retry_policy::text COLLATE "C" NULLS FIRST
           ) AS position
      FROM task_pair
     GROUP BY q, k, t, max_attempts, retry_policy, execution_timeout_ms, has_deadline, priority,
              budget_name
  ), setting_row AS (
    SELECT q, k, t, 'top' AS combination, position, max_attempts, retry_policy,
           execution_timeout_ms, has_deadline, priority, budget_name, tasks
      FROM combination WHERE position <= 5
     UNION ALL
    SELECT q, k, t, 'other', 6, NULL, NULL, NULL, NULL, NULL, NULL, sum(tasks)
      FROM combination WHERE position > 5
     GROUP BY q, k, t
  ), key_count AS (
    SELECT q, k, t, concurrency_key, count(*) AS tasks
      FROM task_pair
     GROUP BY q, k, t, concurrency_key
  ), spread AS (
    SELECT q, k, t, sum(tasks) AS tasks,
           COALESCE(sum(tasks) FILTER (WHERE concurrency_key IS NULL), 0) AS without_key,
           count(*) FILTER (WHERE concurrency_key IS NOT NULL) AS distinct_keys,
           max(tasks) FILTER (WHERE concurrency_key IS NOT NULL) AS top_key_tasks
      FROM key_count
     GROUP BY q, k, t
  )
  SELECT COALESCE((
           -- bn: the key of the budget name, for the budgetId that the assembly gives it.
           SELECT jsonb_agg(jsonb_build_object(
                    'q', q, 'k', k, 't', t, 'o', position, 'bn', budget_name, 'v', jsonb_build_array(
                      combination, max_attempts, retry_policy, execution_timeout_ms,
                      has_deadline, priority,
                      workhorse.stats_export_text_internal_v1(budget_name, c_label_bytes),
                      tasks, 'enqueue-value'
                    )))
             FROM setting_row
         ), '[]'::jsonb),
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
                    'q', q, 'k', k, 't', t, 'v', jsonb_build_array(
                      tasks, without_key, distinct_keys,
                      CASE WHEN top_key_tasks IS NOT NULL
                        THEN round((top_key_tasks::double precision / tasks)::numeric, 6) END
                    )))
             FROM spread
         ), '[]'::jsonb),
         LEAST((SELECT count(*) FROM task_read), c_task_rows),
         (SELECT count(*) FROM task_read) > c_task_rows,
         (SELECT min(created_at) FROM task_limited),
         COALESCE((SELECT jsonb_object_agg(queue_name, true) FROM new_queue), '{}'::jsonb),
         EXISTS (SELECT 1 FROM task_kept WHERE k = 'queueOverflow'),
         COALESCE((SELECT array_agg(queue_name ORDER BY queue_name COLLATE "C") FROM new_long), '{}'),
         COALESCE((SELECT array_agg(stored_q ORDER BY queue_name COLLATE "C") FROM new_long), '{}')
    INTO v_settings, v_spread, v_task_read, v_task_hit, v_task_oldest, v_task_queues,
         v_task_dropped, v_add_keys, v_add_names;
  v_kept := v_kept || v_task_queues;
  v_long_keys := v_long_keys || v_add_keys;
  v_long_names := v_long_names || v_add_names;
  v_kept_count := v_kept_count + (SELECT count(*) FROM jsonb_object_keys(v_task_queues));
  v_queue_dropped := v_queue_dropped OR v_task_dropped;

  -- Recorded attempt history in the observed window, newest first on the primary key, with a
  -- hard row limit. The filter to failing outcomes and the task lookups apply to the rows read.
  --
  -- Error identities. The rows are grouped once by (pair, name, outcome, hour). Window functions
  -- over that grouping rank the names of each pair and number the identities of the export, so no
  -- join compares names. The top 10 names of each pair keep their identity, and the export keeps
  -- at most 1,999 identities by attempt count; every other name folds into the one overflow
  -- identity.
  --
  -- Complete hours. When the limit hit, the rows not read have an occurred_at at or before the
  -- first row not read (the probe), so the first complete hour starts after the hour of the probe.
  v_hour_to := date_bin('1 hour', v_now, c_origin);
  --
  -- The message is cut to c_message_bytes in the row read, before any aggregate. The error name
  -- becomes its label key outside the limited read: a subquery with a LIMIT is not flattened, so
  -- each row extracts the name from the error envelope once.
  WITH attempt_read AS MATERIALIZED (
    SELECT limited.task_id, limited.outcome, limited.occurred_at, limited.attempt_id,
           workhorse.stats_export_label_key_internal_v1(limited.error_name) AS error_name,
           limited.message
      FROM (
        SELECT recorded.task_id, recorded.outcome, recorded.occurred_at, recorded.attempt_id,
               CASE WHEN recorded.outcome IN (
                 'failed', 'retry', 'timeout', 'deadline_exceeded', 'lease_expired'
               ) THEN recorded.error->>'name' END AS error_name,
               CASE WHEN v_messages AND recorded.outcome IN (
                 'failed', 'retry', 'timeout', 'deadline_exceeded', 'lease_expired'
               ) THEN workhorse.stats_export_text_internal_v1(
                 left(recorded.error->>'message', c_message_bytes), c_message_bytes
               ) END AS message
          FROM workhorse.attempt_history recorded
         WHERE recorded.occurred_at >= v_obs_from AND recorded.occurred_at < v_now
         ORDER BY recorded.occurred_at DESC, recorded.attempt_id DESC
         LIMIT c_attempt_rows + 1
      ) limited
  ), attempt_kept AS (
    SELECT * FROM attempt_read ORDER BY occurred_at DESC, attempt_id DESC LIMIT c_attempt_rows
  ), bounds AS (
    SELECT count(*) > c_attempt_rows AS hit,
           (SELECT min(occurred_at) FROM attempt_kept) AS oldest,
           CASE WHEN count(*) > c_attempt_rows THEN min(attempt_read.occurred_at) END AS probe
      FROM attempt_read
  ), hour_bounds AS (
    SELECT GREATEST(
             -- The first hour boundary at or after the window start.
             CASE
               WHEN date_bin('1 hour', v_obs_from, c_origin) < v_obs_from
               THEN date_bin('1 hour', v_obs_from, c_origin) + interval '1 hour'
               ELSE date_bin('1 hour', v_obs_from, c_origin)
             END,
             -- The first hour boundary after the probe.
             date_bin('1 hour', bounds.probe, c_origin) + interval '1 hour'
           ) AS hour_from
      FROM bounds
  ), failing_task AS (
    -- One primary-key lookup of task for each failing row read. A join could scan the whole task
    -- table.
    SELECT attempt_kept.*,
           (SELECT ARRAY[
                     workhorse.stats_export_label_key_internal_v1(task.queue_name),
                     workhorse.stats_export_label_key_internal_v1(task.task_type),
                     CASE WHEN octet_length(task.queue_name) > c_key_bytes THEN task.queue_name END
                   ]
              FROM workhorse.task task WHERE task.id = attempt_kept.task_id) AS labels
      FROM attempt_kept
     WHERE attempt_kept.outcome IN (
       'failed', 'retry', 'timeout', 'deadline_exceeded', 'lease_expired'
     )
  ), failing AS (
    SELECT failing_task.outcome, failing_task.occurred_at, failing_task.attempt_id,
           failing_task.error_name,
           failing_task.message, failing_task.labels[1] AS raw_q, failing_task.labels[2] AS raw_t,
           failing_task.labels[3] AS stored_q
      FROM failing_task
     WHERE failing_task.labels IS NOT NULL
  ), new_queue AS (
    SELECT fresh.raw_q, fresh.stored_q
      FROM (
        SELECT failing.raw_q, min(failing.stored_q COLLATE "C") COLLATE "default" AS stored_q
          FROM failing
         WHERE NOT (v_kept ? failing.raw_q)
         GROUP BY failing.raw_q
      ) fresh
     ORDER BY fresh.raw_q COLLATE "C"
     LIMIT GREATEST(c_queue_rows - v_kept_count, 0)
  ), new_long AS (
    -- The new queues with a long name that has a settings row, as kept_long of the queue cap.
    SELECT new_queue.raw_q, new_queue.stored_q
      FROM new_queue
      CROSS JOIN LATERAL (
        SELECT 1 FROM workhorse.queue_control stored WHERE stored.queue_name = new_queue.stored_q
         UNION ALL
        SELECT 1 FROM workhorse.rate_limit_policy stored WHERE stored.queue_name = new_queue.stored_q
         UNION ALL
        SELECT 1 FROM workhorse.concurrency_policy stored WHERE stored.queue_name = new_queue.stored_q
        LIMIT 1
      ) found
     WHERE new_queue.stored_q IS NOT NULL
  ), failing_kind AS (
    SELECT failing.*,
           CASE
             WHEN NOT (v_kept ? failing.raw_q)
               AND failing.raw_q NOT IN (SELECT raw_q FROM new_queue) THEN 'queueOverflow'
             WHEN failing.raw_t = c_overflow_type THEN 'rollupOverflow'
             WHEN COALESCE((v_named -> failing.raw_q) ? failing.raw_t, false) THEN 'named'
             ELSE 'exportOverflow'
           END AS k
      FROM failing
  ), fine AS (
    SELECT CASE WHEN k = 'queueOverflow' THEN NULL ELSE raw_q END AS q, k,
           CASE WHEN k IN ('named', 'rollupOverflow') THEN raw_t END AS t,
           error_name, outcome, date_bin('1 hour', occurred_at, c_origin) AS hour,
           count(*) AS attempts, min(occurred_at) AS first_at, max(occurred_at) AS last_at,
           -- attempt_id breaks a tie of occurred_at, so the message kept is always the same one.
           CASE WHEN v_messages
             THEN (array_agg(message ORDER BY occurred_at DESC, attempt_id DESC))[1] END
             AS message
      FROM failing_kind
     GROUP BY 1, 2, 3, 4, 5, 6
  ), fine_total AS (
    SELECT fine.*,
           sum(fine.attempts) OVER (PARTITION BY fine.q, fine.k, fine.t, fine.error_name)
             AS name_attempts
      FROM fine
  ), fine_pair AS (
    SELECT fine_total.*,
           dense_rank() OVER (
             PARTITION BY fine_total.q, fine_total.k, fine_total.t
             ORDER BY fine_total.name_attempts DESC, fine_total.error_name COLLATE "C" NULLS FIRST
           ) AS pair_position
      FROM fine_total
  ), fine_export AS (
    SELECT fine_pair.*,
           sum(fine_pair.attempts) FILTER (WHERE fine_pair.pair_position <= c_pair_errors)
             OVER (PARTITION BY fine_pair.error_name) AS export_attempts
      FROM fine_pair
  ), fine_identity AS (
    SELECT fine_export.*,
           CASE WHEN fine_export.pair_position <= c_pair_errors THEN dense_rank() OVER (
             PARTITION BY fine_export.pair_position <= c_pair_errors
             ORDER BY fine_export.export_attempts DESC,
                      fine_export.error_name COLLATE "C" NULLS FIRST
           ) END AS name_id
      FROM fine_export
  ), named_count AS (
    -- cap_hit: more than 1,999 identities, so the cap folded some of them into the overflow
    -- identity. coverage.tables.errorNames.limitHit reports it.
    SELECT LEAST(COALESCE(max(name_id), 0), c_error_names - 1) AS n,
           COALESCE(max(name_id), 0) >= c_error_names AS cap_hit
      FROM fine_identity
  ), identified AS (
    SELECT fine_identity.*,
           fine_identity.name_id IS NULL OR fine_identity.name_id >= c_error_names AS overflow,
           CASE
             WHEN fine_identity.name_id IS NULL OR fine_identity.name_id >= c_error_names
               THEN named_count.n + 1
             ELSE fine_identity.name_id
           END AS error_id
      FROM fine_identity, named_count
  ), error_row AS (
    -- position: the place of the row in v_errors and of its message in v_error_messages. The CTE
    -- has two readers, so PostgreSQL computes it once and both see the same numbers.
    SELECT q, k, t, error_id, outcome, sum(attempts) AS attempts, min(first_at) AS first_at,
           max(last_at) AS last_at,
           CASE WHEN bool_or(overflow) THEN NULL
             ELSE (array_agg(message ORDER BY last_at DESC))[1] END AS message,
           row_number() OVER () AS position
      FROM identified
     GROUP BY q, k, t, error_id, outcome
  ), hour_row AS (
    SELECT identified.hour, q, k, t, error_id, sum(attempts) AS attempts
      FROM identified, hour_bounds
     WHERE identified.hour >= hour_bounds.hour_from AND identified.hour < v_hour_to
     GROUP BY 1, 2, 3, 4, 5
  ), error_name_row AS (
    SELECT DISTINCT error_id, overflow, CASE WHEN overflow THEN NULL ELSE error_name END AS n
      FROM identified
  )
  SELECT COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
                    'q', q, 'k', k, 't', t, 'e', error_id, 'o', outcome,
                    'a', attempts, 'f', first_at, 'l', last_at
                  ) ORDER BY position)
             FROM error_row
         ), '[]'::jsonb),
         (SELECT array_agg(message ORDER BY position) FROM error_row),
         COALESCE((
           SELECT jsonb_agg(jsonb_build_object(
                    'h', hour, 'q', q, 'k', k, 't', t, 'e', error_id, 'a', attempts
                  ))
             FROM hour_row
         ), '[]'::jsonb),
         COALESCE((
           SELECT jsonb_agg(jsonb_build_array(
                    error_id,
                    CASE
                      WHEN overflow THEN 'overflow'
                      WHEN n IN (
                        'DeadlineExceeded', 'DependencyCanceled', 'DependencyFailed',
                        'ExecutionTimeout', 'LeaseExpired', 'RedactedTaskError'
                      ) THEN 'builtin'
                      ELSE 'application'
                    END,
                    workhorse.stats_export_text_internal_v1(n, c_label_bytes)
                  ) ORDER BY error_id)
             FROM error_name_row
         ), '[]'::jsonb),
         LEAST((SELECT count(*) FROM attempt_read), c_attempt_rows),
         (SELECT hit FROM bounds),
         (SELECT oldest FROM bounds),
         (SELECT hour_from FROM hour_bounds),
         COALESCE((SELECT jsonb_object_agg(raw_q, true) FROM new_queue), '{}'::jsonb),
         EXISTS (SELECT 1 FROM failing_kind WHERE k = 'queueOverflow'),
         COALESCE((SELECT cap_hit FROM named_count), false),
         COALESCE((SELECT array_agg(raw_q ORDER BY raw_q COLLATE "C") FROM new_long), '{}'),
         COALESCE((SELECT array_agg(stored_q ORDER BY raw_q COLLATE "C") FROM new_long), '{}')
    INTO v_errors, v_error_messages, v_hourly, v_error_names, v_attempt_read, v_attempt_hit, v_attempt_oldest,
         v_hour_from, v_attempt_queues, v_attempt_dropped, v_error_cap_hit, v_add_keys, v_add_names;
  IF v_hour_from > v_hour_to THEN
    v_hour_from := v_hour_to;
  END IF;
  v_kept := v_kept || v_attempt_queues;
  v_long_keys := v_long_keys || v_add_keys;
  v_long_names := v_long_names || v_add_names;
  v_queue_dropped := v_queue_dropped OR v_attempt_dropped;

  -- Budgets in name order with a hard row limit. Only the first 100 budgets go into the lateral
  -- lease read, and each lease read stops at its limit before the expiry filter. The token bucket
  -- of each exported budget with a rate is one primary-key lookup; a join could read every bucket.
  WITH budget_read AS MATERIALIZED (
    SELECT budget.*, row_number() OVER (ORDER BY budget.budget_name) AS position
      FROM (
        SELECT * FROM workhorse.budget ORDER BY budget_name LIMIT c_small_rows + 1
      ) budget
  ), budget_kept AS MATERIALIZED (
    SELECT * FROM budget_read WHERE budget_read.position <= c_small_rows
  ), budget_status AS MATERIALIZED (
    SELECT budget_read.budget_name, lease.read_entries, lease.active
      FROM (
        SELECT budget_read.budget_name FROM budget_read
         WHERE budget_read.position <= c_budget_status
      ) budget_read
      CROSS JOIN LATERAL (
        SELECT count(*) AS read_entries,
               count(*) FILTER (WHERE entry.expires_at > v_now) AS active
          FROM (
            SELECT runtime.expires_at
              FROM workhorse.task_runtime runtime
             WHERE runtime.state = 'active' AND runtime.budget_name = budget_read.budget_name
             ORDER BY runtime.budget_name, runtime.task_id
             LIMIT c_budget_leases
          ) entry
      ) lease
  ), budget_row AS (
    SELECT budget_kept.*,
           CASE WHEN budget_kept.rate_limit IS NULL THEN NULL ELSE LEAST(
             budget_kept.rate_burst::numeric,
             COALESCE(
               bucket.tokens + GREATEST(
                 0::numeric, extract(epoch FROM v_now - bucket.refilled_at) * 1000
               ) * budget_kept.rate_limit::numeric / budget_kept.rate_interval_ms::numeric,
               budget_kept.rate_burst::numeric
             )
           ) END AS available_tokens,
           status.read_entries, status.active
      FROM budget_kept
      LEFT JOIN LATERAL (
        SELECT stored.tokens, stored.refilled_at
          FROM workhorse.budget_bucket stored
         WHERE budget_kept.rate_limit IS NOT NULL
           AND stored.budget_name = budget_kept.budget_name
         LIMIT 1
      ) bucket ON true
      LEFT JOIN budget_status status ON status.budget_name = budget_kept.budget_name
  )
  -- n and s: the keys of the budget name and the namespace, for the budgetId and the namespaceId
  -- that the assembly gives them. v: the cells before those two ids. The lease and bucket reads
  -- above compare the stored budget name.
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'n', workhorse.stats_export_label_key_internal_v1(budget_name),
           's', workhorse.stats_export_label_key_internal_v1(namespace),
           'v', jsonb_build_array(
             workhorse.stats_export_text_internal_v1(budget_name, c_label_bytes),
             max_active, rate_limit, rate_interval_ms, rate_burst,
             workhorse.stats_export_text_internal_v1('sync:' || namespace, c_label_bytes),
             workhorse.dashboard_iso_v1(updated_at),
             round(available_tokens, 3),
             active,
             COALESCE(read_entries >= c_budget_leases, false),
             position <= c_budget_status
           )
         ) ORDER BY budget_name COLLATE "C"), '[]'::jsonb),
         (SELECT count(*) FROM budget_read) > c_small_rows
    INTO v_budgets, v_budget_hit
    FROM budget_row;

  -- Queues: the kept queues, numbered in byte order of the label key. The settings of each one are
  -- read by primary key. The live worker counts come from the full queue list of each live worker:
  -- the grouped rows of stats_export_worker_queues_internal_v1, joined to the kept queues only.
  -- rn and cn are the keys of the namespaces of the two policies, for the namespaceIds that the
  -- assembly gives them. r holds the default retry policy cells of the queue (ADR 0130).
  --
  -- Each settings row is one primary-key read with the stored name of the queue. A key of at most
  -- c_key_bytes bytes is the stored name. A longer key is not a stored name: its stored name is at
  -- the same place in v_long_names as the key in v_long_keys, and a long key that is not there has
  -- no settings row. The admission shards are read by the stored name of the rate limit row.
  WITH queue_numbered AS (
    SELECT kept.name, row_number() OVER (ORDER BY kept.name COLLATE "C") AS queue_id,
           CASE WHEN octet_length(kept.name) <= c_key_bytes THEN kept.name
             ELSE long.stored_name END AS stored_name
      FROM jsonb_object_keys(v_kept) kept(name)
      LEFT JOIN unnest(v_long_keys, v_long_names) long(name, stored_name)
        ON long.name = kept.name
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', queue.queue_id,
           'q', queue.name,
           'tier', COALESCE(control.tier, 'full'),
           'controlAt', control.updated_at,
           'rn', workhorse.stats_export_label_key_internal_v1(rate.namespace),
           'cn', workhorse.stats_export_label_key_internal_v1(concurrency.namespace),
           'v', jsonb_build_array(
             queue.queue_id,
             workhorse.stats_export_text_internal_v1(queue.name, c_label_bytes),
             COALESCE(control.tier, 'full'),
             NULL, NULL, NULL,
             COALESCE(control.paused, false),
             CASE WHEN control.queue_name IS NULL THEN 'default' ELSE 'operator' END,
             workhorse.dashboard_iso_v1(control.updated_at),
             CASE WHEN control.tier = 'fast' THEN control.record_attempts END,
             CASE WHEN control.tier = 'fast' THEN control.record_claims END,
             rate.rate_limit, rate.rate_interval_ms, rate.rate_burst,
             rate.per_key_limit, rate.per_key_interval_ms, rate.per_key_burst,
             workhorse.stats_export_text_internal_v1('sync:' || rate.namespace, c_label_bytes),
             workhorse.dashboard_iso_v1(rate.updated_at),
             CASE WHEN rate.queue_name IS NOT NULL THEN round(LEAST(
               rate.rate_burst::numeric, COALESCE(tokens.tokens, rate.rate_burst::numeric)
             ), 3) END,
             concurrency.max_active, concurrency.max_active_per_key,
             workhorse.stats_export_text_internal_v1(
               'sync:' || concurrency.namespace, c_label_bytes
             ),
             workhorse.dashboard_iso_v1(concurrency.updated_at),
             COALESCE(served.workers, 0),
             COALESCE(served.slots, 0)
           ),
           'r', jsonb_build_array(
             control.default_retry_policy,
             CASE WHEN control.default_retry_policy IS NOT NULL THEN 'operator' END,
             workhorse.dashboard_iso_v1(control.default_retry_policy_updated_at)
           )
         ) ORDER BY queue.queue_id), '[]'::jsonb),
         COALESCE(jsonb_object_agg(queue.name, queue.queue_id), '{}'::jsonb)
    INTO v_queues, v_queue_ids
    FROM queue_numbered queue
    LEFT JOIN workhorse.stats_export_worker_queues_internal_v1(v_now) served
      ON served.queue_name = queue.name
    LEFT JOIN LATERAL (
      SELECT stored.* FROM workhorse.queue_control stored
       WHERE stored.queue_name = queue.stored_name
      LIMIT 1
    ) control ON true
    LEFT JOIN LATERAL (
      SELECT stored.* FROM workhorse.rate_limit_policy stored
       WHERE stored.queue_name = queue.stored_name
      LIMIT 1
    ) rate ON true
    LEFT JOIN LATERAL (
      SELECT stored.* FROM workhorse.concurrency_policy stored
       WHERE stored.queue_name = queue.stored_name
      LIMIT 1
    ) concurrency ON true
    LEFT JOIN LATERAL (
      -- The arithmetic of the rate_limits read of queue_health_v1, refilled to generatedAt.
      SELECT sum(LEAST(shard_row.share::numeric, COALESCE(
               shard_row.tokens + GREATEST(
                 0::numeric, extract(epoch FROM v_now - shard_row.refilled_at) * 1000
               ) * rate.rate_limit::numeric * shard_row.share
                 / (rate.rate_interval_ms::numeric * rate.rate_burst),
               shard_row.share::numeric
             ))) AS tokens
        FROM (
          SELECT stored.tokens, stored.refilled_at,
                 rate.rate_burst / count(*) OVER ()
                   + ((row_number() OVER (ORDER BY stored.shard) - 1)
                      < rate.rate_burst % count(*) OVER ())::integer AS share
            FROM workhorse.admission_shard stored
           WHERE stored.queue_name = rate.queue_name
        ) shard_row
    ) tokens ON rate.queue_name IS NOT NULL;

  -- Policies: one row per field, with the source rule of dashboard_settings_v1.
  WITH field AS (
    SELECT * FROM (VALUES
      -- A time zone name has no length check in the table, so it gets the label cut. A valid
      -- name is shorter and does not change.
      (1, 'maintenance', 'timezone', 'timezone',
        to_jsonb(workhorse.stats_export_text_internal_v1(v_maintenance.timezone, c_label_bytes)),
        to_jsonb(workhorse.stats_export_text_internal_v1(
          v_maintenance.application_timezone, c_label_bytes
        ))),
      (2, 'maintenance', 'partitionPreparationIntervalMs', 'partition_preparation_interval_ms',
        to_jsonb(v_maintenance.partition_preparation_interval_ms),
        to_jsonb(v_maintenance.application_partition_preparation_interval_ms)),
      (3, 'maintenance', 'terminalCleanupIntervalMs', 'terminal_cleanup_interval_ms',
        to_jsonb(v_maintenance.terminal_cleanup_interval_ms),
        to_jsonb(v_maintenance.application_terminal_cleanup_interval_ms)),
      (4, 'maintenance', 'historyRetentionLocalTime', 'history_retention_local_time',
        to_jsonb(to_char(v_maintenance.history_retention_local_time, 'HH24:MI')),
        to_jsonb(to_char(v_maintenance.application_history_retention_local_time, 'HH24:MI'))),
      (5, 'maintenance', 'statisticsRollupIntervalMs', 'statistics_rollup_interval_ms',
        to_jsonb(v_maintenance.statistics_rollup_interval_ms),
        to_jsonb(v_maintenance.application_statistics_rollup_interval_ms)),
      (6, 'maintenance', 'statisticsGroupLimit', 'statistics_group_limit',
        to_jsonb(v_maintenance.statistics_group_limit),
        to_jsonb(v_maintenance.application_statistics_group_limit)),
      (7, 'maintenance', 'statisticsRecomputeBuckets', 'statistics_recompute_buckets',
        to_jsonb(v_maintenance.statistics_recompute_buckets),
        to_jsonb(v_maintenance.application_statistics_recompute_buckets)),
      (8, 'retention', 'taskIdentityRetentionDays', 'task_identity_retention_days',
        to_jsonb(v_retention.task_identity_retention_days),
        to_jsonb(v_retention.application_task_identity_retention_days)),
      (9, 'retention', 'terminalOutcomeRetentionDays', 'terminal_outcome_retention_days',
        to_jsonb(v_retention.terminal_outcome_retention_days),
        to_jsonb(v_retention.application_terminal_outcome_retention_days)),
      (10, 'retention', 'taskEventRetentionDays', 'task_event_retention_days',
        to_jsonb(v_retention.task_event_retention_days),
        to_jsonb(v_retention.application_task_event_retention_days)),
      (11, 'retention', 'attemptHistoryRetentionDays', 'attempt_history_retention_days',
        to_jsonb(v_retention.attempt_history_retention_days),
        to_jsonb(v_retention.application_attempt_history_retention_days)),
      (12, 'retention', 'scheduleOccurrenceRetentionDays', 'schedule_occurrence_retention_days',
        to_jsonb(v_retention.schedule_occurrence_retention_days),
        to_jsonb(v_retention.application_schedule_occurrence_retention_days)),
      (13, 'retention', 'statisticsRetentionDays', 'statistics_retention_days',
        to_jsonb(v_retention.statistics_retention_days),
        to_jsonb(v_retention.application_statistics_retention_days)),
      (14, 'retention', 'terminalTaskPruneLimit', 'terminal_task_prune_limit',
        to_jsonb(v_retention.terminal_task_prune_limit),
        to_jsonb(v_retention.application_terminal_task_prune_limit)),
      (15, 'retention', 'historyPartitionsPerPass', 'history_partitions_per_pass',
        to_jsonb(v_retention.history_partitions_per_pass),
        to_jsonb(v_retention.application_history_partitions_per_pass)),
      (16, 'retention', 'defaultPartitionRowsPerPass', 'default_partition_rows_per_pass',
        to_jsonb(v_retention.default_partition_rows_per_pass),
        to_jsonb(v_retention.application_default_partition_rows_per_pass)),
      (17, 'retention', 'occurrenceRowsPerPass', 'occurrence_rows_per_pass',
        to_jsonb(v_retention.occurrence_rows_per_pass),
        to_jsonb(v_retention.application_occurrence_rows_per_pass)),
      (18, 'retention', 'statisticsRowsPerPass', 'statistics_rows_per_pass',
        to_jsonb(v_retention.statistics_rows_per_pass),
        to_jsonb(v_retention.application_statistics_rows_per_pass)),
      (19, 'queueHealth', 'promotionLagMs', 'promotion_lag_ms',
        to_jsonb(v_health.promotion_lag_ms), to_jsonb(v_health.application_promotion_lag_ms)),
      (20, 'queueHealth', 'rollupStalledLagMs', 'rollup_stalled_lag_ms',
        to_jsonb(v_health.rollup_stalled_lag_ms),
        to_jsonb(v_health.application_rollup_stalled_lag_ms)),
      (21, 'queueHealth', 'rowRetentionLagMs', 'row_retention_lag_ms',
        to_jsonb(v_health.row_retention_lag_ms),
        to_jsonb(v_health.application_row_retention_lag_ms)),
      (22, 'queueHealth', 'partitionRetentionLagMs', 'partition_retention_lag_ms',
        to_jsonb(v_health.partition_retention_lag_ms),
        to_jsonb(v_health.application_partition_retention_lag_ms)),
      (23, 'queueHealth', 'eligibleHistoryPartitions', 'eligible_history_partitions',
        to_jsonb(v_health.eligible_history_partitions),
        to_jsonb(v_health.application_eligible_history_partitions)),
      (24, 'queueHealth', 'terminalCleanupBacklogMs', 'terminal_cleanup_backlog_ms',
        to_jsonb(v_health.terminal_cleanup_backlog_ms),
        to_jsonb(v_health.application_terminal_cleanup_backlog_ms))
    ) field(position, policy, wire_name, column_name, value, application_value)
  ), sourced AS (
    SELECT field.*,
           CASE WHEN field.column_name = ANY(CASE field.policy
             WHEN 'maintenance' THEN v_maintenance.operator_overrides
             WHEN 'retention' THEN v_retention.operator_overrides
             ELSE v_health.operator_overrides END
           ) THEN 'operator' ELSE 'application' END AS source,
           CASE field.policy
             WHEN 'maintenance' THEN v_maintenance.operator_audit
             WHEN 'retention' THEN v_retention.operator_audit
           END -> field.column_name AS audit
      FROM field
  )
  SELECT jsonb_agg(jsonb_build_array(
           policy, wire_name, COALESCE(value, 'null'::jsonb), source,
           COALESCE(application_value, 'null'::jsonb),
           CASE WHEN audit->>'action' = CASE source WHEN 'operator' THEN 'override' ELSE 'revert' END
             THEN workhorse.dashboard_iso_v1((audit->>'changedAt')::timestamptz) END,
           CASE WHEN policy = 'queueHealth' THEN workhorse.dashboard_iso_v1(v_health.updated_at) END
         ) ORDER BY position)
    INTO v_policies
    FROM sourced;

  -- Column metadata of each table, in the order of the column fixture
  -- dashboard/v1/stats-export-v1.json.
  SELECT jsonb_object_agg(columns.table_name, columns.list)
    INTO v_columns
    FROM (
      SELECT spec.table_name, jsonb_agg(jsonb_build_object(
               'name', spec.name, 'type', spec.type, 'unit', spec.unit, 'grain', spec.grain,
               'nullable', spec.nullable
             ) ORDER BY spec.position) AS list
        FROM (VALUES
          ('pairs', 1, 'pairId', 'integer', 'none', 'none', false),
          ('pairs', 2, 'queue', 'text', 'none', 'none', true),
          ('pairs', 3, 'taskType', 'text', 'none', 'none', true),
          ('pairs', 4, 'pairKind', 'text', 'none', 'none', false),
          ('pairs', 5, 'queueId', 'integer', 'none', 'none', true),
          ('pairs', 6, 'taskTypeId', 'integer', 'none', 'none', true),
          ('stats', 1, 'bucketStart', 'timestamp', 'timestamp', 'none', false),
          ('stats', 2, 'pairId', 'integer', 'none', 'none', false),
          ('stats', 3, 'enqueued', 'integer', 'count', 'task', false),
          ('stats', 4, 'taskSucceeded', 'integer', 'count', 'task', false),
          ('stats', 5, 'taskFailed', 'integer', 'count', 'task', false),
          ('stats', 6, 'taskCanceled', 'integer', 'count', 'task', false),
          ('stats', 7, 'attempts', 'integer', 'count', 'attempt', false),
          ('stats', 8, 'attemptSucceeded', 'integer', 'count', 'attempt', false),
          ('stats', 9, 'attemptFailed', 'integer', 'count', 'attempt', false),
          ('stats', 10, 'attemptRetry', 'integer', 'count', 'attempt', false),
          ('stats', 11, 'attemptLeaseExpired', 'integer', 'count', 'attempt', false),
          ('stats', 12, 'attemptCanceled', 'integer', 'count', 'attempt', false),
          ('stats', 13, 'attemptDeadlineOrTimeout', 'integer', 'count', 'attempt', false),
          ('stats', 14, 'attemptDurationMeanMs', 'number', 'ms', 'attempt', true),
          ('stats', 15, 'retryRatio', 'number', 'ratio', 'attempt', true),
          ('stats', 16, 'waitP50Ms', 'number', 'ms', 'task', true),
          ('stats', 17, 'waitP95Ms', 'number', 'ms', 'task', true),
          ('stats', 18, 'waitP99Ms', 'number', 'ms', 'task', true),
          ('queues', 1, 'queueId', 'integer', 'none', 'none', false),
          ('queues', 2, 'queue', 'text', 'none', 'none', false),
          ('queues', 3, 'tier', 'text', 'none', 'none', false),
          ('queues', 4, 'tierInWindow', 'text', 'none', 'none', false),
          ('queues', 5, 'attemptCoverage', 'text', 'none', 'none', false),
          ('queues', 6, 'waitCoverage', 'text', 'none', 'none', false),
          ('queues', 7, 'paused', 'boolean', 'none', 'none', false),
          ('queues', 8, 'controlSource', 'text', 'none', 'none', false),
          ('queues', 9, 'controlUpdatedAt', 'timestamp', 'timestamp', 'none', true),
          ('queues', 10, 'recordAttempts', 'boolean', 'none', 'none', true),
          ('queues', 11, 'recordClaims', 'boolean', 'none', 'none', true),
          ('queues', 12, 'rateLimit', 'integer', 'count', 'task', true),
          ('queues', 13, 'rateIntervalMs', 'integer', 'ms', 'none', true),
          ('queues', 14, 'rateBurst', 'integer', 'count', 'task', true),
          ('queues', 15, 'perKeyLimit', 'integer', 'count', 'task', true),
          ('queues', 16, 'perKeyIntervalMs', 'integer', 'ms', 'none', true),
          ('queues', 17, 'perKeyBurst', 'integer', 'count', 'task', true),
          ('queues', 18, 'rateLimitSource', 'text', 'none', 'none', true),
          ('queues', 19, 'rateLimitUpdatedAt', 'timestamp', 'timestamp', 'none', true),
          ('queues', 20, 'availableTokens', 'number', 'count', 'task', true),
          ('queues', 21, 'maxActive', 'integer', 'count', 'task', true),
          ('queues', 22, 'maxActivePerKey', 'integer', 'count', 'task', true),
          ('queues', 23, 'concurrencySource', 'text', 'none', 'none', true),
          ('queues', 24, 'concurrencyUpdatedAt', 'timestamp', 'timestamp', 'none', true),
          ('queues', 25, 'liveWorkers', 'integer', 'count', 'none', false),
          ('queues', 26, 'liveWorkerSlots', 'integer', 'count', 'none', false),
          ('queues', 27, 'rateLimitNamespaceId', 'integer', 'none', 'none', true),
          ('queues', 28, 'concurrencyNamespaceId', 'integer', 'none', 'none', true),
          ('queues', 29, 'defaultRetryPolicy', 'json', 'none', 'none', true),
          ('queues', 30, 'defaultRetryPolicySource', 'text', 'none', 'none', true),
          ('queues', 31, 'defaultRetryPolicyUpdatedAt', 'timestamp', 'timestamp', 'none', true),
          ('backlog', 1, 'pairId', 'integer', 'none', 'none', false),
          ('backlog', 2, 'ready', 'integer', 'count', 'task', false),
          ('backlog', 3, 'scheduled', 'integer', 'count', 'task', false),
          ('backlog', 4, 'waiting', 'integer', 'count', 'task', false),
          ('backlog', 5, 'blocked', 'integer', 'count', 'task', false),
          ('backlog', 6, 'active', 'integer', 'count', 'task', false),
          ('backlog', 7, 'oldestReadyAgeMs', 'integer', 'ms', 'task', true),
          ('budgets', 1, 'budget', 'text', 'none', 'none', false),
          ('budgets', 2, 'maxActive', 'integer', 'count', 'task', true),
          ('budgets', 3, 'rateLimit', 'integer', 'count', 'task', true),
          ('budgets', 4, 'rateIntervalMs', 'integer', 'ms', 'none', true),
          ('budgets', 5, 'rateBurst', 'integer', 'count', 'task', true),
          ('budgets', 6, 'source', 'text', 'none', 'none', false),
          ('budgets', 7, 'updatedAt', 'timestamp', 'timestamp', 'none', false),
          ('budgets', 8, 'availableTokens', 'number', 'count', 'task', true),
          ('budgets', 9, 'activeNow', 'integer', 'count', 'task', true),
          ('budgets', 10, 'activeNowLowerBound', 'boolean', 'none', 'none', false),
          ('budgets', 11, 'statusAvailable', 'boolean', 'none', 'none', false),
          ('budgets', 12, 'budgetId', 'integer', 'none', 'none', false),
          ('budgets', 13, 'namespaceId', 'integer', 'none', 'none', false),
          ('policies', 1, 'policy', 'text', 'none', 'none', false),
          ('policies', 2, 'field', 'text', 'none', 'none', false),
          ('policies', 3, 'value', 'json', 'none', 'none', true),
          ('policies', 4, 'source', 'text', 'none', 'none', false),
          ('policies', 5, 'applicationValue', 'json', 'none', 'none', true),
          ('policies', 6, 'changedAt', 'timestamp', 'timestamp', 'none', true),
          ('policies', 7, 'rowUpdatedAt', 'timestamp', 'timestamp', 'none', true),
          ('taskSettings', 1, 'pairId', 'integer', 'none', 'none', false),
          ('taskSettings', 2, 'combination', 'text', 'none', 'none', false),
          ('taskSettings', 3, 'maxAttempts', 'integer', 'count', 'attempt', true),
          ('taskSettings', 4, 'retryPolicy', 'json', 'none', 'none', true),
          ('taskSettings', 5, 'executionTimeoutMs', 'integer', 'ms', 'attempt', true),
          ('taskSettings', 6, 'hasDeadline', 'boolean', 'none', 'task', true),
          ('taskSettings', 7, 'priority', 'integer', 'none', 'task', true),
          ('taskSettings', 8, 'budget', 'text', 'none', 'none', true),
          ('taskSettings', 9, 'tasks', 'integer', 'count', 'task', false),
          ('taskSettings', 10, 'source', 'text', 'none', 'none', false),
          ('taskSettings', 11, 'budgetId', 'integer', 'none', 'none', true),
          ('keySpread', 1, 'pairId', 'integer', 'none', 'none', false),
          ('keySpread', 2, 'tasks', 'integer', 'count', 'task', false),
          ('keySpread', 3, 'tasksWithoutKey', 'integer', 'count', 'task', false),
          ('keySpread', 4, 'distinctKeys', 'integer', 'count', 'none', false),
          ('keySpread', 5, 'topKeyShare', 'number', 'ratio', 'task', true),
          ('errorNames', 1, 'errorId', 'integer', 'none', 'none', false),
          ('errorNames', 2, 'errorKind', 'text', 'none', 'none', false),
          ('errorNames', 3, 'errorName', 'text', 'none', 'none', true),
          ('errors', 1, 'pairId', 'integer', 'none', 'none', false),
          ('errors', 2, 'errorId', 'integer', 'none', 'none', false),
          ('errors', 3, 'outcome', 'text', 'none', 'none', false),
          ('errors', 4, 'attempts', 'integer', 'count', 'attempt', false),
          ('errors', 5, 'firstAt', 'timestamp', 'timestamp', 'none', false),
          ('errors', 6, 'lastAt', 'timestamp', 'timestamp', 'none', false),
          ('errors', 7, 'message', 'text', 'none', 'none', true),
          ('errorsHourly', 1, 'hourStart', 'timestamp', 'timestamp', 'none', false),
          ('errorsHourly', 2, 'pairId', 'integer', 'none', 'none', false),
          ('errorsHourly', 3, 'errorId', 'integer', 'none', 'none', false),
          ('errorsHourly', 4, 'attempts', 'integer', 'count', 'attempt', false),
          ('workers', 1, 'worker', 'text', 'none', 'none', false),
          ('workers', 2, 'queueIds', 'integer[]', 'none', 'none', false),
          ('workers', 3, 'queuesTruncated', 'boolean', 'none', 'none', false),
          ('workers', 4, 'concurrency', 'integer', 'count', 'attempt', false),
          ('workers', 5, 'activeSlots', 'integer', 'count', 'attempt', false),
          ('workers', 6, 'draining', 'boolean', 'none', 'none', false),
          ('workers', 7, 'leaseMs', 'integer', 'ms', 'none', false),
          ('workers', 8, 'heartbeatMs', 'integer', 'ms', 'none', false),
          ('workers', 9, 'pollMs', 'integer', 'ms', 'none', false),
          ('workers', 10, 'lastSeenAt', 'timestamp', 'timestamp', 'none', false),
          ('workers', 11, 'reportSource', 'text', 'none', 'none', false),
          ('workers', 12, 'paused', 'boolean', 'none', 'none', false),
          ('workers', 13, 'pausedSource', 'text', 'none', 'none', false)
        ) spec(table_name, position, name, type, unit, grain, nullable)
       GROUP BY spec.table_name
    ) columns;

  -- Assembly. Pair identities get their export-local numbers, the size budget cuts rows in its
  -- fixed order, and the coverage follows the rows kept. Each row refers to its pair by one jsonb
  -- key [queue, pairKind, taskType], so every join to the pairs is a hash join on one column.
  WITH stat_in AS (
    SELECT (row->>'b')::timestamptz AS bucket,
           jsonb_build_array(row->>'q', row->>'k', row->>'t') AS key, row->'v' AS v
      FROM jsonb_array_elements(v_stats) row
  ), backlog_in AS (
    -- The live rows, already folded into one row for each export pair by the stats statement.
    SELECT jsonb_build_array(backlog.q, backlog.k, backlog.t) AS key,
           backlog.ready, backlog.scheduled, backlog.waiting, backlog.blocked, backlog.active,
           backlog.oldest
      FROM jsonb_to_recordset(v_backlog) AS backlog(
        q text, k text, t text, ready bigint, scheduled bigint, waiting bigint, blocked bigint,
        active bigint, oldest timestamptz
      )
  ), setting_in AS (
    SELECT jsonb_build_array(row->>'q', row->>'k', row->>'t') AS key, row->'v' AS v,
           row->>'bn' AS budget_name
      FROM jsonb_array_elements(v_settings) row
  ), spread_in AS (
    SELECT jsonb_build_array(row->>'q', row->>'k', row->>'t') AS key, row->'v' AS v
      FROM jsonb_array_elements(v_spread) row
  ), error_in AS (
    -- ROWS FROM reads each v_errors row with the message at the same place in v_error_messages.
    SELECT jsonb_build_array(row->>'q', row->>'k', row->>'t') AS key,
           (row->>'e')::bigint AS error_id, row->>'o' AS outcome,
           (row->>'a')::bigint AS attempts, (row->>'f')::timestamptz AS first_at,
           (row->>'l')::timestamptz AS last_at, message
      FROM ROWS FROM (
        jsonb_array_elements(v_errors), unnest(v_error_messages)
      ) AS error_row(row, message)
  ), hourly_in AS (
    SELECT (row->>'h')::timestamptz AS hour,
           jsonb_build_array(row->>'q', row->>'k', row->>'t') AS key,
           (row->>'e')::bigint AS error_id, (row->>'a')::bigint AS attempts
      FROM jsonb_array_elements(v_hourly) row
  ), pair_key AS (
    SELECT DISTINCT key FROM (
      SELECT key FROM stat_in
      UNION ALL SELECT key FROM backlog_in
      UNION ALL SELECT key FROM setting_in
      UNION ALL SELECT key FROM spread_in
      UNION ALL SELECT key FROM error_in
      UNION ALL SELECT key FROM hourly_in
    ) keys
  ), pair_label AS (
    SELECT key, key->>0 AS q, key->>1 AS k, key->>2 AS t FROM pair_key
  ), pair AS (
    SELECT pair_label.*,
           row_number() OVER (
             ORDER BY q COLLATE "C" NULLS LAST, k COLLATE "C", t COLLATE "C" NULLS FIRST
           ) AS id,
           (v_queue_ids ->> q)::bigint AS queue_id,
           CASE WHEN t IS NOT NULL THEN dense_rank() OVER (
             PARTITION BY t IS NULL ORDER BY t COLLATE "C"
           ) END AS type_id
      FROM pair_label
  ), budget_number AS (
    -- budgetId: export-local, in byte order of the key of the stored budget name, over the budgets
    -- and the taskSettings rows, before any cut. Two budgets that are equal after the label cut
    -- keep two ids.
    SELECT names.name, row_number() OVER (ORDER BY names.name COLLATE "C") AS id
      FROM (
        SELECT budget->>'n' AS name FROM jsonb_array_elements(v_budgets) budget
        UNION
        SELECT setting_in.budget_name FROM setting_in WHERE setting_in.budget_name IS NOT NULL
      ) names
  ), namespace_number AS (
    -- namespaceId: export-local, in byte order of the key of the stored namespace, over the budgets
    -- and the rate limit and concurrency policies of the kept queues, before any cut.
    SELECT names.name, row_number() OVER (ORDER BY names.name COLLATE "C") AS id
      FROM (
        SELECT budget->>'s' AS name FROM jsonb_array_elements(v_budgets) budget
        UNION
        SELECT queue->>'rn' FROM jsonb_array_elements(v_queues) queue WHERE queue->>'rn' IS NOT NULL
        UNION
        SELECT queue->>'cn' FROM jsonb_array_elements(v_queues) queue WHERE queue->>'cn' IS NOT NULL
      ) names
  ), queue_in AS (
    -- Each queue with its cells, the namespaceIds of its two policies, and its default retry policy.
    SELECT queue,
           (queue->'v') || jsonb_build_array(rate_ns.id, concurrency_ns.id) || (queue->'r') AS cells
      FROM jsonb_array_elements(v_queues) queue
      LEFT JOIN namespace_number rate_ns ON rate_ns.name = queue->>'rn'
      LEFT JOIN namespace_number concurrency_ns ON concurrency_ns.name = queue->>'cn'
  ), budget_out AS (
    SELECT (budget->'v') || jsonb_build_array(budget_ns.id, namespace_ns.id) AS cells,
           budget->>'n' AS name
      FROM jsonb_array_elements(v_budgets) budget
      JOIN budget_number budget_ns ON budget_ns.name = budget->>'n'
      JOIN namespace_number namespace_ns ON namespace_ns.name = budget->>'s'
  ), cut_unit AS (
    -- Each row that the size budget can cut, with its serialized size and its place in the cut
    -- order: error hours oldest first, stats buckets oldest first, errors with the fewest attempts
    -- first, then the other rows and the highest pairs of taskSettings and keySpread.
    SELECT 1 AS stage, extract(epoch FROM hourly_in.hour)::numeric AS unit,
           'errorsHourly' AS table_name,
           jsonb_build_array(
             workhorse.dashboard_iso_v1(hourly_in.hour), pair.id, hourly_in.error_id,
             hourly_in.attempts
           ) AS cells,
           hourly_in.hour AS at_time, pair.id AS pair_id
      FROM hourly_in
      JOIN pair ON pair.key = hourly_in.key
     UNION ALL
    SELECT 2, extract(epoch FROM stat_in.bucket)::numeric, 'stats',
           jsonb_build_array(workhorse.dashboard_iso_v1(stat_in.bucket), pair.id) || stat_in.v,
           stat_in.bucket, pair.id
      FROM stat_in
      JOIN pair ON pair.key = stat_in.key
     UNION ALL
    SELECT 3,
           error_in.attempts * 1000000000000 - pair.id * 1000000 - error_in.error_id, 'errors',
           jsonb_build_array(
             pair.id, error_in.error_id, error_in.outcome, error_in.attempts,
             workhorse.dashboard_iso_v1(error_in.first_at),
             workhorse.dashboard_iso_v1(error_in.last_at), error_in.message
           ),
           NULL, pair.id
      FROM error_in
      JOIN pair ON pair.key = error_in.key
     UNION ALL
    SELECT 4, CASE WHEN (setting_in.v->>0) = 'other' THEN 0 ELSE 1 END * 1000000000000
                - pair.id * 10 - 1,
           'taskSettings',
           jsonb_build_array(pair.id) || setting_in.v || jsonb_build_array(budget_number.id),
           NULL, pair.id
      FROM setting_in
      JOIN pair ON pair.key = setting_in.key
      LEFT JOIN budget_number ON budget_number.name = setting_in.budget_name
     UNION ALL
    SELECT 4, 1000000000000 - pair.id * 10, 'keySpread', jsonb_build_array(pair.id) || spread_in.v,
           NULL, pair.id
      FROM spread_in
      JOIN pair ON pair.key = spread_in.key
  ), cut_size AS (
    SELECT cut_unit.*, octet_length(cut_unit.cells::text) + 2 AS bytes
      FROM cut_unit
  ), unit_size AS (
    SELECT stage, unit, sum(bytes) AS bytes
      FROM cut_size
     GROUP BY stage, unit
  ), unit_through AS (
    SELECT stage, unit,
           sum(bytes) OVER (ORDER BY stage, unit ROWS UNBOUNDED PRECEDING) - bytes AS before
      FROM unit_size
  ), backlog_out AS (
    SELECT pair.id, jsonb_build_array(
             pair.id, backlog_in.ready, backlog_in.scheduled, backlog_in.waiting,
             backlog_in.blocked, backlog_in.active,
             CASE WHEN NOT v_live_hit AND backlog_in.oldest IS NOT NULL
               THEN GREATEST(0, round(extract(epoch FROM v_now - backlog_in.oldest) * 1000))::bigint
             END
           ) AS cells
      FROM backlog_in
      JOIN pair ON pair.key = backlog_in.key
  ), pair_cells AS (
    SELECT pair.id, jsonb_build_array(
             pair.id,
             workhorse.stats_export_text_internal_v1(pair.q, c_label_bytes),
             workhorse.stats_export_text_internal_v1(pair.t, c_label_bytes),
             pair.k, pair.queue_id, pair.type_id
           ) AS cells
      FROM pair
  ), fixed_size AS (
    -- The size of everything that the budget never cuts, as jsonb writes it, which is larger than
    -- the compact form. A worker row holds at most 32 queue ids. The pairs and errorNames rows that
    -- no kept row refers to are counted too, although the function drops them later. A queue row
    -- counts 30 more bytes: its three coverage cells are null here and at most "unknown",
    -- "mayUndercount" and "missesLongDelays" at the end.
    SELECT c_size_reserve
           + COALESCE((SELECT sum(octet_length(cells::text) + 2 + 30) FROM queue_in), 0)
           + COALESCE((SELECT sum(octet_length(cells::text) + 2) FROM budget_out), 0)
           + octet_length(v_policies::text)
           + v_worker_rows * (c_worker_queues * 12 + 256)
           + octet_length(v_columns::text)
           + COALESCE((SELECT sum(octet_length(cells::text) + 2) FROM pair_cells), 0)
           + octet_length(v_error_names::text)
           + COALESCE((SELECT sum(octet_length(cells::text) + 2) FROM backlog_out), 0) AS bytes
  ), overflow AS (
    SELECT GREATEST(
             0,
             (SELECT bytes FROM fixed_size) + COALESCE((SELECT sum(bytes) FROM unit_size), 0)
               - c_budget_bytes
           ) AS bytes
  ), kept AS (
    SELECT cut_size.*,
           unit_through.before < (SELECT bytes FROM overflow) AS removed
      FROM cut_size
      JOIN unit_through ON unit_through.stage = cut_size.stage
       AND unit_through.unit = cut_size.unit
  ), truncated AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
             'table', table_name, 'rowsRemoved', removed_rows, 'stage', 'sql'
           ) ORDER BY min_stage, table_name), '[]'::jsonb) AS list
      FROM (
        SELECT table_name, min(stage) AS min_stage, count(*) AS removed_rows
          FROM kept WHERE removed GROUP BY table_name
      ) cuts
  ), kept_rows AS (
    SELECT * FROM kept WHERE NOT removed
  ), used_pair AS (
    SELECT DISTINCT pair_id FROM (
      SELECT pair_id FROM kept_rows
      UNION ALL SELECT id FROM backlog_out
    ) refs
  ), used_error AS (
    SELECT DISTINCT error_id FROM (
      SELECT (cells->>2)::bigint AS error_id FROM kept_rows WHERE table_name = 'errorsHourly'
      UNION ALL SELECT (cells->>1)::bigint FROM kept_rows WHERE table_name = 'errors'
    ) refs
  ), stats_cut AS (
    SELECT GREATEST(
             v_stat_cut,
             (SELECT max(at_time) FROM kept WHERE removed AND table_name = 'stats')
           ) AS bucket,
           v_stat_hit OR EXISTS (SELECT 1 FROM kept WHERE removed AND table_name = 'stats')
             AS any_cut,
           EXISTS (SELECT 1 FROM kept_rows WHERE table_name = 'stats') AS any_kept
  ), stats_window AS (
    SELECT CASE
             WHEN v_cutoff IS NOT NULL AND v_cutoff >= v_to THEN v_to
             ELSE LEAST(v_to, GREATEST(v_read_from, (SELECT bucket FROM stats_cut) + v_step))
           END AS from_at
  ), hours_window AS (
    SELECT LEAST(v_hour_to, GREATEST(
             v_hour_from,
             (SELECT max(at_time) FROM kept WHERE removed AND table_name = 'errorsHourly')
               + interval '1 hour'
           )) AS from_at
  ), table_rows AS (
    SELECT table_name, jsonb_agg(cells ORDER BY
             CASE table_name WHEN 'stats' THEN (cells->>0) ELSE NULL END,
             CASE table_name WHEN 'errorsHourly' THEN (cells->>0) ELSE NULL END,
             (cells->>CASE table_name WHEN 'stats' THEN 1 WHEN 'errorsHourly' THEN 1 ELSE 0 END)::bigint,
             CASE table_name WHEN 'errorsHourly' THEN (cells->>2)::bigint
                             WHEN 'errors' THEN (cells->>1)::bigint END,
             CASE table_name WHEN 'errors' THEN cells->>2 END COLLATE "C",
             CASE table_name WHEN 'taskSettings' THEN
               CASE cells->>1 WHEN 'top' THEN 0 ELSE 1 END END,
             CASE table_name WHEN 'taskSettings' THEN -(cells->>8)::bigint END,
             cells::text COLLATE "C"
           ) AS rows
      FROM kept_rows
     GROUP BY table_name
  ), queue_out AS (
    SELECT jsonb_agg(
             jsonb_set(jsonb_set(jsonb_set(cells, '{3}', to_jsonb(tier_in_window)),
               '{4}', to_jsonb(CASE tier_in_window
                 WHEN 'full' THEN 'complete' WHEN 'fast' THEN 'mayUndercount' ELSE 'unknown' END)),
               '{5}', to_jsonb(CASE tier_in_window
                 WHEN 'full' THEN 'missesLongDelays' WHEN 'fast' THEN 'mayUndercount'
                 ELSE 'unknown' END))
             ORDER BY (queue->>'id')::integer
           ) AS rows
      FROM (
        SELECT queue, cells,
               CASE
                 WHEN queue->>'controlAt' IS NULL THEN queue->>'tier'
                 WHEN (queue->>'controlAt')::timestamptz < (SELECT from_at FROM stats_window)
                   THEN queue->>'tier'
                 ELSE 'unknown'
               END AS tier_in_window
          FROM queue_in
      ) evaluated
  ), worker_live AS (
    -- The live workers, with the live rule and the order of the worker count above. This statement
    -- and the count use the same snapshot, so the rows are the counted rows. The first c_workers
    -- are the workers table.
    SELECT worker.queue_names, worker.concurrency, worker.active_slots, worker.draining,
           worker.lease_ms, worker.heartbeat_ms, worker.poll_ms, worker.last_heartbeat_at,
           worker.paused,
           row_number() OVER (
             ORDER BY worker.last_heartbeat_at DESC, worker.worker_id COLLATE "C"
           ) AS position
      FROM workhorse.worker_registry worker
     WHERE worker.last_heartbeat_at >= v_now - GREATEST(
             interval '30 seconds',
             worker.registry_interval_ms::bigint * 3 * interval '1 millisecond'
           )
  ), worker_queue AS (
    -- The first c_worker_queues queue names of each kept worker, in the stored array order, with
    -- the queueId of each kept queue, found by the label key of the name. WITH ORDINALITY counts
    -- from 1 for every array, also for an array with a lower bound that is not 1. The names stay
    -- text rows: only the queue ids go into the jsonb rows.
    SELECT worker.position, names.position AS queue_position,
           (v_queue_ids ->> workhorse.stats_export_label_key_internal_v1(names.name))::bigint
             AS queue_id
      FROM worker_live worker
     CROSS JOIN LATERAL unnest(worker.queue_names) WITH ORDINALITY names(name, position)
     WHERE worker.position <= c_workers
       AND names.position <= c_worker_queues
  ), worker_out AS (
    -- queueIds holds the kept queues among the first c_worker_queues of the worker. queuesTruncated
    -- is true when the worker has more than c_worker_queues queues or when the queue cap dropped one
    -- of the first c_worker_queues.
    SELECT jsonb_agg(jsonb_build_array(
             'w' || worker.position,
             COALESCE(ids.list, '[]'::jsonb),
             cardinality(worker.queue_names) > c_worker_queues OR COALESCE(ids.missing, false),
             worker.concurrency, worker.active_slots, worker.draining,
             worker.lease_ms, worker.heartbeat_ms, worker.poll_ms,
             workhorse.dashboard_iso_v1(worker.last_heartbeat_at),
             'worker-report', worker.paused, 'operator'
           ) ORDER BY worker.position) AS rows
      FROM worker_live worker
      LEFT JOIN (
        SELECT worker_queue.position,
               jsonb_agg(worker_queue.queue_id ORDER BY worker_queue.queue_position)
                 FILTER (WHERE worker_queue.queue_id IS NOT NULL) AS list,
               bool_or(worker_queue.queue_id IS NULL) AS missing
          FROM worker_queue
         GROUP BY worker_queue.position
      ) ids ON ids.position = worker.position
     WHERE worker.position <= c_workers
  ), pair_out AS (
    SELECT jsonb_agg(pair_cells.cells ORDER BY pair_cells.id) AS rows
      FROM pair_cells
     WHERE pair_cells.id IN (SELECT pair_id FROM used_pair)
  ), error_name_out AS (
    SELECT jsonb_agg(name_row ORDER BY (name_row->>0)::bigint) AS rows
      FROM jsonb_array_elements(v_error_names) name_row
     WHERE (name_row->>0)::bigint IN (SELECT error_id FROM used_error)
  ), table_doc AS (
    SELECT name, jsonb_build_object(
             'columns', v_columns->name,
             'rows', COALESCE(rows, '[]'::jsonb)
           ) AS doc
      FROM (
        SELECT 'pairs' AS name, (SELECT rows FROM pair_out) AS rows
        UNION ALL SELECT 'stats', (SELECT rows FROM table_rows WHERE table_name = 'stats')
        UNION ALL SELECT 'queues', (SELECT rows FROM queue_out)
        UNION ALL SELECT 'backlog', (SELECT jsonb_agg(cells ORDER BY id) FROM backlog_out)
        UNION ALL SELECT 'budgets',
          (SELECT jsonb_agg(cells ORDER BY name COLLATE "C") FROM budget_out)
        UNION ALL SELECT 'policies', v_policies
        UNION ALL SELECT 'taskSettings', (SELECT rows FROM table_rows WHERE table_name = 'taskSettings')
        UNION ALL SELECT 'keySpread', (SELECT rows FROM table_rows WHERE table_name = 'keySpread')
        UNION ALL SELECT 'errorNames', (SELECT rows FROM error_name_out)
        UNION ALL SELECT 'errors', (SELECT rows FROM table_rows WHERE table_name = 'errors')
        UNION ALL SELECT 'errorsHourly', (SELECT rows FROM table_rows WHERE table_name = 'errorsHourly')
        UNION ALL SELECT 'workers', (SELECT rows FROM worker_out)
      ) tables
  ), limits AS (
    SELECT * FROM (VALUES
      ('pairs', false), ('stats', v_stat_hit), ('queues', v_queue_dropped OR v_setting_hit),
      ('backlog', v_live_hit), ('budgets', v_budget_hit), ('policies', false),
      ('taskSettings', v_task_hit), ('keySpread', v_task_hit), ('errorNames', v_attempt_hit OR v_error_cap_hit),
      ('errors', v_attempt_hit), ('errorsHourly', v_attempt_hit), ('workers', v_worker_hit)
    ) limit_row(name, hit)
  )
  SELECT jsonb_build_object(
           'exportVersion', 1,
           'generatedAt', workhorse.dashboard_iso_v1(v_now),
           'schemaVersion', v_schema_version,
           'request', jsonb_build_object(
             'windowDays', v_window_days, 'grain', v_grain, 'pairLimit', v_pair_limit,
             'includeErrorMessages', v_messages
           ),
           'coverage', jsonb_build_object(
             'inputClamped', v_clamped,
             'rollup', jsonb_build_object(
               'enabled', v_maintenance.statistics_rollup_interval_ms <> 0,
               'minuteWatermark', workhorse.dashboard_iso_v1(v_state.rolled_up_through),
               'minuteLagMs', GREATEST(0, round(
                 extract(epoch FROM v_now - v_state.rolled_up_through) * 1000
               ))::bigint,
               'tierWatermark', workhorse.dashboard_iso_v1(v_to),
               'tierLagMs', GREATEST(0, round(extract(epoch FROM v_now - v_to) * 1000))::bigint
             ),
             'stats', jsonb_build_object(
               'from', workhorse.dashboard_iso_v1((SELECT from_at FROM stats_window)),
               'to', workhorse.dashboard_iso_v1(v_to),
               'requestedFrom', workhorse.dashboard_iso_v1(v_requested_from),
               'retentionCutoff', workhorse.dashboard_iso_v1(v_cutoff),
               'earliestBucket', workhorse.dashboard_iso_v1(v_earliest),
               -- cutBySize when no stats row is left and a cut removed a row: the row limit, the
               -- output row limit, or the size budget. A populated bucket that a cut removed before
               -- an idle tail gives cutBySize, not noRows.
               'emptyReason', CASE
                 WHEN v_cutoff IS NOT NULL AND v_cutoff >= v_to THEN 'rollupBehindRetention'
                 WHEN (SELECT from_at FROM stats_window) >= v_to THEN 'cutBySize'
                 WHEN NOT (SELECT any_kept FROM stats_cut) AND (SELECT any_cut FROM stats_cut)
                   THEN 'cutBySize'
                 WHEN NOT (SELECT any_kept FROM stats_cut) THEN 'noRows'
               END,
               'sourceRowsRead', v_stat_read,
               'limitHit', v_stat_hit,
               'namedPairs', v_named_pairs,
               'namedPairsExported', LEAST(v_named_pairs, v_pair_limit)
             ),
             'observed', jsonb_build_object(
               'from', workhorse.dashboard_iso_v1(v_obs_from),
               'to', workhorse.dashboard_iso_v1(v_now),
               'taskRowsRead', v_task_read,
               'taskLimitHit', v_task_hit,
               'taskRowsOldest', workhorse.dashboard_iso_v1(v_task_oldest),
               'attemptRowsRead', v_attempt_read,
               'attemptLimitHit', v_attempt_hit,
               'attemptRowsOldest', workhorse.dashboard_iso_v1(v_attempt_oldest),
               'errorHours', jsonb_build_object(
                 'from', workhorse.dashboard_iso_v1((SELECT from_at FROM hours_window)),
                 'to', workhorse.dashboard_iso_v1(v_hour_to)
               )
             ),
             'snapshot', jsonb_build_object(
               'at', workhorse.dashboard_iso_v1(v_now),
               'liveRowsRead', v_live_read,
               'liveLimitHit', v_live_hit
             ),
             'size', jsonb_build_object(
               'bytes', 0,
               'budgetBytes', c_budget_bytes,
               'truncated', (SELECT list FROM truncated)
             ),
             'tables', (
               SELECT jsonb_object_agg(table_doc.name, jsonb_build_object(
                        'rows', jsonb_array_length(table_doc.doc->'rows'),
                        'limitHit', limits.hit
                      ))
                 FROM table_doc JOIN limits ON limits.name = table_doc.name
             )
           ),
           'tables', (SELECT jsonb_object_agg(name, doc) FROM table_doc)
         )
    INTO v_result;

  -- The exact size of the document as jsonb writes it, the count included. The count replaces the
  -- one digit of 0, so the size is the size with 0, less one, plus the digits of the size. Two
  -- steps reach the fixed point. jsonb adds a space after each colon and comma, so the compact form
  -- that serializeExport writes is smaller.
  v_size_text := octet_length(v_result::text);
  v_size := v_size_text - 1 + length((v_size_text - 1 + length(v_size_text::text))::text);
  v_size := v_size_text - 1 + length(v_size::text);
  RETURN jsonb_set(v_result, '{coverage,size,bytes}', to_jsonb(v_size));
END;
$$;
