-- workhorse-migration: {"kind":"additive"}

-- ADR 0109. Claim admission, charges, signatures and result columns stay the same.
-- The claim event and task detail add optional data for tasks that name a budget.
-- The task view keeps its columns in order and adds the budget name and cost at the end.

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
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
AS $$
DECLARE
  v_claimed integer;
  v_policy workhorse.concurrency_policy%ROWTYPE;
  v_rate_policy workhorse.rate_limit_policy%ROWTYPE;
  v_budget_name text;
  v_budget_names text[] := '{}';
  v_waiting_budgets text[] := '{}';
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
  v_head integer := CASE WHEN p_task_types IS NULL THEN 100 ELSE 1000 END;
  v_scanned integer;
  v_sample text[];
BEGIN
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
      -- of them among the first 1,000 ready rows.
      IF p_task_types IS NULL THEN
        v_sample := ARRAY(
          SELECT DISTINCT sample.budget_name
            FROM (
              SELECT runtime.budget_name
                FROM workhorse.task_runtime runtime
               WHERE runtime.state = 'ready' AND runtime.queue_name = p_queue_name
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
                FROM (
                  SELECT runtime.budget_name, runtime.priority, runtime.sequence, runtime.task_id,
                         task.task_type
                    FROM workhorse.task_runtime runtime
                    JOIN workhorse.task task ON task.id = runtime.task_id
                   WHERE runtime.state = 'ready' AND runtime.queue_name = p_queue_name
                   ORDER BY runtime.priority DESC, runtime.sequence, runtime.task_id
                   LIMIT 1000
                ) head
               WHERE head.task_type = ANY (p_task_types)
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
    IF v_direct AND p_task_types IS NULL THEN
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
      -- The direct round with a filter. It reads the first 1,000 ready rows without a lock, also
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
                FROM (
                  SELECT ready.task_id, ready.priority, ready.sequence, ready.deadline_at,
                         ready.execution_used_ms, task.task_type, task.execution_timeout_ms
                    FROM workhorse.task_runtime ready
                    JOIN workhorse.task task ON task.id = ready.task_id
                   WHERE ready.state = 'ready' AND ready.queue_name = p_queue_name
                     AND NOT EXISTS (
                       SELECT 1 FROM workhorse.queue_control control
                        WHERE control.queue_name = p_queue_name AND control.paused
                     )
                   ORDER BY ready.priority DESC, ready.sequence, ready.task_id
                   LIMIT 1000
                ) head
                JOIN workhorse.task_runtime runtime ON runtime.task_id = head.task_id
               WHERE head.task_type = ANY (p_task_types)
                 AND (head.deadline_at IS NULL OR head.deadline_at > v_now)
                 AND (head.execution_timeout_ms IS NULL
                   OR head.execution_used_ms < head.execution_timeout_ms)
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
        SELECT runtime.task_id, runtime.concurrency_key, runtime.budget_name, runtime.budget_cost,
               runtime.priority,
               runtime.sequence, task.task_type, runtime.deadline_at, runtime.execution_used_ms,
               task.execution_timeout_ms
          FROM workhorse.task_runtime runtime
          JOIN workhorse.task task ON task.id = runtime.task_id
         WHERE runtime.state = 'ready' AND runtime.queue_name = p_queue_name
           AND (p_task_types IS NOT NULL OR (
             (runtime.deadline_at IS NULL OR runtime.deadline_at > v_now)
             AND (task.execution_timeout_ms IS NULL
               OR runtime.execution_used_ms < task.execution_timeout_ms)
           ))
           AND NOT EXISTS (
             SELECT 1 FROM workhorse.queue_control control
              WHERE control.queue_name = p_queue_name AND control.paused
           )
         ORDER BY runtime.priority DESC, runtime.sequence, runtime.task_id
         LIMIT v_head
      ), ready_window AS MATERIALIZED (
        SELECT head.task_id, head.concurrency_key, head.budget_name, head.budget_cost,
               head.priority, head.sequence
          FROM ready_head head
         WHERE p_task_types IS NULL OR (
           head.task_type = ANY (p_task_types)
           AND (head.deadline_at IS NULL OR head.deadline_at > v_now)
           AND (head.execution_timeout_ms IS NULL
             OR head.execution_used_ms < head.execution_timeout_ms)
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
         SET state = 'active', fence_token = v_fences[array_position(v_picked, runtime.task_id)],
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

CREATE OR REPLACE VIEW workhorse.dashboard_task_v1 AS
  SELECT id, queue_name, task_type, concurrency_key,
         workhorse.redact_top_level_keys_v1(payload, payload_redact_keys) AS payload,
         payload_redact_keys,
         result_redact_keys, tags, max_attempts, retry_policy, deadline_at, execution_timeout_ms,
         created_at, priority, budget_name, budget_cost FROM workhorse.task;

CREATE OR REPLACE FUNCTION workhorse.dashboard_budget_at_capacity_v1(
  p_budget_name text,
  p_max_active integer,
  p_now timestamptz
) RETURNS boolean
LANGUAGE sql
STABLE STRICT
SECURITY INVOKER
SET enable_sort = off
AS $$
  SELECT CASE WHEN count(*) FILTER (WHERE lease.expires_at > p_now) >= p_max_active THEN true
              WHEN count(*) < 101 THEN false END
    FROM (
      SELECT active.expires_at
        FROM workhorse.task_runtime active
       WHERE active.state = 'active' AND active.budget_name = p_budget_name
       ORDER BY active.budget_name, active.task_id LIMIT 101
    ) lease;
$$;

CREATE OR REPLACE FUNCTION workhorse.dashboard_task_detail_v1(p_input jsonb)
RETURNS jsonb
LANGUAGE sql
SET jit = off
AS $$
  WITH parameters AS (
    SELECT (p_input->>'id')::uuid AS task_id,
           COALESCE((p_input->>'canSignal')::boolean, false) AS can_signal,
           COALESCE((p_input->>'redactErrorStacks')::boolean, false) AS redact
  ), task AS (
    SELECT j.id, j.queue_name AS queue, j.task_type AS type, j.priority, j.payload,
           j.max_attempts, j.retry_policy, j.deadline_at, j.execution_timeout_ms,
           j.concurrency_key, j.created_at, j.tags,
           j.budget_name, COALESCE(j.budget_cost, 1) AS budget_cost,
           runtime.state AS runtime_state, runtime.current_attempt AS runtime_attempt,
           runtime.run_at, runtime.ready_at, runtime.worker_id,
           runtime.fence_token::text AS fence_token, runtime.acquired_at,
           runtime.heartbeat_at, runtime.expires_at, runtime.wait_name,
           runtime.attempt_started_at, runtime.attempt_timeout_at,
           runtime.cancel_requested_at, runtime.cancel_requested_by, runtime.cancel_reason,
           runtime.error AS runtime_error,
           outcome.state AS outcome_state, outcome.current_attempt AS outcome_attempt,
           outcome.finished_at, workhorse.dashboard_task_result_v1(j.id) AS result,
           outcome.error AS outcome_error,
           progress.progress_value, progress.revision::text AS progress_revision,
           progress.attempt AS progress_attempt,
           progress.fence_token::text AS progress_fence_token,
           progress.worker_id AS progress_worker_id,
           progress.created_at AS progress_created_at,
           progress.updated_at AS progress_updated_at,
           signal_wait.deadline_at AS signal_wait_deadline_at,
           CASE WHEN permit.task_id IS NOT NULL THEN jsonb_build_object('checkpointPermit',
             jsonb_build_object('name', permit.checkpoint_name, 'budget', permit.budget_name,
               'cost', permit.cost, 'denialCount', permit.denial_count,
               'wakeAt', workhorse.dashboard_iso_v1(permit.wake_at))) ELSE '{}'::jsonb END AS permit_detail
      FROM parameters
      JOIN workhorse.dashboard_task_v1 j ON j.id = parameters.task_id
      LEFT JOIN workhorse.dashboard_task_runtime_v1 runtime ON runtime.task_id = j.id
      LEFT JOIN workhorse.dashboard_checkpoint_permit_v1 permit ON permit.task_id = j.id
      LEFT JOIN workhorse.dashboard_task_outcome_v1 outcome ON outcome.task_id = j.id
      LEFT JOIN workhorse.dashboard_task_progress_v1 progress ON progress.task_id = j.id
      LEFT JOIN workhorse.dashboard_signal_wait_v1 signal_wait
        ON signal_wait.task_id = j.id AND signal_wait.signal_name = runtime.wait_name
     LIMIT 1
  ), current_budget AS (
    SELECT jsonb_build_object(
      'defined', budget.budget_name IS NOT NULL,
      'rateLimit', budget.rate_limit, 'rateIntervalMs', budget.rate_interval_ms,
      'burst', budget.rate_burst, 'availableTokens', floor(balance.tokens),
      'cooldownUntil', CASE WHEN bucket.tokens = 0 AND bucket.refilled_at > observed.now
        THEN workhorse.dashboard_iso_v1(bucket.refilled_at) END,
      'tokensReadyAt', CASE WHEN balance.tokens < task.budget_cost
          AND task.budget_cost <= budget.rate_burst THEN
        workhorse.dashboard_iso_v1(GREATEST(observed.now, bucket.refilled_at) + make_interval(
          secs => ceil((task.budget_cost - balance.tokens) * budget.rate_interval_ms
                       / budget.rate_limit)::double precision / 1000
        )) END,
      'maxActive', budget.max_active,
      'atCapacity', workhorse.dashboard_budget_at_capacity_v1(
        budget.budget_name, budget.max_active, observed.now)
    ) AS value
      FROM task CROSS JOIN (SELECT clock_timestamp() AS now) observed
      LEFT JOIN workhorse.budget budget ON budget.budget_name = task.budget_name
      LEFT JOIN workhorse.budget_bucket bucket
        ON budget.rate_limit IS NOT NULL AND bucket.budget_name = budget.budget_name
      CROSS JOIN LATERAL (
        SELECT CASE WHEN budget.rate_limit IS NOT NULL THEN LEAST(
          budget.rate_burst::numeric,
          bucket.tokens + GREATEST(0::numeric, extract(epoch FROM observed.now - bucket.refilled_at)
            * 1000) * budget.rate_limit / budget.rate_interval_ms
        ) END AS tokens
      ) balance
     WHERE task.budget_name IS NOT NULL AND task.runtime_state = 'ready'
  ), task_values AS (
    -- The payload and the result are measured once here, because both the outcome and the document
    -- below decide on the same two sizes and re-measuring a megabyte twice is the cost this bound
    -- exists to avoid. A task with neither measures zero, which reads as present and empty.
    SELECT COALESCE(octet_length(task.payload::text), 0) AS payload_bytes,
           COALESCE(octet_length(task.result::text), 0) AS result_bytes,
           workhorse.dashboard_inline_value_bytes_v1() AS inline_bytes
      FROM task
  ), identity AS (
    SELECT jsonb_build_object(
      'id', task.id::text, 'queue', task.queue, 'type', task.type, 'priority', task.priority,
      'state', COALESCE(task.outcome_state, task.runtime_state, 'unknown'),
      'createdAt', workhorse.dashboard_iso_v1(task.created_at),
      'retryPolicy', task.retry_policy, 'maxAttempts', task.max_attempts,
      'deadlineAt', workhorse.dashboard_iso_v1(task.deadline_at),
      'executionTimeoutMs', task.execution_timeout_ms,
      'concurrencyKey', task.concurrency_key,
      'prerequisiteTaskId', CASE WHEN count(dependency.*) = 1
        THEN (array_agg(dependency.prerequisite_task_id))[1]::text END,
      'prerequisiteTaskIds', COALESCE(jsonb_agg(dependency.prerequisite_task_id::text
        ORDER BY dependency.prerequisite_task_id)
        FILTER (WHERE dependency.prerequisite_task_id IS NOT NULL), '[]'::jsonb),
      'dependencyPolicy', CASE WHEN count(dependency.*) > 0 THEN jsonb_build_object(
        'onSuccess', min(dependency.on_success),
        'onFailure', min(dependency.on_failure),
        'onCancellation', min(dependency.on_cancellation)) END,
      'dependencyReleasedAt', CASE WHEN bool_and(dependency.released_at IS NOT NULL)
        THEN workhorse.dashboard_iso_v1(max(dependency.released_at)) END,
      'blockedReason', CASE WHEN task.runtime_state = 'blocked' AND count(dependency.*) > 0
        THEN 'prerequisite_pending' END
    ) AS value
      FROM task
      LEFT JOIN workhorse.dashboard_task_dependency_v1 dependency
        ON dependency.dependent_task_id = task.id
     GROUP BY task.id, task.queue, task.type, task.priority, task.outcome_state, task.runtime_state,
              task.created_at, task.retry_policy, task.max_attempts, task.deadline_at,
              task.execution_timeout_ms, task.concurrency_key
  ), dependency_lineage AS (
    SELECT jsonb_build_object(
      'records', COALESCE(jsonb_agg(jsonb_build_object(
        'dependentTaskId', dependent_task_id::text,
        'prerequisiteTaskId', prerequisite_task_id::text,
        'onSuccess', on_success, 'onFailure', on_failure,
        'onCancellation', on_cancellation,
        'createdAt', workhorse.dashboard_iso_v1(created_at),
        'releasedAt', workhorse.dashboard_iso_v1(released_at), 'resolution', resolution
      ) ORDER BY dependent_task_id, prerequisite_task_id) FILTER (WHERE ordinal <= 100),
        '[]'::jsonb),
      'truncated', count(*) > 100
    ) AS value
      FROM (
        SELECT dependency.*, row_number() OVER (
          ORDER BY dependent_task_id, prerequisite_task_id) AS ordinal
          FROM parameters
          JOIN workhorse.dashboard_task_dependency_v1 dependency
            ON dependency.dependent_task_id = parameters.task_id
            OR dependency.prerequisite_task_id = parameters.task_id
         ORDER BY dependent_task_id, prerequisite_task_id LIMIT 101
      ) bounded
  ), child_lineage AS (
    SELECT jsonb_build_object(
      'records', COALESCE(jsonb_agg(jsonb_build_object(
        'parentTaskId', parent_task_id::text, 'childTaskId', child_task_id::text,
        'name', child_name, 'type', child_type,
        'createdAt', workhorse.dashboard_iso_v1(created_at),
        'joinedAt', workhorse.dashboard_iso_v1(joined_at),
        'outcomeState', outcome_state,
        'error', workhorse.dashboard_error_without_stack_v1(outcome_error, redact)
      ) ORDER BY created_at, parent_task_id, child_task_id) FILTER (WHERE ordinal <= 101),
        '[]'::jsonb),
      'truncated', count(*) > 101
    ) AS value
      FROM (
        SELECT edge.*, child.task_type AS child_type, outcome.state AS outcome_state,
               outcome.error AS outcome_error, parameters.redact,
               row_number() OVER (ORDER BY edge.created_at, edge.parent_task_id,
                                            edge.child_task_id) AS ordinal
          FROM parameters
          JOIN workhorse.dashboard_task_child_v1 edge
            ON edge.parent_task_id = parameters.task_id OR edge.child_task_id = parameters.task_id
          JOIN workhorse.dashboard_task_v1 child ON child.id = edge.child_task_id
          LEFT JOIN workhorse.dashboard_task_outcome_v1 outcome ON outcome.task_id = edge.child_task_id
         ORDER BY edge.created_at, edge.parent_task_id, edge.child_task_id LIMIT 102
      ) bounded
  ), redrive_lineage AS (
    SELECT jsonb_build_object(
      'records', COALESCE(jsonb_agg(jsonb_build_object(
        'sourceTaskId', source_task_id::text, 'targetTaskId', target_task_id::text,
        'requestedBy', requested_by, 'reason', reason,
        'requestIdPreview', request_id_preview, 'requestIdDigest', request_id_digest,
        'requestIdLength', request_id_length, 'sourceState', source_state,
        'targetInitialState', target_initial_state,
        'requestedAt', workhorse.dashboard_iso_v1(requested_at)
      ) ORDER BY ordinal) FILTER (WHERE ordinal <= 100), '[]'::jsonb),
      'truncated', count(*) > 100
    ) AS value
      FROM (
        SELECT lineage.*
          FROM parameters
          CROSS JOIN LATERAL workhorse.redrive_lineage_v1(parameters.task_id, 101)
            WITH ORDINALITY AS lineage(
              source_task_id, target_task_id, requested_by, reason, request_id_preview,
              request_id_digest, request_id_length, source_state, target_initial_state,
              requested_at, ordinal
            )
      ) bounded
  ), concurrency_policy AS (
    SELECT CASE WHEN policy.queue_name IS NULL THEN NULL ELSE jsonb_build_object(
      'namespace', policy.namespace, 'maxActive', policy.max_active,
      'utilizationKnown', measured.value IS NOT NULL,
      'active', COALESCE((measured.value->>'active')::integer, 0),
      'available', COALESCE(GREATEST(0, policy.max_active -
        (measured.value->>'active')::integer), 0),
      'blockedReady', COALESCE((measured.value->>'blocked_ready')::integer, 0),
      'maxActivePerKey', policy.max_active_per_key,
      'saturatedKeys', COALESCE((measured.value->>'saturated_keys')::integer, 0),
      'highestKeyActive', COALESCE((measured.value->>'highest_key_active')::integer, 0)
    ) END AS value
      FROM task
      LEFT JOIN workhorse.dashboard_concurrency_policy_v1 policy
        ON policy.queue_name = task.queue
      LEFT JOIN LATERAL (
        SELECT item AS value
          FROM jsonb_array_elements(CASE WHEN task.runtime_state IS NULL THEN '[]'::jsonb
            ELSE COALESCE(p_input->'health', workhorse.queue_health_v1())->'concurrency_policies'
            END) item
         WHERE item->>'queue_name' = task.queue
      ) measured ON true
  ), signal_wait AS (
    SELECT CASE WHEN wait_name IS NOT NULL AND signal_wait_deadline_at IS NOT NULL
      THEN jsonb_build_object('name', wait_name, 'deadlineAt',
        workhorse.dashboard_iso_v1(signal_wait_deadline_at)) END AS value FROM task
  ), progress AS (
    SELECT CASE WHEN progress_revision IS NOT NULL THEN jsonb_build_object(
      'value', progress_value, 'revision', progress_revision, 'attempt', progress_attempt,
      'fenceToken', progress_fence_token, 'workerId', progress_worker_id,
      'createdAt', workhorse.dashboard_iso_v1(progress_created_at),
      'updatedAt', workhorse.dashboard_iso_v1(progress_updated_at)) END AS value FROM task
  ), current_state AS (
    SELECT jsonb_build_object(
      'runtime', CASE WHEN runtime_state IS NOT NULL THEN jsonb_build_object(
        'state', runtime_state, 'attempt', runtime_attempt,
        'runAt', workhorse.dashboard_iso_v1(run_at),
        'readyAt', workhorse.dashboard_iso_v1(ready_at), 'workerId', worker_id,
        'fenceToken', fence_token, 'acquiredAt', workhorse.dashboard_iso_v1(acquired_at),
        'heartbeatAt', workhorse.dashboard_iso_v1(heartbeat_at),
        'expiresAt', workhorse.dashboard_iso_v1(expires_at), 'waitName', wait_name,
        'attemptStartedAt', workhorse.dashboard_iso_v1(attempt_started_at),
        'attemptTimeoutAt', workhorse.dashboard_iso_v1(attempt_timeout_at),
        'cancellation', CASE WHEN cancel_requested_at IS NOT NULL THEN jsonb_build_object(
          'requestedAt', workhorse.dashboard_iso_v1(cancel_requested_at),
          'requestedBy', NULLIF(cancel_requested_by, ''),
          'reason', NULLIF(cancel_reason, '')) END,
        'error', workhorse.dashboard_error_without_stack_v1(runtime_error, parameters.redact))
        || permit_detail END,
      'outcome', CASE WHEN outcome_state IS NOT NULL THEN jsonb_build_object(
        'state', outcome_state, 'attempt', outcome_attempt,
        'finishedAt', workhorse.dashboard_iso_v1(finished_at),
        -- A result larger than the inline bound is reported by size alone, exactly as a checkpoint
        -- value is. `dashboard_task_value_v1` returns the one an operator opens.
        'result', CASE WHEN task_values.result_bytes <= task_values.inline_bytes THEN result END,
        'resultBytes', task_values.result_bytes,
        'resultOmitted', task_values.result_bytes > task_values.inline_bytes,
        'error', workhorse.dashboard_error_without_stack_v1(outcome_error, parameters.redact)) END,
      -- The result appears under the outcome alone. A result exists only once a task finishes, so
      -- a second copy beside it doubled what a megabyte result costs to open and named no new fact.
      'error', workhorse.dashboard_error_without_stack_v1(
        COALESCE(outcome_error, runtime_error), parameters.redact)
    ) AS value FROM task CROSS JOIN task_values CROSS JOIN parameters
  ), batch_executions AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', batch_id, 'attempt', selected_attempt,
      'dispatchedAt', workhorse.dashboard_iso_v1(dispatched_at),
      'batchWideFailure', batch_wide_failure, 'members', members
    ) ORDER BY dispatched_at, batch_id), '[]'::jsonb) AS value
      FROM (
        SELECT batch_id, selected_attempt, dispatched_at, batch_wide_failure,
               jsonb_agg(jsonb_build_object(
                 'id', member_task_id, 'type', task_type, 'attempt', attempt,
                 'outcome', outcome,
                 'error', workhorse.dashboard_error_without_stack_v1(error, redact))
                 ORDER BY ordinal) AS members
          FROM (
            SELECT dispatch.details->>'batch_id' AS batch_id,
                   dispatch.attempt AS selected_attempt,
                   dispatch.occurred_at AS dispatched_at,
                   EXISTS (
                     SELECT 1 FROM workhorse.dashboard_task_event_v1 failure
                      WHERE failure.task_id = dispatch.task_id
                        AND failure.attempt = dispatch.attempt
                        AND failure.event_type = 'batch_failed'
                        AND failure.details->>'batch_id' = dispatch.details->>'batch_id'
                   ) AS batch_wide_failure,
                   member.ordinal, member.value->>'task_id' AS member_task_id,
                   COALESCE(member_task.task_type, selected_task.task_type) AS task_type,
                   (member.value->>'attempt')::integer AS attempt,
                   history.outcome, history.error, parameters.redact
              FROM parameters
              JOIN workhorse.dashboard_task_event_v1 dispatch
                ON dispatch.task_id = parameters.task_id AND dispatch.event_type = 'batch_dispatched'
              CROSS JOIN LATERAL jsonb_array_elements(dispatch.details->'members')
                WITH ORDINALITY AS member(value, ordinal)
              JOIN workhorse.dashboard_task_v1 selected_task ON selected_task.id = dispatch.task_id
              LEFT JOIN workhorse.dashboard_task_v1 member_task
                ON member_task.id = (member.value->>'task_id')::uuid
              LEFT JOIN workhorse.dashboard_attempt_history_v1 history
                ON history.task_id = (member.value->>'task_id')::uuid
               AND history.attempt = (member.value->>'attempt')::integer
          ) batch_rows
         GROUP BY batch_id, selected_attempt, dispatched_at, batch_wide_failure, redact
      ) executions
  -- Each history section keeps its most recent rows and reports that it was cut. A task that
  -- retried for days would otherwise put its whole recorded life into one drawer, and the event
  -- feed filtered by this task identity is where the rest of it stays readable.
  ), attempts AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'attempt', attempt, 'workerId', worker_id, 'outcome', outcome,
      'startedAt', workhorse.dashboard_iso_v1(started_at),
      'claimedAt', workhorse.dashboard_iso_v1(claimed_at),
      'finishedAt', workhorse.dashboard_iso_v1(finished_at),
      'durationMs', extract(epoch FROM finished_at - claimed_at) * 1000,
      'executionMs', extract(epoch FROM finished_at - claimed_at) * 1000,
      'elapsedMs', extract(epoch FROM finished_at - started_at) * 1000,
      'error', workhorse.dashboard_error_without_stack_v1(error, redact))
      ORDER BY attempt, attempt_id)
      FILTER (WHERE ordinal <= workhorse.dashboard_task_detail_limit_v1()), '[]'::jsonb) AS value,
      count(*) > workhorse.dashboard_task_detail_limit_v1() AS truncated
      FROM (
        SELECT recent.*, row_number() OVER (ORDER BY recent.attempt DESC, recent.attempt_id DESC)
                 AS ordinal
          FROM (
            SELECT history.*, parameters.redact FROM parameters
              JOIN workhorse.dashboard_attempt_history_v1 history
                ON history.task_id = parameters.task_id
             ORDER BY history.attempt DESC, history.attempt_id DESC
             LIMIT workhorse.dashboard_task_detail_limit_v1() + 1
          ) recent
      ) bounded
  ), checkpoints AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'name', checkpoint_name,
      'value', CASE WHEN value_bytes <= workhorse.dashboard_inline_value_bytes_v1()
                    THEN checkpoint_value END,
      'valueBytes', value_bytes,
      'valueOmitted', value_bytes > workhorse.dashboard_inline_value_bytes_v1(),
      'attempt', attempt,
      'fenceToken', fence_token::text, 'workerId', worker_id,
      'createdAt', workhorse.dashboard_iso_v1(created_at)
    ) ORDER BY created_at, checkpoint_name)
      FILTER (WHERE ordinal <= workhorse.dashboard_task_detail_limit_v1()), '[]'::jsonb) AS value,
      count(*) > workhorse.dashboard_task_detail_limit_v1() AS truncated
      FROM (
        SELECT recent.*,
               row_number() OVER (ORDER BY recent.created_at DESC, recent.checkpoint_name DESC)
                 AS ordinal
          FROM (
            SELECT checkpoint.*,
                   octet_length(checkpoint.checkpoint_value::text) AS value_bytes
              FROM parameters
              JOIN workhorse.dashboard_task_checkpoint_v1 checkpoint
                ON checkpoint.task_id = parameters.task_id
             ORDER BY checkpoint.created_at DESC, checkpoint.checkpoint_name DESC
             LIMIT workhorse.dashboard_task_detail_limit_v1() + 1
          ) recent
      ) bounded
  ), waits AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'name', wait_name, 'mode', mode, 'durationMs', duration_ms,
      'requestedWakeAt', workhorse.dashboard_iso_v1(requested_wake_at),
      'wakeAt', workhorse.dashboard_iso_v1(wake_at), 'attempt', attempt,
      'fenceToken', fence_token::text, 'workerId', worker_id,
      'createdAt', workhorse.dashboard_iso_v1(created_at)
    ) ORDER BY created_at, wait_name)
      FILTER (WHERE ordinal <= workhorse.dashboard_task_detail_limit_v1()), '[]'::jsonb) AS value,
      count(*) > workhorse.dashboard_task_detail_limit_v1() AS truncated
      FROM (
        SELECT recent.*,
               row_number() OVER (ORDER BY recent.created_at DESC, recent.wait_name DESC) AS ordinal
          FROM (
            SELECT wait_record.* FROM parameters
              JOIN workhorse.dashboard_task_wait_v1 wait_record
                ON wait_record.task_id = parameters.task_id
             ORDER BY wait_record.created_at DESC, wait_record.wait_name DESC
             LIMIT workhorse.dashboard_task_detail_limit_v1() + 1
          ) recent
      ) bounded
  ), events AS (
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', event_id::text, 'attempt', attempt, 'type', event_type,
      'details', workhorse.dashboard_details_without_stack_v1(details, redact),
      'occurredAt', workhorse.dashboard_iso_v1(occurred_at)
    ) ORDER BY occurred_at, event_id)
      FILTER (WHERE ordinal <= workhorse.dashboard_task_event_limit_v1()), '[]'::jsonb) AS value,
      count(*) > workhorse.dashboard_task_event_limit_v1() AS truncated
      FROM (
        SELECT recent.*,
               row_number() OVER (ORDER BY recent.occurred_at DESC, recent.event_id DESC) AS ordinal
          FROM (
            SELECT event_record.*, parameters.redact FROM parameters
              JOIN workhorse.dashboard_task_event_v1 event_record
                ON event_record.task_id = parameters.task_id
             ORDER BY event_record.occurred_at DESC, event_record.event_id DESC
             LIMIT workhorse.dashboard_task_event_limit_v1() + 1
          ) recent
      ) bounded
  )
  SELECT jsonb_build_object(
    'tags', task.tags,
    'canCompleteHumanWait', COALESCE((p_input->>'canCompleteHumanWait')::boolean, false),
    'humanWait', (SELECT jsonb_build_object(
      'name', wait.token_name, 'context', wait.context,
      'deadlineAt', workhorse.dashboard_iso_v1(wait.deadline_at))
      FROM workhorse.dashboard_human_wait_v1 wait WHERE wait.task_id = task.id),
    -- A task is a member of one group at most, so the member row is the one group of the task.
    'group', (SELECT jsonb_build_object(
      'id', task_group.id::text, 'position', member.position, 'state', task_group.state)
      FROM workhorse.task_group_member member
      JOIN workhorse.task_group task_group ON task_group.id = member.group_id
     WHERE member.task_id = task.id),
    'identity', identity.value,
    'dependencyLineage', dependency_lineage.value,
    'childLineage', child_lineage.value,
    'redriveLineage', redrive_lineage.value,
    'concurrencyPolicy', concurrency_policy.value,
    'signalWait', signal_wait.value,
    'canSignal', parameters.can_signal,
    'payload', CASE WHEN task_values.payload_bytes <= task_values.inline_bytes
                    THEN task.payload END,
    'payloadBytes', task_values.payload_bytes,
    'payloadOmitted', task_values.payload_bytes > task_values.inline_bytes,
    'progress', progress.value,
    'durability', NULL,
    'current', current_state.value,
    'batchExecutions', batch_executions.value,
    'attempts', attempts.value,
    'checkpoints', checkpoints.value,
    'waits', waits.value,
    'events', events.value,
    'truncated', jsonb_build_object(
      'attempts', attempts.truncated, 'checkpoints', checkpoints.truncated,
      'waits', waits.truncated, 'events', events.truncated)
  ) || CASE WHEN task.budget_name IS NULL THEN '{}'::jsonb ELSE
    jsonb_build_object('claimBudget', jsonb_build_object(
      'name', task.budget_name, 'cost', task.budget_cost
    ) || CASE WHEN task.runtime_state = 'ready' THEN
      jsonb_build_object('current', (SELECT value FROM current_budget))
    ELSE '{}'::jsonb END)
  END
    FROM parameters
    JOIN task ON true
    JOIN task_values ON true
    JOIN identity ON true
    JOIN dependency_lineage ON true
    JOIN child_lineage ON true
    JOIN redrive_lineage ON true
    JOIN concurrency_policy ON true
    JOIN signal_wait ON true
    JOIN progress ON true
    JOIN current_state ON true
    JOIN batch_executions ON true
    JOIN attempts ON true
    JOIN checkpoints ON true
    JOIN waits ON true
    JOIN events ON true;
$$;
