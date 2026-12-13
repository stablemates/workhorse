import { describe, expect, it } from "vitest";
import { createIntegrationTestContext } from "./support/integration.js";

const { pool, queue, admin, adminAudit } = createIntegrationTestContext(import.meta.url);
const route = { handlerVersions: { ship: "blue" } };

async function checkBudgetedHead(name: string) {
  const direct = `SELECT task_id FROM workhorse.claim_one_v1($1, 'old', 30000, true)`;
  const budgeted = await queue.enqueue("ship", null, { queue: name, budget: name });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const reads = async () =>
      (
        await client.query<{ partial: number; all_ready: number }>(`
          SELECT pg_stat_get_xact_tuples_returned('workhorse.task_runtime_unversioned_ready_idx'::regclass)::int AS partial,
                 pg_stat_get_xact_tuples_returned('workhorse.task_runtime_ready_idx'::regclass)::int AS all_ready`)
      ).rows[0]!;
    const before = await reads();
    expect((await client.query(direct, [name])).rows).toEqual([{ task_id: budgeted }]);
    const after = await reads();
    expect(after.partial - before.partial).toBeGreaterThanOrEqual(2);
    expect(after.all_ready - before.all_ready).toBe(0);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

async function checkFusedRefill(name: string) {
  const refill = await queue.enqueue("ship", null, { queue: name, handlerVersion: "blue" });
  expect(
    (
      await pool.query(
        `SELECT task_id FROM workhorse.complete_many_and_claim_v3('new', '{}', '{}', '{}', $1, 1, 30000, '{ship}', $2) WHERE task_id IS NOT NULL`,
        [name, route.handlerVersions],
      )
    ).rows,
  ).toEqual([{ task_id: refill }]);
}

describe.each(["full", "fast"])("handler version fence on the %s tier", (tier) => {
  const runtime = tier === "fast" ? "fast_task_runtime" : "task_runtime";
  async function prepare(name: string) {
    if (tier === "fast") await admin.setQueueTier(name, "fast", adminAudit());
  }

  it("excludes pins from every old claim path and from other versions", async () => {
    const name = `legacy-${tier}`;
    await prepare(name);
    const id = await queue.enqueue("ship", null, { queue: name, handlerVersion: "blue" });
    const batch = "$1, 'legacy', 1, 30000";
    const fused = "'legacy', '{}', '{}', '{}', $1, 1, 30000";
    const direct = tier === "fast" ? "fast_claim" : "claim_policy_batch";
    for (const call of [
      "claim_v1($1, 'legacy', 30000)",
      ...(tier === "full" ? ["claim_one_v1($1, 'legacy', 30000, true)"] : []),
      `${direct}_v1(${batch}, true)`,
      `${direct}_v2(${batch}, true, NULL)`,
      `${direct}_v2(${batch}, true, '{ship}')`,
      `${direct}_v3(${batch}, true, '{ship}', '{"ship":"green"}')`,
      `claim_many_v1(${batch})`,
      `claim_many_v2(${batch}, NULL)`,
      `claim_many_v2(${batch}, '{ship}')`,
      `claim_many_v3(${batch}, NULL, '{"save":"blue"}')`,
      ...(tier === "fast"
        ? [
            `complete_many_and_claim_v1(${fused})`,
            `complete_many_and_claim_v2(${fused}, NULL)`,
            `complete_many_and_claim_v2(${fused}, '{ship}')`,
            `complete_many_and_claim_v3(${fused}, '{ship}', '{"ship":"Blue"}')`,
          ]
        : []),
    ]) {
      const result = await pool.query(
        `SELECT task_id FROM workhorse.${call} WHERE task_id IS NOT NULL`,
        [name],
      );
      expect(result.rows).toEqual([]);
    }
    await expect(
      pool.query(`SELECT * FROM workhorse.claim_many_v3(${batch}, '{save}', '{"ship":"blue"}')`, [
        name,
      ]),
    ).rejects.toThrow(/selected task types/);
    await expect(
      pool.query(`UPDATE workhorse.${runtime} SET handler_route = NULL WHERE task_id = $1`, [id]),
    ).rejects.toThrow(/cannot change/);
    await expect(
      pool.query(`UPDATE workhorse.${runtime} SET state = 'active' WHERE task_id = $1`, [id]),
    ).rejects.toMatchObject({ code: "P1019" });
    await expect(
      pool.query("UPDATE workhorse.task SET handler_version = NULL WHERE id = $1", [id]),
    ).rejects.toThrow(/cannot change/);
    expect(await queue.claim("compatible", { queue: name, ...route })).toMatchObject({
      id,
      attempt: 1,
    });
  });

  it("finds unpinned and matching work behind 1,001 incompatible pins", async () => {
    const name = `backlog-${tier}`;
    await prepare(name);
    await pool.query(
      `SELECT count(*) FROM workhorse.enqueue_many_v2((
      SELECT jsonb_agg(jsonb_build_object('type', 'ship', 'queue', $1::text,
        'payload', null, 'handlerVersion', 'retired', 'priority', 90)) FROM generate_series(1, 1000)
    ))`,
      [name],
    );
    const [, unpinned, typed, compatible] = await queue.enqueueMany([
      {
        type: "ship",
        payload: null,
        options: { queue: name, handlerVersion: "retired", priority: 90 },
      },
      { type: "ship", payload: null, options: { queue: name } },
      { type: "ship", payload: null, options: { queue: name } },
      { type: "ship", payload: null, options: { queue: name, handlerVersion: "blue" } },
    ]);
    if (tier === "full") await queue.syncBudgets("test", [{ name, maxActive: 1 }]);
    await pool.query(`ANALYZE workhorse.${runtime}`);
    const direct = `SELECT task_id FROM workhorse.claim_one_v1($1, 'old', 30000, true)`;
    expect((await pool.query(direct, [name])).rows).toEqual([{ task_id: unpinned }]);
    expect(await queue.claim("typed", { queue: name, taskTypes: ["ship"] })).toMatchObject({
      id: typed,
    });
    expect(await queue.claim("new", { queue: name, taskTypes: ["ship"], ...route })).toMatchObject({
      id: compatible,
    });
    if (tier === "full") await checkBudgetedHead(name);
    const drift = await pool.query(`SELECT live.task_id FROM workhorse.${runtime} live
      JOIN workhorse.task task ON task.id = live.task_id
      WHERE live.handler_route IS DISTINCT FROM CASE WHEN task.handler_version IS NOT NULL
        THEN ARRAY[task.task_type, task.handler_version] END`);
    expect(drift.rows).toEqual([]);
    const page = async (after: string | null) =>
      (
        await pool.query<{ retired: number; covered: number; cursor: string | null }>(
          `SELECT sum(tasks) FILTER (WHERE NOT matched AND handler_version='retired' AND state='ready')::int AS retired,
              sum(tasks) FILTER (WHERE matched)::int AS covered, next_after_task_id AS cursor
         FROM workhorse.handler_version_backlog_v1($1, $2, $3) GROUP BY next_after_task_id`,
          [name, { ship: ["blue", "green"] }, after],
        )
      ).rows[0]!;
    const first = await page(null);
    expect(first.cursor).not.toBeNull();
    const second = await page(first.cursor);
    expect(second.cursor).toBeNull();
    expect(first.retired + second.retired).toBe(1001);
    expect((first.covered ?? 0) + (second.covered ?? 0)).toBe(1);
    if (tier === "fast") await checkFusedRefill(name);
  });

  it("preserves the route after worker death and redrive", async () => {
    const name = `recovery-${tier}`;
    await prepare(name);
    const id = await queue.enqueue("ship", null, {
      queue: name,
      handlerVersion: "blue",
      maxAttempts: 2,
    });
    const options = { queue: name, ...route };
    const first = await queue.claim("lost", options);
    expect(first).toMatchObject({ id, attempt: 1 });
    await pool.query(
      `UPDATE workhorse.${runtime} SET expires_at = clock_timestamp() - interval '1 second' WHERE task_id = $1`,
      [id],
    );
    await pool.query("SELECT workhorse.recover_expired_v1(100, 0)");
    await pool.query("SELECT workhorse.promote_v1(100)");
    expect(await queue.claim("legacy", { queue: name })).toBeNull();
    expect(
      await queue.claim("wrong", { queue: name, handlerVersions: { ship: "green" } }),
    ).toBeNull();
    const next = await queue.claim("replacement", options);
    expect(next).toMatchObject({ id, attempt: 2 });
    expect(await queue.complete(first!, "lost", null)).toBe(false);
    await queue.fail(next!, "replacement", new Error("failed"), 0);
    const redrive = await pool.query<{ target_task_id: string }>(
      "SELECT target_task_id FROM workhorse.redrive_v1($1, 'operator', 'retry', 'request')",
      [id],
    );
    expect(await queue.claim("legacy", { queue: name })).toBeNull();
    expect(await queue.claim("replacement", options)).toMatchObject({
      id: redrive.rows[0]!.target_task_id,
      attempt: 1,
    });
  });
});

describe("handler version requests", () => {
  it("keeps the route when a checkpoint permit suspends the same attempt", async () => {
    await queue.syncBudgets("test", [
      { name: "api", rate: { limit: 1, intervalMs: 3600000, burst: 1 } },
    ]);
    const id = await queue.enqueue("ship", null, { handlerVersion: "blue" });
    const task = await queue.claim("owner", route);
    const owner = [id, "owner", task!.fenceToken.toString()];
    await pool.query("SELECT * FROM workhorse.cooldown_v1($1,$2,$3,'api',60000)", owner);
    expect(
      (
        await pool.query(
          "SELECT status FROM workhorse.checkpoint_permit_v1($1,$2,$3,'send',repeat('a',64),'api',1,true)",
          owner,
        )
      ).rows,
    ).toEqual([{ status: "scheduled" }]);
    await pool.query(
      "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() WHERE task_id=$1",
      [id],
    );
    await pool.query("SELECT workhorse.promote_v1(1)");
    expect(await queue.claim("legacy")).toBeNull();
    expect(await queue.claim("matching", route)).toMatchObject({ id, attempt: 1 });
  });

  it("copies the handler version and cost on a bulk redrive", async () => {
    await queue.syncBudgets("test", [
      { name: "api", rate: { limit: 1, intervalMs: 3600000, burst: 8 } },
    ]);
    const id = await queue.enqueue("ship", null, {
      handlerVersion: "blue",
      maxAttempts: 1,
      budget: "api",
      budgetCost: 3,
    });
    const task = await queue.claim("owner", route);
    await queue.fail(task!, "owner", new Error("failed"), 0);
    const copies = await pool.query(
      `SELECT source_task_id, target_task_id FROM workhorse.redrive_many_v1('{}',1,false,'operator','again','request')`,
    );
    expect(copies.rows).toMatchObject([{ source_task_id: id }]);
    expect(await queue.claim("legacy")).toBeNull();
    expect(await queue.claim("matching", route)).toMatchObject({
      id: copies.rows[0]!.target_task_id,
    });
    expect(
      (
        await pool.query(
          "SELECT floor(tokens)::int AS remaining FROM workhorse.budget_bucket WHERE budget_name='api'",
        )
      ).rows,
    ).toEqual([{ remaining: 2 }]);
  });

  it.each(["full", "fast"])(
    "keeps a pin when redrive changes the %s source tier",
    async (source) => {
      const name = `switch-${source}`;
      if (source === "fast") await admin.setQueueTier(name, "fast", adminAudit());
      const id = await queue.enqueue("ship", null, {
        queue: name,
        handlerVersion: "blue",
        maxAttempts: 1,
      });
      const task = await queue.claim("owner", { queue: name, ...route });
      await queue.fail(task!, "owner", new Error("failed"), 0);
      await admin.setQueueTier(name, source === "fast" ? "full" : "fast", adminAudit());
      const copy = await pool.query(
        "SELECT target_task_id FROM workhorse.redrive_v1($1,'operator','again','request')",
        [id],
      );
      expect(await queue.claim("legacy", { queue: name })).toBeNull();
      expect(await queue.claim("matching", { queue: name, ...route })).toMatchObject({
        id: copy.rows[0]!.target_task_id,
      });
    },
  );

  it("keeps the route when a dependency or a human wait releases the task", async () => {
    const prerequisiteTaskId = await queue.enqueue("reserve", null);
    const id = await queue.enqueue("ship", null, { prerequisiteTaskId, handlerVersion: "blue" });
    const first = await queue.claim("legacy");
    expect(first).toMatchObject({ id: prerequisiteTaskId });
    expect(await queue.complete(first!, "legacy", null)).toBe(true);
    expect(await queue.claim("legacy")).toBeNull();
    const active = await queue.claim("blue", route);
    expect(active).toMatchObject({ id, attempt: 1 });
    await queue.waitForHuman(active!, "blue", "approval", { prompt: "Ship?" });
    await queue.completeHumanWait(id, "approval", true, {
      idempotencyKey: "approve",
      requestedBy: "operator",
    });
    expect(await queue.claim("legacy")).toBeNull();
    expect(await queue.claim("green", { handlerVersions: { ship: "green" } })).toBeNull();
    expect(await queue.claim("blue", route)).toMatchObject({ id, attempt: 1 });
  });

  it("does not lock skipped rows or charge them against admission limits", async () => {
    const name = "route-policy";
    await queue.syncBudgets("test", [
      { name, maxActive: 1, rate: { limit: 1, intervalMs: 3600000, burst: 5 } },
    ]);
    await queue.syncConcurrencyPolicies("test", [
      { queue: name, maxActive: 1, maxActivePerKey: 1 },
    ]);
    await queue.syncRateLimitPolicies("test", [
      { queue: name, rate: { limit: 1, intervalMs: 3_600_000, burst: 1 } },
    ]);
    const options = { queue: name, budget: name, budgetCost: 3, concurrencyKey: "customer" };
    const skipped = await queue.enqueue("ship", null, {
      ...options,
      handlerVersion: "green",
      priority: 90,
    });
    const eligible = await queue.enqueue("ship", null, { ...options, handlerVersion: "blue" });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const claim = await client.query(
        `SELECT task_id FROM workhorse.claim_many_v3($1, 'worker', 2, 30000, '{ship}', $2)`,
        [name, route.handlerVersions],
      );
      expect(claim.rows).toEqual([{ task_id: eligible }]);
      expect(
        (
          await client.query(
            "SELECT floor(tokens)::int AS left FROM workhorse.budget_bucket WHERE budget_name = $1",
            [name],
          )
        ).rows,
      ).toEqual([{ left: 2 }]);
      const unlocked = await pool.query(
        "SELECT task_id FROM workhorse.task_runtime WHERE task_id = $1 AND state = 'ready' FOR UPDATE SKIP LOCKED",
        [skipped],
      );
      expect(unlocked.rows).toEqual([{ task_id: skipped }]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("rejects invalid versions and unsupported combinations before insertion", async () => {
    const request = { type: "ship", queue: "requests", payload: null, handlerVersion: "blue" };
    for (const [operation, message] of [
      [
        "create_child_v2(gen_random_uuid(), 'worker', 1, 'child', $1)",
        /child tasks cannot use handlerVersion/,
      ],
      [
        "create_children_v2(gen_random_uuid(), 'worker', 1, jsonb_build_array(jsonb_build_object('request',$1::jsonb)),'settled')",
        /child tasks cannot use handlerVersion/,
      ],
      [
        "create_task_group_v2(jsonb_build_object('onSuccess',$1::jsonb))",
        /task groups and callbacks cannot use handlerVersion/,
      ],
      [
        "create_task_group_v2('{}',jsonb_build_array($1::jsonb))",
        /task groups and callbacks cannot use handlerVersion/,
      ],
      ["enqueue_debounce_v1($1)", /handlerVersion.*debounce/],
      ["enqueue_throttle_v1($1)", /handlerVersion.*throttle/],
    ] as const) {
      await expect(pool.query(`SELECT * FROM workhorse.${operation}`, [request])).rejects.toThrow(
        message,
      );
    }
    const tooMany = Object.fromEntries(
      Array.from({ length: 101 }, (_, index) => [`ship${index}`, "blue"]),
    );
    await expect(
      pool.query("SELECT * FROM workhorse.claim_many_v3('requests', 'bad', 1, 30000, NULL, $1)", [
        tooMany,
      ]),
    ).rejects.toThrow(/at most 100/);
    await expect(queue.claim("bad", { handlerVersions: tooMany })).rejects.toThrow(/at most 100/);
    for (const handlerVersion of [null, 1, "", "🦋".repeat(65)]) {
      await expect(
        pool.query("SELECT * FROM workhorse.enqueue_many_v2($1)", [
          JSON.stringify([{ ...request, handlerVersion }]),
        ]),
      ).rejects.toThrow(/handlerVersion/);
      await expect(
        pool.query("SELECT * FROM workhorse.claim_many_v3('requests', 'bad', 1, 30000, NULL, $1)", [
          { ship: handlerVersion },
        ]),
      ).rejects.toThrow(/handler versions/);
    }
    for (const key of ["debounce", "throttle"]) {
      await expect(
        pool.query("SELECT * FROM workhorse.enqueue_many_v2($1)", [
          JSON.stringify([{ ...request, [key]: {} }]),
        ]),
      ).rejects.toThrow(/handlerVersion/);
    }
    await expect(
      pool.query("SELECT * FROM workhorse.enqueue_many_v1($1)", [JSON.stringify([request])]),
    ).rejects.toThrow(/enqueue_many_v2/);
    await expect(
      pool.query("SELECT workhorse.sync_schedule_definitions_internal_v1('test', $1)", [
        JSON.stringify([request]),
      ]),
    ).rejects.toThrow(/handlerVersion/);
  });

  it.each([true, false])(
    "treats adding or removing a pin as a conflict (pinned first: %s)",
    async (pinned) => {
      const plain = { idempotency: { key: "order" } };
      const versioned = { ...plain, handlerVersion: "blue" };
      const id = await queue.enqueue("ship", null, pinned ? versioned : plain);
      await expect(queue.enqueue("ship", null, pinned ? plain : versioned)).rejects.toMatchObject({
        existingTaskId: id,
        conflictingFields: ["handlerVersion"],
      });
    },
  );
});
