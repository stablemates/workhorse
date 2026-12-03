import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { createIntegrationTestContext } from "./support/integration.js";

const { pool, queue } = createIntegrationTestContext(import.meta.url);

describe("SQL protocol audit regressions", () => {
  it("acquires idempotency key advisory locks before group row locks in add_task_group_members_v1 under read committed", async () => {
    const created = await pool.query<{ group_id: string }>(
      "SELECT group_id FROM workhorse.create_task_group_v1('{}'::jsonb, '[]'::jsonb, false)",
    );
    const groupId = created.rows[0]!.group_id;

    const key = "audit-group-key";
    const scope = "default";
    const holder = await pool.connect();
    const waiter = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1 || chr(31) || $2, 0))", [
        scope,
        key,
      ]);

      const addPromise = waiter.query(
        `SELECT * FROM workhorse.add_task_group_members_v1($1, $2::jsonb)`,
        [
          groupId,
          JSON.stringify([
            {
              queue: "audit-group-q",
              type: "work",
              payload: {},
              idempotency: { key, scope, ttlMs: 60_000 },
            },
          ]),
        ],
      );

      // Give the waiter time to block on the advisory lock.
      await sleep(100);

      // The holder must still be able to lock the task_group row NOWAIT because the waiter has not
      // locked task_group before taking the idempotency advisory lock.
      const lockedGroup = await holder.query(
        "SELECT id FROM workhorse.task_group WHERE id = $1 FOR UPDATE NOWAIT",
        [groupId],
      );
      expect(lockedGroup.rowCount).toBe(1);

      await holder.query("COMMIT");
      const added = await addPromise;
      expect(added.rowCount).toBe(1);
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
      waiter.release();
    }
  });

  it.each([
    {
      name: "send_signal_v1",
      setup: async (taskId: string, fence: number) => {
        await pool.query(
          "SELECT * FROM workhorse.wait_for_signal_v1($1, 'w1', $2, 'sig', 300000)",
          [taskId, fence],
        );
      },
      deliver: (client: { query: typeof pool.query }, taskId: string) =>
        client.query<{ status: string }>(
          "SELECT status FROM workhorse.send_signal_v1($1, 'sig', '{}'::jsonb, 'k1', 'tester')",
          [taskId],
        ),
    },
    {
      name: "send_signal_v2",
      setup: async (taskId: string, fence: number) => {
        await pool.query(
          "SELECT * FROM workhorse.wait_for_signal_v1($1, 'w1', $2, 'sig', 300000)",
          [taskId, fence],
        );
      },
      deliver: (client: { query: typeof pool.query }, taskId: string) =>
        client.query<{ status: string }>(
          "SELECT status FROM workhorse.send_signal_v2($1, 'sig', '{}'::jsonb, 'k1', 'tester')",
          [taskId],
        ),
    },
    {
      name: "complete_human_wait_v1",
      setup: async (taskId: string, fence: number) => {
        await pool.query(
          "SELECT * FROM workhorse.wait_for_human_v1($1, 'w1', $2, 'tok', '{}'::jsonb, 300000)",
          [taskId, fence],
        );
      },
      deliver: (client: { query: typeof pool.query }, taskId: string) =>
        client.query<{ status: string }>(
          "SELECT status FROM workhorse.complete_human_wait_v1($1, 'tok', '{}'::jsonb, 'k1', 'tester')",
          [taskId],
        ),
    },
  ])(
    "does not deadlock $name against purge_queue_internal_v1",
    async ({ name, setup, deliver }) => {
      const queueName = `audit-purge-${name}`;
      const taskId = await queue.enqueue("work", {}, { queue: queueName });
      const claimed = await pool.query<{ task_id: string; fence_token: string }>(
        "SELECT task_id, fence_token FROM workhorse.claim_one_v1($1, 'w1', 30000, true)",
        [queueName],
      );
      const fence = Number(claimed.rows[0]!.fence_token);
      await setup(taskId, fence);

      const purger = await pool.connect();
      const sender = await pool.connect();
      try {
        const senderPid = (sender as unknown as { processID: number }).processID;
        // Start purge inside an uncommitted transaction so it holds task_runtime + task locks.
        await purger.query("BEGIN");
        await purger.query("SELECT workhorse.purge_queue_internal_v1($1)", [queueName]);

        // Start delivery while purge still holds its locks, and confirm delivery blocks on the
        // purge transaction before committing purge.
        const deliveryPromise = deliver(sender, taskId);
        const deadline = Date.now() + 5000;
        let waiting = false;
        while (Date.now() < deadline) {
          const lock = await pool.query("SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted", [
            senderPid,
          ]);
          if (lock.rowCount && lock.rowCount > 0) {
            waiting = true;
            break;
          }
          await sleep(10);
        }
        expect(waiting).toBe(true);

        await purger.query("COMMIT");
        const deliveryResult = await deliveryPromise;
        expect(deliveryResult.rows[0]!.status).toBe("not_found");
      } finally {
        await purger.query("ROLLBACK").catch(() => {});
        purger.release();
        sender.release();
      }
    },
  );

  it("borrows complementary admission shards in claim_policy_batch_v1 when room and tokens live on different shards", async () => {
    const q = "audit-shard-borrow";
    const maxActive = 20;
    const rateBurst = 20;
    // Use a 24-hour interval with rate_limit=1 so token refill is negligible during the test.
    await pool.query(
      `INSERT INTO workhorse.concurrency_policy(namespace, queue_name, max_active)
       VALUES ('default', $1, $2)`,
      [q, maxActive],
    );
    await pool.query(
      `INSERT INTO workhorse.rate_limit_policy(
         namespace, queue_name, rate_limit, rate_interval_ms, rate_burst
       ) VALUES ('default', $1, 1, 86400000, $2)`,
      [q, rateBurst],
    );
    await pool.query("SELECT workhorse.rebalance_admission_shards_v1($1, clock_timestamp())", [q]);

    const client = await pool.connect();
    try {
      const shardInfo = await client.query<{ shards: number; home: number; home_share: number }>(
        `SELECT shards, (pg_backend_pid() % shards)::integer AS home,
                workhorse.admission_share_v1($1, shards, (pg_backend_pid() % shards)::integer)
                  AS home_share
           FROM (
             SELECT workhorse.admission_shard_count_v1($1, NULL, $2, NULL) AS shards
           ) counted`,
        [maxActive, rateBurst],
      );
      const { shards, home, home_share: homeShare } = shardInfo.rows[0]!;
      expect(shards).toBe(8);
      expect(homeShare).toBeGreaterThan(0);

      // Enqueue homeShare + 1 tasks: saturate the home shard's concurrency room with homeShare
      // active tasks, and leave 1 ready task to be claimed.
      const ids: string[] = [];
      for (let i = 0; i < homeShare + 1; i += 1) {
        const taskId = await queue.enqueue("work", { i }, { queue: q });
        ids.push(taskId);
      }

      await client.query(
        `UPDATE workhorse.task_runtime
            SET state = 'active',
                worker_id = 'w-other',
                fence_token = 1,
                acquired_at = clock_timestamp(),
                heartbeat_at = clock_timestamp(),
                attempt_started_at = clock_timestamp(),
                expires_at = clock_timestamp() + interval '5 minutes',
                ready_at = NULL,
                sequence = NULL,
                admission_shard = $2
          WHERE task_id = ANY($1::uuid[])`,
        [ids.slice(0, homeShare), home],
      );

      // Keep tokens on the home shard and drain tokens on every other shard, so the home shard has
      // room = 0 and tokens > 0 while non-home shards have room > 0 and tokens = 0.
      await client.query(
        `UPDATE workhorse.admission_shard
            SET tokens = CASE WHEN shard = $2 THEN $3::numeric ELSE 0::numeric END,
                refilled_at = clock_timestamp()
          WHERE queue_name = $1`,
        [q, home, homeShare],
      );

      const snapshot = await client.query<{ shard: number; room: number; tokens: string }>(
        `SELECT s.shard,
                workhorse.admission_share_v1($2, $3, s.shard) - COALESCE(a.leases, 0) AS room,
                s.tokens::text
           FROM workhorse.admission_shard s
           LEFT JOIN (
             SELECT admission_shard AS shard, count(*)::integer AS leases
               FROM workhorse.task_runtime
              WHERE queue_name = $1 AND state = 'active'
              GROUP BY 1
           ) a ON a.shard = s.shard
          WHERE s.queue_name = $1
          ORDER BY s.shard`,
        [q, maxActive, shards],
      );
      const homeRow = snapshot.rows.find((row) => row.shard === home)!;
      const otherRows = snapshot.rows.filter((row) => row.shard !== home);
      expect(homeRow.room).toBe(0);
      expect(Number(homeRow.tokens)).toBe(homeShare);
      expect(otherRows.every((row) => row.room > 0 && Number(row.tokens) === 0)).toBe(true);

      const claimed = await client.query<{ task_id: string }>(
        "SELECT task_id FROM workhorse.claim_many_v1($1, 'w-borrow', 1, 30000)",
        [q],
      );
      expect(claimed.rows).toHaveLength(1);
      expect(claimed.rows[0]!.task_id).toBe(ids[homeShare]);
    } finally {
      client.release();
    }
  });

  it("cancels dependent task groups concurrently without deadlocking", async () => {
    const g1 = (
      await pool.query<{ group_id: string; task_id: string }>(
        "SELECT group_id, task_id FROM workhorse.create_task_group_v1('{}'::jsonb, $1::jsonb, true)",
        [JSON.stringify([{ queue: "audit-cg", type: "work", payload: { n: 1 } }])],
      )
    ).rows[0]!;
    const g2 = (
      await pool.query<{ group_id: string; task_id: string }>(
        "SELECT group_id, task_id FROM workhorse.create_task_group_v1('{}'::jsonb, $1::jsonb, true)",
        [
          JSON.stringify([
            {
              queue: "audit-cg",
              type: "work",
              payload: { n: 2 },
              prerequisiteTaskId: g1.task_id,
            },
          ]),
        ],
      )
    ).rows[0]!;

    const [c1, c2] = await Promise.all([
      pool.query("SELECT * FROM workhorse.cancel_task_group_v1($1, 'op', 'stop 1', 'req-1')", [
        g1.group_id,
      ]),
      pool.query("SELECT * FROM workhorse.cancel_task_group_v1($1, 'op', 'stop 2', 'req-2')", [
        g2.group_id,
      ]),
    ]);
    expect(c1.rows[0]!.state).toBe("finished");
    expect(c2.rows[0]!.state).toBe("finished");
  });

  it("rejects coalescing and dependency options in create_children_v1 and create_children_v2", async () => {
    const parentId = await queue.enqueue("parent", {}, { queue: "audit-children" });
    const claimed = await pool.query<{ fence_token: string }>(
      "SELECT fence_token FROM workhorse.claim_one_v1('audit-children', 'w1', 30000, true)",
    );
    const fence = Number(claimed.rows[0]!.fence_token);

    const invalidRequests = [
      {
        queue: "audit-children",
        type: "child",
        payload: {},
        idempotency: { key: "k", ttlMs: 1000 },
      },
      {
        queue: "audit-children",
        type: "child",
        payload: {},
        debounce: { key: "k", windowMs: 1000, schedule: "reset" },
      },
      {
        queue: "audit-children",
        type: "child",
        payload: {},
        throttle: { key: "k", windowMs: 1000 },
      },
      { queue: "audit-children", type: "child", payload: {}, prerequisiteTaskId: parentId },
      {
        queue: "audit-children",
        type: "child",
        payload: {},
        dependencies: { prerequisiteTaskIds: [parentId] },
      },
    ];

    for (const fn of ["create_children_v1", "create_children_v2"]) {
      for (const req of invalidRequests) {
        await expect(
          pool.query(`SELECT * FROM workhorse.${fn}($1, 'w1', $2, $3::jsonb, 'settled')`, [
            parentId,
            fence,
            JSON.stringify([{ name: "c1", request: req }]),
          ]),
        ).rejects.toThrow("child tasks cannot use coalescing or dependency enqueue options");
      }
    }
  });

  it("sets jit = off on dashboard_task_facets_v1", async () => {
    const config = await pool.query<{ proconfig: string[] | null }>(
      `SELECT proconfig FROM pg_proc
        WHERE pronamespace = 'workhorse'::regnamespace
          AND proname = 'dashboard_task_facets_v1'`,
    );
    expect(config.rows[0]?.proconfig).toContain("jit=off");
  });

  it("deletes stale exporting cold export segments below exported_through and skips them on claim", async () => {
    await pool.query(
      "SELECT * FROM workhorse.set_cold_export_policy_v1(true, '2026-01-01T00:00:00Z'::timestamptz)",
    );
    // Insert a stale exporting segment for an older day.
    await pool.query(
      `INSERT INTO workhorse.cold_export_segment(
         dataset, segment_start, segment_end, status, attempts, exporter_id, lease_expires_at,
         started_at
       ) VALUES (
         'task_event', '2025-12-30T00:00:00Z'::timestamptz, '2025-12-31T00:00:00Z'::timestamptz,
         'exporting', 1, 'exp-old', clock_timestamp() - interval '1 hour',
         '2025-12-31T01:00:00Z'::timestamptz
       )`,
    );

    // claim_cold_export_segment_v1 must not pick the segment below exported_through.
    const beforeAdvance = await pool.query<{ segment_start: Date }>(
      `SELECT segment_start FROM workhorse.claim_cold_export_segment_v1(
         'task_event', 'exp-new', 60000, '2026-01-01T12:00:00Z'::timestamptz
       )`,
    );
    expect(beforeAdvance.rows).toHaveLength(0);

    // Re-enabling without p_from advances exported_through to v_oldest (today) and deletes the
    // stale exporting segment below v_oldest.
    await pool.query("SELECT * FROM workhorse.set_cold_export_policy_v1(true)");
    const remaining = await pool.query(
      `SELECT 1 FROM workhorse.cold_export_segment
        WHERE dataset = 'task_event' AND status = 'exporting'
          AND segment_start = '2025-12-30T00:00:00Z'::timestamptz`,
    );
    expect(remaining.rows).toHaveLength(0);
  });

  it("records a single post-lock timestamp on terminal transitions and advances history_through_at on terminal rejected events", async () => {
    const taskId = await queue.enqueue("work", {}, { queue: "audit-timestamps" });
    const claimed = await pool.query<{ fence_token: string }>(
      "SELECT fence_token FROM workhorse.claim_one_v1('audit-timestamps', 'w1', 30000, true)",
    );
    const fence = Number(claimed.rows[0]!.fence_token);

    const completed = await pool.query<{ ok: boolean }>(
      "SELECT workhorse.complete_v1($1, 'w1', $2, '{\"done\":true}'::jsonb) AS ok",
      [taskId, fence],
    );
    expect(completed.rows[0]!.ok).toBe(true);

    const ts = await pool.query<{
      finished_at: string;
      history_through_at: string;
      attempt_occurred_at: string;
      attempt_finished_at: string;
      event_occurred_at: string;
    }>(
      `SELECT o.finished_at::text,
              o.history_through_at::text,
              a.occurred_at::text AS attempt_occurred_at,
              a.finished_at::text AS attempt_finished_at,
              e.occurred_at::text AS event_occurred_at
         FROM workhorse.task_outcome o
         JOIN workhorse.attempt_history a ON a.task_id = o.task_id
         JOIN workhorse.task_event e ON e.task_id = o.task_id AND e.event_type = 'succeeded'
        WHERE o.task_id = $1`,
      [taskId],
    );
    expect(ts.rows[0]!.history_through_at).toBe(ts.rows[0]!.finished_at);
    expect(ts.rows[0]!.attempt_occurred_at).toBe(ts.rows[0]!.finished_at);
    expect(ts.rows[0]!.attempt_finished_at).toBe(ts.rows[0]!.finished_at);
    expect(ts.rows[0]!.event_occurred_at).toBe(ts.rows[0]!.finished_at);

    // Wait briefly, then send a signal and complete a human wait on the already-terminal task.
    await sleep(20);
    await pool.query(
      "SELECT * FROM workhorse.send_signal_v1($1, 'late-sig', '{}'::jsonb, 'k1', 'tester')",
      [taskId],
    );
    await pool.query(
      "SELECT * FROM workhorse.complete_human_wait_v1($1, 'late-tok', '{}'::jsonb, 'k2', 'tester')",
      [taskId],
    );

    const after = await pool.query<{ history_through_at: Date; max_event_at: Date }>(
      `SELECT o.history_through_at,
              (SELECT max(e.occurred_at) FROM workhorse.task_event e WHERE e.task_id = o.task_id)
                AS max_event_at
         FROM workhorse.task_outcome o
        WHERE o.task_id = $1`,
      [taskId],
    );
    expect(after.rows[0]!.history_through_at.getTime()).toBeGreaterThanOrEqual(
      after.rows[0]!.max_event_at.getTime(),
    );
  });

  it("allows complete_v1 to finish without blocking on a FOR KEY SHARE lock on task", async () => {
    const taskId = await queue.enqueue("work", {}, { queue: "audit-complete-lock" });
    const claimed = await pool.query<{ fence_token: string }>(
      "SELECT fence_token FROM workhorse.claim_one_v1('audit-complete-lock', 'w1', 30000, true)",
    );
    const fence = Number(claimed.rows[0]!.fence_token);

    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT 1 FROM workhorse.task WHERE id = $1 FOR KEY SHARE", [taskId]);

      const completed = await pool.query<{ ok: boolean }>(
        "SELECT workhorse.complete_v1($1, 'w1', $2, 'null'::jsonb) AS ok",
        [taskId, fence],
      );
      expect(completed.rows[0]!.ok).toBe(true);
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }
  });
});
