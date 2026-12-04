-- workhorse-migration: {"kind":"additive"}

-- Let a claim name the task types that the worker has handlers for (SM-2085).
--
-- A claim had no task-type filter. A queue held a task of type order.ship-v2 at priority 5 and
-- tasks of type order.ship at priority 0. A worker with a handler for order.ship only claimed the
-- priority 5 task first, released it through release_owned_v1, and claimed it again, because a
-- release keeps the priority. The worker did not reach the order.ship tasks until a worker with
-- the order.ship-v2 handler claimed the priority 5 task (ADR 0126).
--
-- The step adds four functions that take a task-type filter p_task_types text[]: claim_many_v2,
-- complete_many_and_claim_v2, claim_policy_batch_v2, and fast_claim_v2. A null filter names every
-- type. A claim with a filter reads the first 1,000 ready rows of the queue in claim order without
-- a lock, and it uses only the rows whose type the filter names. It locks only the rows that it
-- takes. A row that the filter skips gets no lock, holds no line, takes no key or budget rank, and
-- changes no admission bucket. The bound keeps the read finite when many ready rows of other types
-- come first. The full tier reads task_runtime_ready_idx and the primary key of task, and the fast
-- tier reads fast_task_runtime_ready_idx. When a ready row of a full-tier queue names a budget,
-- the budget sample reads the same head first, so such a round reads at most 2,000 index entries.
-- The step adds no index.
--
-- claim_many_v1, complete_many_and_claim_v1, claim_policy_batch_v1, and fast_claim_v1 keep their
-- names, arguments, and result types. Each now calls its successor with a null filter, so it reads
-- and admits as before (ADR 0109). The SDKs call claim_many_v2 and complete_many_and_claim_v2, so
-- the SDK schema floor rises from 99 to 109. The step rewrites no row.

-- Claim up to p_limit ready rows of one fast-tier queue whose type p_task_types names. A null
-- p_task_types names every type. fast_claim_v1 is this function with a null filter (SM-2085).
-- The caller has already validated the arguments and checked that the queue is not paused. The
-- claimed event is optional per queue, and the claim picks one of two statements rather than
-- filtering a writable CTE, so a queue that records no claims pays for no task_event write.
--
-- FOR UPDATE SKIP LOCKED skips a row another claim holds, but it can still wait. When it locks a
-- row whose ready version another worker has just leased, it follows the update chain, and that
-- walk waits without a wait policy. The claim then also keeps the lock on the row its recheck
-- rejected. The owning worker's completion or heartbeat can wait on that lock, and PostgreSQL
-- resolved the cycle with 40P01 (SM-934). The claim therefore runs in a subtransaction under a
-- lock_timeout far below the default deadlock_timeout. A claim that times out rolls back its
-- subtransaction, which releases every row lock it took, and claims nothing. The caller's
-- completion stays, and the worker's next poll claims again. The claim collects its rows before it
-- returns any, because a set-returning function cannot withdraw rows it has already returned.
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
  BEGIN
    -- Lock the rows to claim first. Without a filter, the claim locks the first ready rows that it
    -- can lock. With a filter, it reads the first 1,000 ready rows without a lock, also the rows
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
    IF p_task_types IS NULL THEN
      v_ids := ARRAY(
        SELECT candidate.task_id FROM workhorse.fast_task_runtime candidate
         WHERE candidate.state = 'ready' AND candidate.queue_name = p_queue_name
           AND candidate.run_at <= v_now
           AND (candidate.deadline_at IS NULL OR candidate.deadline_at > v_now)
         ORDER BY candidate.priority DESC, candidate.run_at, candidate.sequence
         LIMIT p_limit
         FOR UPDATE SKIP LOCKED
      );
    ELSE
      v_ids := ARRAY(
        SELECT candidate.task_id
          FROM (
            SELECT head.task_id, head.task_type, head.priority, head.run_at, head.sequence,
                   head.deadline_at
              FROM workhorse.fast_task_runtime head
             WHERE head.state = 'ready' AND head.queue_name = p_queue_name
             ORDER BY head.priority DESC, head.run_at, head.sequence
             LIMIT 1000
          ) head
          JOIN workhorse.fast_task_runtime candidate ON candidate.task_id = head.task_id
         WHERE head.task_type = ANY (p_task_types)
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
           SET state = 'active', fence_token = nextval('workhorse.fence_token_seq'),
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
           SET state = 'active', fence_token = nextval('workhorse.fence_token_seq'),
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

-- fast_claim_v1 is fast_claim_v2 with no task-type filter (SM-2085).
CREATE OR REPLACE FUNCTION workhorse.fast_claim_v1(
  p_queue_name text,
  p_worker_id text,
  p_limit integer,
  p_lease_ms integer,
  p_record_claims boolean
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
  SELECT * FROM workhorse.fast_claim_v2(
    p_queue_name, p_worker_id, p_limit, p_lease_ms, p_record_claims, NULL
  );
$$;

-- claim_policy_batch_v2 is claim_policy_batch_v1 with a task-type filter (SM-2085). A null
-- p_task_types names every type, and the claim then reads and admits exactly as claim_policy_batch_v1
-- did. With a filter, every read of the ready rows starts from the first 1,000 ready rows of the
-- queue in claim order, and it uses only the rows whose type the filter names. The budget sample and
-- the admission window are the first 100 such rows. A row that the filter skips gets no lock, holds
-- no line, takes no key or budget rank, and changes no bucket. The bound keeps each read finite when
-- many ready rows of other types come first. A row behind the first 1,000 ready rows is not
-- reachable until the rows before it leave the ready state. When a ready row of the queue names a
-- budget, a round reads that head twice: once for the budget sample and once for its pick. A
-- round therefore reads at most 2,000 entries of task_runtime_ready_idx. The two reads stay
-- separate, because the pick must read the rows after the budget locks and the clock sample.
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
  v_fences bigint[];
  v_ids uuid[];
  v_keys text[];
  v_budgets text[];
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
      WITH ready_head AS MATERIALIZED (
        SELECT runtime.task_id, runtime.concurrency_key, runtime.budget_name, runtime.priority,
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
        SELECT head.task_id, head.concurrency_key, head.budget_name, head.priority, head.sequence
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
          WHEN NOT (names.budget_name = ANY(v_budget_names)) THEN 0
          WHEN budget.budget_name IS NULL THEN NULL
          ELSE LEAST(
            budget.max_active - (
              SELECT count(*)::integer
                FROM workhorse.task_runtime active
               WHERE active.state = 'active'
                 AND active.budget_name = names.budget_name
                 AND active.expires_at > v_now
            ),
            CASE WHEN budget.rate_limit IS NOT NULL THEN floor(LEAST(
              budget.rate_burst::numeric,
              COALESCE(
                bucket.tokens + GREATEST(
                  0::numeric,
                  extract(epoch FROM v_now - bucket.refilled_at) * 1000
                ) * budget.rate_limit::numeric / budget.rate_interval_ms::numeric,
                budget.rate_burst::numeric
              )
            ))::integer END
          )
        END AS room
          FROM (
            SELECT DISTINCT ready.budget_name FROM ready_window ready
             WHERE ready.budget_name IS NOT NULL
          ) names
          LEFT JOIN workhorse.budget budget ON budget.budget_name = names.budget_name
          LEFT JOIN workhorse.budget_bucket bucket ON bucket.budget_name = names.budget_name
      ), eligible AS (
        SELECT ready.task_id, ready.concurrency_key, ready.budget_name, ready.priority,
               ready.sequence, key_room.room AS key_room, budget_room.room AS budget_room
          FROM ready_window ready
          LEFT JOIN key_room ON key_room.concurrency_key = ready.concurrency_key
          LEFT JOIN budget_room ON budget_room.budget_name = ready.budget_name
         WHERE COALESCE(key_room.room, 1) >= 1 AND COALESCE(budget_room.room, 1) >= 1
      ), ranked AS (
        SELECT eligible.*,
               row_number() OVER (
                 PARTITION BY eligible.concurrency_key
                 ORDER BY eligible.priority DESC, eligible.sequence, eligible.task_id
               ) AS key_rank,
               row_number() OVER (
                 PARTITION BY eligible.budget_name
                 ORDER BY eligible.priority DESC, eligible.sequence, eligible.task_id
               ) AS budget_rank
          FROM eligible
      ), picked AS (
        SELECT runtime.task_id, ranked.priority, ranked.sequence
          FROM ranked
          JOIN workhorse.task_runtime runtime ON runtime.task_id = ranked.task_id
         WHERE runtime.state = 'ready'
           AND (ranked.key_room IS NULL OR ranked.key_rank <= ranked.key_room)
           AND (ranked.budget_room IS NULL OR ranked.budget_rank <= ranked.budget_room)
         ORDER BY ranked.priority DESC, ranked.sequence, ranked.task_id
         FOR NO KEY UPDATE OF runtime SKIP LOCKED
         LIMIT v_take
      )
      SELECT (SELECT array_agg(picked.task_id ORDER BY picked.priority DESC, picked.sequence,
                               picked.task_id)
                FROM picked),
             (SELECT count(*)::integer FROM ready_window),
             (SELECT COALESCE(bool_or(eligible.key_room IS NOT NULL
                                      AND eligible.budget_room IS NOT NULL), false)
                FROM eligible),
             (SELECT count(*)::integer FROM ranked
               WHERE (ranked.key_room IS NULL OR ranked.key_rank <= ranked.key_room)
                 AND (ranked.budget_room IS NULL OR ranked.budget_rank <= ranked.budget_room)),
             (SELECT count(*)::integer FROM ready_head)
        INTO v_picked, v_window, v_mixed, v_fit, v_scanned;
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
                runtime.concurrency_key, runtime.budget_name
    ), events AS (
      INSERT INTO workhorse.task_event(task_id, attempt, event_type, details)
      SELECT activated.task_id, activated.current_attempt, 'claimed',
             jsonb_build_object(
               'worker_id', p_worker_id, 'fence_token', activated.fence_token::text,
               'expires_at', v_expires
             )
        FROM activated
       ORDER BY activated.fence_token
    )
    SELECT array_agg(activated.task_id ORDER BY activated.fence_token),
           array_agg(activated.concurrency_key ORDER BY activated.fence_token),
           array_agg(activated.budget_name ORDER BY activated.fence_token)
      INTO v_ids, v_keys, v_budgets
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
             ) - started.starts,
             refilled_at = GREATEST(v_lease_at, bucket.refilled_at)
        FROM workhorse.budget budget, (
          SELECT claimed.budget_name, count(*)::integer AS starts
            FROM unnest(v_budgets) AS claimed(budget_name)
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

-- claim_policy_batch_v1 is claim_policy_batch_v2 with no task-type filter (SM-2085).
CREATE OR REPLACE FUNCTION workhorse.claim_policy_batch_v1(
  p_queue_name text,
  p_worker_id text,
  p_limit integer,
  p_lease_ms integer,
  p_wait_for_budgets boolean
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
  SELECT * FROM workhorse.claim_policy_batch_v2(
    p_queue_name, p_worker_id, p_limit, p_lease_ms, p_wait_for_budgets, NULL
  );
$$;

-- The fast tier's fused completion (ADR 0077). A worker completes the attempts it finished and
-- claims replacements for them in one round trip. The claim takes only the tasks whose type
-- p_task_types names, and a null p_task_types names every type (SM-2085). The first row carries
-- the accepted task ids; the claimed tasks follow in claim order, and a call that claims nothing
-- returns one row whose claim columns are null. The queue must be fast-tier. A paused queue
-- completes the batch and claims nothing.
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
LANGUAGE plpgsql
AS $$
#variable_conflict use_column
DECLARE
  v_diagnostic text;
  v_accepted uuid[];
  v_control workhorse.queue_control%ROWTYPE;
  v_first boolean := true;
BEGIN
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
        FROM workhorse.fast_claim_v2(
          p_queue_name, p_worker_id, p_limit, p_lease_ms, v_control.record_claims, p_task_types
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

-- complete_many_and_claim_v1 is complete_many_and_claim_v2 with no task-type filter (SM-2085).
CREATE OR REPLACE FUNCTION workhorse.complete_many_and_claim_v1(
  p_worker_id text,
  p_task_ids uuid[],
  p_fence_tokens bigint[],
  p_results jsonb[],
  p_queue_name text,
  p_limit integer,
  p_lease_ms integer DEFAULT 30000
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
  SELECT * FROM workhorse.complete_many_and_claim_v2(
    p_worker_id, p_task_ids, p_fence_tokens, p_results, p_queue_name, p_limit, p_lease_ms, NULL
  );
$$;

-- Claim several tasks through one client round trip, and take only the tasks whose type
-- p_task_types names (SM-2085). A null p_task_types names every type. A worker passes the types
-- that it has a handler for, so a ready task of another type does not take a slot of the worker,
-- and a higher-priority task of another type does not hide the tasks that the worker can run. A
-- fast-tier queue branches to fast_claim_v2. Every other queue admits the batch as a set in
-- claim_policy_batch_v2 (SM-915, SM-948, ADR 0082).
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
LANGUAGE plpgsql
SET plan_cache_mode = force_generic_plan
AS $$
DECLARE
  v_control workhorse.queue_control%ROWTYPE;
BEGIN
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
      RETURN QUERY SELECT * FROM workhorse.fast_claim_v2(
        p_queue_name, p_worker_id, p_limit, p_lease_ms, v_control.record_claims, p_task_types
      );
    END IF;
    RETURN;
  END IF;
  RETURN QUERY SELECT * FROM workhorse.claim_policy_batch_v2(
    p_queue_name, p_worker_id, p_limit, p_lease_ms, true, p_task_types
  );
END;
$$;

-- claim_many_v1 is claim_many_v2 with no task-type filter (SM-2085).
CREATE OR REPLACE FUNCTION workhorse.claim_many_v1(
  p_queue_name text,
  p_worker_id text,
  p_limit integer,
  p_lease_ms integer DEFAULT 30000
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
  SELECT * FROM workhorse.claim_many_v2(p_queue_name, p_worker_id, p_limit, p_lease_ms, NULL);
$$;
