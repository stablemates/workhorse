import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  MAX_EXTERNAL_WAIT_ACTOR_CHARACTERS,
  MAX_EXTERNAL_WAIT_NAME_CHARACTERS,
  SignalIdempotencyConflictError,
  SignalReceiveConflictError,
  SignalWaitLimitExceededError,
  SignalWaitConflictError,
  SignalWaitLeaseLostError,
  type Queryable,
  Worker,
} from "../src/index.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { pool, queue, admin, adminAudit, waitForDatabaseCondition } = createIntegrationTestContext(
  import.meta.url,
);

describe("signals", () => {
  it("rejects names the dashboard would normalize to another identity", async () => {
    const id = await queue.enqueue("signal-name", {});
    const claimed = await queue.claim("signal-name-worker");
    await expect(queue.waitForSignal(claimed!, "signal-name-worker", " approval ")).rejects.toThrow(
      /leading or trailing whitespace/,
    );
    await queue.cancel(id);
  });

  it("counts a name and an actor in code points, as PostgreSQL does", async () => {
    // Each emoji is one code point and two UTF-16 code units.
    const name = "🔔".repeat(MAX_EXTERNAL_WAIT_NAME_CHARACTERS);
    const actor = "🧑".repeat(MAX_EXTERNAL_WAIT_ACTOR_CHARACTERS);
    const id = await queue.enqueue("signal-code-points", {});
    const claimed = await queue.claim("signal-code-points-worker");

    await expect(
      queue.waitForSignal(claimed!, "signal-code-points-worker", `${name}🔔`),
    ).rejects.toThrow(RangeError);
    await expect(
      queue.waitForSignal(claimed!, "signal-code-points-worker", name),
    ).resolves.toMatchObject({ status: "waiting" });
    await expect(
      queue.sendSignal(
        id,
        name,
        { approved: true },
        { idempotencyKey: "signal-code-points-long", requestedBy: `${actor}🧑` },
      ),
    ).rejects.toThrow(RangeError);
    await expect(
      queue.sendSignal(
        id,
        name,
        { approved: true },
        { idempotencyKey: "signal-code-points", requestedBy: actor },
      ),
    ).resolves.toMatchObject({ status: "delivered", payload: { approved: true } });
  });

  it("distinguishes an existing wait from a lost lease", async () => {
    const id = await queue.enqueue("signal-concurrent-wait", {});
    const claimed = await queue.claim("signal-concurrent-wait-worker");
    const declarations = await Promise.allSettled([
      queue.waitForSignal(claimed!, "signal-concurrent-wait-worker", "approval"),
      queue.waitForSignal(claimed!, "signal-concurrent-wait-worker", "approval"),
    ]);

    expect(declarations).toEqual(
      expect.arrayContaining([
        { status: "fulfilled", value: { status: "waiting", payload: null } },
        { status: "rejected", reason: expect.any(SignalWaitConflictError) },
      ]),
    );
    await queue.cancel(id);
  });

  it("does not let another stale generation masquerade as the pending wait owner", async () => {
    const id = await queue.enqueue("signal-pending-owner", {});
    const claimed = await queue.claim("signal-pending-owner-worker");
    await expect(
      queue.waitForSignal(claimed!, "signal-pending-owner-worker", "approval"),
    ).resolves.toMatchObject({ status: "waiting" });

    await expect(
      queue.waitForSignal(
        { ...claimed!, fenceToken: claimed!.fenceToken + 1n },
        "signal-pending-owner-worker",
        "approval",
      ),
    ).rejects.toBeInstanceOf(SignalWaitLeaseLostError);
    await queue.cancel(id);
  });

  it("lists actionable signal waits through the public read API", async () => {
    const id = await queue.enqueue("signal-list", {});
    const worker = new Worker(queue, { workerName: "signal-list-worker" }).handle(
      "signal-list",
      async (_payload, context) => context.waitForSignal("approval"),
    );

    expect(await worker.runOnce()).toBe(true);
    const secondId = await queue.enqueue("signal-list", {});
    expect(await worker.runOnce()).toBe(true);

    const firstPage = await admin.listSignalWaits({ limit: 1 });
    expect(firstPage).toEqual({
      items: [
        {
          taskId: id,
          queue: "default",
          taskType: "signal-list",
          name: "approval",
          attempt: 1,
          createdAt: expect.any(Date),
          deadlineAt: expect.any(Date),
        },
      ],
      nextCursor: { createdAt: expect.any(String), taskId: id, name: "approval" },
    });
    await expect(
      admin.listSignalWaits({ limit: 1, cursor: firstPage.nextCursor! }),
    ).resolves.toEqual({
      items: [expect.objectContaining({ taskId: secondId, name: "approval" })],
      nextCursor: null,
    });

    await queue.sendSignal(
      id,
      "approval",
      { approved: true },
      { idempotencyKey: "signal-list-delivery", requestedBy: "operator" },
    );
    await queue.sendSignal(
      secondId,
      "approval",
      { approved: true },
      { idempotencyKey: "signal-list-delivery-2", requestedBy: "operator" },
    );
    await expect(admin.listSignalWaits()).resolves.toEqual({ items: [], nextCursor: null });
  });

  it("resumes one waiting execution with the retained signal payload", async () => {
    const id = await queue.enqueue("signal-order", { orderId: "order-1" });
    const worker = new Worker(queue, { workerName: "signal-worker" }).handle(
      "signal-order",
      async (_payload, context) => {
        const signal = await context.waitForSignal<{ approved: boolean }>("approval");
        return { signal };
      },
    );

    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(id)).resolves.toMatchObject({ state: "scheduled" });

    await expect(
      queue.sendSignal(
        id,
        "approval",
        { approved: true },
        {
          idempotencyKey: "approval-request-1",
          requestedBy: "billing-service",
        },
      ),
    ).resolves.toMatchObject({ status: "delivered", payload: { approved: true } });

    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: "succeeded",
      result: { signal: { approved: true } },
    });
  });

  it("returns the retained delivery for an idempotent duplicate", async () => {
    const id = await queue.enqueue("signal-duplicate", {});
    const worker = new Worker(queue, { workerName: "signal-duplicate-worker" }).handle(
      "signal-duplicate",
      async (_payload, context) => context.waitForSignal("approval"),
    );
    expect(await worker.runOnce()).toBe(true);

    const request = { idempotencyKey: "same-delivery", requestedBy: "approval-service" };
    const first = await queue.sendSignal(id, "approval", { approved: true }, request);
    await expect(queue.sendSignal(id, "approval", { approved: true }, request)).resolves.toEqual({
      ...first,
      status: "duplicate",
    });

    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: "succeeded",
      result: { approved: true },
    });
  });

  it("rejects an early delivery but accepts an idempotent retry after the wait exists", async () => {
    const id = await queue.enqueue("signal-early", {});
    const request = { idempotencyKey: "early-retry", requestedBy: "webhook" };
    await expect(
      queue.sendSignal(id, "receipt", { received: true }, request),
    ).resolves.toMatchObject({ status: "not_waiting", payload: null });

    const worker = new Worker(queue, { workerName: "signal-early-worker" }).handle(
      "signal-early",
      async (_payload, context) => context.waitForSignal("receipt"),
    );
    expect(await worker.runOnce()).toBe(true);
    await expect(
      queue.sendSignal(id, "receipt", { received: true }, request),
    ).resolves.toMatchObject({ status: "delivered", payload: { received: true } });
  });

  it("serializes concurrent deliveries so exactly one payload wins", async () => {
    const id = await queue.enqueue("signal-race", {});
    const worker = new Worker(queue, { workerName: "signal-race-worker" }).handle(
      "signal-race",
      async (_payload, context) => context.waitForSignal("winner"),
    );
    expect(await worker.runOnce()).toBe(true);

    const results = await Promise.all([
      queue.sendSignal(
        id,
        "winner",
        { candidate: "a" },
        {
          idempotencyKey: "candidate-a",
          requestedBy: "service-a",
        },
      ),
      queue.sendSignal(
        id,
        "winner",
        { candidate: "b" },
        {
          idempotencyKey: "candidate-b",
          requestedBy: "service-b",
        },
      ),
    ]);
    const statuses = results.map((result) => result.status);
    expect(statuses).toHaveLength(2);
    expect(statuses).toEqual(expect.arrayContaining(["already_delivered", "delivered"]));
    const retained = results.find((result) => result.status === "delivered")!;
    expect(results[0]!.payload).toEqual(retained.payload);
    expect(results[1]!.payload).toEqual(retained.payload);
  });

  it("rejects a late second delivery after the resumed execution finishes", async () => {
    const id = await queue.enqueue("signal-late", {});
    const worker = new Worker(queue, { workerName: "signal-late-worker" }).handle(
      "signal-late",
      async (_payload, context) => context.waitForSignal("approval"),
    );
    expect(await worker.runOnce()).toBe(true);
    const timeout = await pool.query<{
      timeout_at: Date;
      runtime_deadline_at: Date;
      timeout_ms: number;
    }>(
      `SELECT signal.timeout_at, runtime.deadline_at AS runtime_deadline_at,
              extract(epoch FROM signal.timeout_at - signal.created_at) * 1000 AS timeout_ms
         FROM workhorse.task_signal_wait signal
         JOIN workhorse.task_runtime runtime ON runtime.task_id = signal.task_id
        WHERE signal.task_id = $1 AND signal.signal_name = 'approval'`,
      [id],
    );
    expect(timeout.rows[0]?.timeout_at).toEqual(timeout.rows[0]?.runtime_deadline_at);
    expect(Number(timeout.rows[0]?.timeout_ms)).toBeCloseTo(7 * 24 * 60 * 60 * 1_000, -2);

    await queue.sendSignal(
      id,
      "approval",
      { approved: true },
      {
        idempotencyKey: "first",
        requestedBy: "first-service",
      },
    );
    expect(await worker.runOnce()).toBe(true);

    await expect(
      queue.sendSignal(
        id,
        "approval",
        { approved: false },
        {
          idempotencyKey: "late",
          requestedBy: "late-service",
        },
      ),
    ).resolves.toMatchObject({
      status: "already_delivered",
      payload: { approved: true },
      deliveredBy: "first-service",
    });
  });

  it("rejects a changed request that reuses a retained idempotency key", async () => {
    const id = await queue.enqueue("signal-conflict", {});
    const worker = new Worker(queue, { workerName: "signal-conflict-worker" }).handle(
      "signal-conflict",
      async (_payload, context) => context.waitForSignal("approval"),
    );
    expect(await worker.runOnce()).toBe(true);
    const request = { idempotencyKey: "shared-key", requestedBy: "approver" };
    await queue.sendSignal(id, "approval", { approved: true }, request);

    await expect(
      queue.sendSignal(id, "approval", { approved: false }, request),
    ).rejects.toBeInstanceOf(SignalIdempotencyConflictError);
  });

  it("rejects a stale handler generation before it can declare a wait", async () => {
    const id = await queue.enqueue("signal-stale", {}, { maxAttempts: 2 });
    const stale = await queue.claim("signal-stale-worker", { leaseMs: 100 });
    await sleep(130);
    expect(await queue.recoverExpired()).toBe(1);

    await expect(
      queue.waitForSignal(stale!, "signal-stale-worker", "approval"),
    ).rejects.toMatchObject({ name: "SignalWaitLeaseLostError" });
    await expect(admin.getTask(id)).resolves.toMatchObject({ state: "ready", currentAttempt: 2 });
  });

  it("rejects delivery after cancellation closes the pending wait", async () => {
    const id = await queue.enqueue("signal-canceled", {});
    const worker = new Worker(queue, { workerName: "signal-canceled-worker" }).handle(
      "signal-canceled",
      async (_payload, context) => context.waitForSignal("approval"),
    );
    expect(await worker.runOnce()).toBe(true);
    await expect(queue.cancel(id, { requestedBy: "operator" })).resolves.toMatchObject({
      status: "canceled",
    });

    await expect(
      queue.sendSignal(
        id,
        "approval",
        { approved: true },
        {
          idempotencyKey: "after-cancel",
          requestedBy: "approval-service",
        },
      ),
    ).resolves.toMatchObject({ status: "stale", payload: null });
  });

  it("bounds payloads before delivery and excludes signal waits from timer health", async () => {
    const id = await queue.enqueue("signal-bounds", {});
    const worker = new Worker(queue, { workerName: "signal-bounds-worker" }).handle(
      "signal-bounds",
      async (_payload, context) => context.waitForSignal("approval"),
    );
    expect(await worker.runOnce()).toBe(true);

    await expect(
      queue.sendSignal(
        id,
        "approval",
        { data: "x".repeat(65_536) },
        {
          idempotencyKey: "oversized",
          requestedBy: "approval-service",
        },
      ),
    ).rejects.toThrow(/at most 65536 bytes/);
    await expect(queue.health()).resolves.toMatchObject({
      sleepingTasks: 0,
      overdueWaits: 0,
      nextWakeAt: null,
    });
  });

  it("replays a delivered signal after a later handler failure retries the attempt", async () => {
    const id = await queue.enqueue("signal-retry", {}, { maxAttempts: 2 });
    const worker = new Worker(queue, {
      workerName: "signal-retry-worker",
      retryDelayMs: 0,
    }).handle("signal-retry", async (_payload, context) => {
      const received = await context.waitForSignal<{ approved: boolean }>("approval");
      if (context.task.attempt === 1) throw new Error("fail after delivery");
      return received;
    });
    expect(await worker.runOnce()).toBe(true);
    await queue.sendSignal(
      id,
      "approval",
      { approved: true },
      {
        idempotencyKey: "retry-delivery",
        requestedBy: "approval-service",
      },
    );
    expect(await worker.runOnce()).toBe(true);
    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: "succeeded",
      currentAttempt: 2,
      result: { approved: true },
    });
  });

  it("redrives a failed signal consumer without copying its delivered signal", async () => {
    const sourceId = await queue.enqueue("signal-redrive", {}, { maxAttempts: 1 });
    const worker = new Worker(queue, { workerName: "signal-redrive-worker" }).handle(
      "signal-redrive",
      async (_payload, context) => {
        const received = await context.waitForSignal<{ approved: boolean }>("approval");
        if (context.task.id === sourceId) throw new Error("fail after source delivery");
        return received;
      },
    );

    await expect(worker.runOnce()).resolves.toBe(true);
    await queue.sendSignal(
      sourceId,
      "approval",
      { approved: true },
      { idempotencyKey: "signal-redrive-source", requestedBy: "approval-service" },
    );
    await expect(worker.runOnce()).resolves.toBe(true);
    await expect(admin.getTask(sourceId)).resolves.toMatchObject({ state: "failed" });

    const redrive = await admin.redrive(sourceId, {
      actor: "signal-test",
      reason: "retry signal workflow",
      requestId: `signal-redrive-${sourceId}`,
    });
    expect(redrive.status).toBe("redriven");
    const targetId = redrive.targetTaskId!;

    await expect(worker.runOnce()).resolves.toBe(true);
    await expect(admin.getTask(targetId)).resolves.toMatchObject({ state: "scheduled" });
    await queue.sendSignal(
      targetId,
      "approval",
      { approved: false },
      { idempotencyKey: "signal-redrive-target", requestedBy: "approval-service" },
    );
    await expect(worker.runOnce()).resolves.toBe(true);
    await expect(admin.getTask(targetId)).resolves.toMatchObject({
      state: "succeeded",
      result: { approved: false },
    });
  });

  it("records bounded attribution for accepted and rejected deliveries", async () => {
    const id = await queue.enqueue("signal-audit", {});
    await queue.sendSignal(
      id,
      "approval",
      { approved: false },
      {
        idempotencyKey: "too-soon",
        requestedBy: "early-service",
      },
    );
    const worker = new Worker(queue, { workerName: "signal-audit-worker" }).handle(
      "signal-audit",
      async (_payload, context) => context.waitForSignal("approval"),
    );
    expect(await worker.runOnce()).toBe(true);
    await queue.sendSignal(
      id,
      "approval",
      { approved: true },
      {
        idempotencyKey: "accepted",
        requestedBy: "authenticated-service",
      },
    );

    const timeline = await admin.getTaskTimeline(id);
    const events = timeline.items.filter((item) => item.kind === "event");
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          eventType: "signal_rejected",
          details: expect.objectContaining({
            reason: "not_waiting",
            requested_by: "early-service",
          }),
        }),
        expect.objectContaining({
          eventType: "signal_received",
          details: expect.objectContaining({ requested_by: "authenticated-service" }),
        }),
      ]),
    );
    expect(JSON.stringify(events)).not.toContain("too-soon");
    expect(JSON.stringify(events)).not.toContain('accepted"');
  });

  it("uses the PostgreSQL task deadline as the signal timeout", async () => {
    const deadline = new Date(Date.now() + 30_000);
    const id = await queue.enqueue("signal-timeout", {}, { deadline });
    const worker = new Worker(queue, { workerName: "signal-timeout-worker" }).handle(
      "signal-timeout",
      async (_payload, context) => context.waitForSignal("approval"),
    );
    expect(await worker.runOnce()).toBe(true);
    const stored = await pool.query<{ deadline_at: Date; timeout_at: Date }>(
      `SELECT runtime.deadline_at, signal.timeout_at
         FROM workhorse.task_runtime runtime
         JOIN workhorse.task_signal_wait signal ON signal.task_id = runtime.task_id
        WHERE runtime.task_id = $1`,
      [id],
    );
    expect(stored.rows).toEqual([{ deadline_at: deadline, timeout_at: deadline }]);

    // Move the durable PostgreSQL deadline rather than waiting on a narrow wall-clock window. The
    // equality above is the contract under test; this update only makes the timeout due now.
    await pool.query(
      `UPDATE workhorse.task_runtime
          SET deadline_at = clock_timestamp() - interval '1 millisecond'
        WHERE task_id = $1`,
      [id],
    );
    await queue.tick();

    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: "failed",
      error: expect.objectContaining({ name: "DeadlineExceeded" }),
    });
    await expect(
      queue.sendSignal(
        id,
        "approval",
        { approved: true },
        { idempotencyKey: "after-timeout", requestedBy: "approval-service" },
      ),
    ).resolves.toMatchObject({ status: "stale" });
  });

  it("fails an unanswered signal at the caller's shorter timeout", async () => {
    const id = await queue.enqueue("signal-custom-timeout", {});
    const worker = new Worker(queue, { workerName: "signal-custom-timeout-worker" }).handle(
      "signal-custom-timeout",
      async (_payload, context) => context.waitForSignal("approval", { timeoutMs: 100 }),
    );
    expect(await worker.runOnce()).toBe(true);
    await sleep(130);
    await queue.tick();

    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: "failed",
      error: expect.objectContaining({ name: "DeadlineExceeded" }),
    });
  });

  it("serializes cancellation against signal delivery", async () => {
    const id = await queue.enqueue("signal-cancel-race", {});
    const worker = new Worker(queue, { workerName: "signal-cancel-race-worker" }).handle(
      "signal-cancel-race",
      async (_payload, context) => context.waitForSignal("approval"),
    );
    expect(await worker.runOnce()).toBe(true);

    const [cancellation, delivery] = await Promise.all([
      queue.cancel(id, { requestedBy: "operator" }),
      queue.sendSignal(
        id,
        "approval",
        { approved: true },
        { idempotencyKey: "racing-delivery", requestedBy: "service" },
      ),
    ]);
    expect(cancellation.status).toBe("canceled");
    expect(["delivered", "stale"]).toContain(delivery.status);
    await expect(admin.getTask(id)).resolves.toMatchObject({ state: "canceled" });
  });
});

const send = (version: 1 | 2, taskId: string, key: string, client: Queryable = pool) =>
  client
    .query<{ status: string }>(
      `SELECT status FROM workhorse.send_signal_v${version}($1, 'approval', $2::jsonb, $3, 'review-service')`,
      [taskId, JSON.stringify({ approved: true }), key],
    )
    .then(({ rows }) => rows[0]!.status);
const rejections = async (taskId: string) =>
  (
    await pool.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM workhorse.task_event
        WHERE task_id = $1 AND event_type = 'signal_rejected'`,
      [taskId],
    )
  ).rows[0]!.count;
const failTerminally = async (queueName: string, workerId: string) => {
  const task = (await queue.claim(workerId, { queue: queueName }))!;
  await pool.query(`SELECT workhorse.fail_v1($1, $2, $3, $4::jsonb, -1)`, [
    task.id,
    workerId,
    task.fenceToken.toString(),
    JSON.stringify({ name: "Error", message: "boom" }),
  ]);
};
// Wait until the backend is blocked on a lock that another session holds.
const waitForLock = (pid: number) =>
  waitForDatabaseCondition(async () => {
    const { rows } = await pool.query<{ waiting: boolean }>(
      "SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = $1",
      [pid],
    );
    return rows[0]?.waiting === true;
  });

describe("signal inbox", () => {
  const handlerVersion = "inbox-v1";
  const request = { idempotencyKey: "first-key", requestedBy: "reviewer" };
  const post = (id: string, key: string, name = "review") =>
    queue.sendInboxSignal(id, name, { key }, { ...request, idempotencyKey: key }, "inbox-v1");

  it("refuses absent and unversioned routes without reserving a name", async () => {
    const id = await queue.enqueue("legacy", {});
    await expect(post("00000000-0000-4000-8000-000000000000", "first")).resolves.toBe("not_found");
    await expect(post(id, "first")).resolves.toBe("stale");
    const task = (await queue.claim("compatible", {
      handlerVersions: { legacy: handlerVersion },
    }))!;
    await expect(queue.receiveSignal(task, "wrong", "review", "first")).rejects.toBeInstanceOf(
      SignalWaitLeaseLostError,
    );
    await expect(queue.receiveSignal(task, "compatible", "review", "first")).rejects.toBeInstanceOf(
      SignalReceiveConflictError,
    );
    expect(
      (await pool.query("SELECT FROM workhorse.task_signal_inbox WHERE task_id=$1", [id])).rowCount,
    ).toBe(0);
    await expect(queue.waitForSignal(task, "compatible", "review")).resolves.toMatchObject({
      status: "waiting",
    });
    await expect(post(id, "first")).resolves.toBe("stale");
    expect((await queue.sendSignal(id, "review", 1, request)).status).toBe("delivered");
  });

  it("fails an unpinned receive on the first attempt instead of losing the lease", async () => {
    const id = await queue.enqueue("old", {}, { maxAttempts: 3 });
    const worker = new Worker(queue).handleVersioned("old", handlerVersion, (_, context) =>
      context.receiveSignal("review", "first"),
    );
    expect(await worker.runOnce()).toBe(true);
    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: "failed",
      currentAttempt: 1,
      error: { name: "SignalReceiveConflictError" },
    });
  });

  it("checks the exact route before admission, duplicate detection and wake", async () => {
    const version = "Café";
    const id = await queue.enqueue("routed", {}, { handlerVersion: version });
    const sendVersion = (expected: string, key = "early") =>
      queue.sendInboxSignal(id, "review", key, { ...request, idempotencyKey: key }, expected);
    await expect(
      pool.query(
        "SELECT * FROM workhorse.send_inbox_signal_v1($1,'review','1','key','sender',NULL)",
        [id],
      ),
    ).rejects.toThrow(/expected handler version/);
    for (const wrong of ["café", "Cafe\u0301", "Café "])
      expect(await sendVersion(wrong)).toBe("stale");
    const rows = () =>
      pool.query(
        "SELECT receive_id, payload FROM workhorse.task_signal_inbox WHERE task_id=$1 ORDER BY position",
        [id],
      );
    expect((await rows()).rows).toEqual([]);
    expect(await sendVersion(version)).toBe("accepted");
    expect(await sendVersion("café")).toBe("stale");
    expect(await sendVersion(version)).toBe("duplicate");
    const legacy = () =>
      pool.query("SELECT task_id FROM workhorse.claim_many_v2('default','old',1,30000,'{routed}')");
    expect((await legacy()).rows).toEqual([]);
    const claim = (worker: string, route: string) =>
      queue.claim(worker, { handlerVersions: { routed: route } });
    expect(await claim("other", "café")).toBeNull();
    const first = (await claim("first", version))!;
    await expect(queue.receiveSignal(first, "other", "review", "a")).rejects.toBeInstanceOf(
      SignalWaitLeaseLostError,
    );
    expect(await queue.receiveSignal(first, "first", "review", "a")).toMatchObject({
      payload: "early",
    });
    await queue.receiveSignal(first, "first", "review", "b");
    await expect(queue.receiveSignal(first, "first", "review", "b")).rejects.toBeInstanceOf(
      SignalWaitConflictError,
    );
    expect(await sendVersion("café", "late")).toBe("stale");
    expect(
      (
        await pool.query(
          "SELECT state, (SELECT count(*)::integer FROM workhorse.task_event WHERE task_id=$1 AND event_type='signal_received') AS received FROM workhorse.task_runtime WHERE task_id=$1",
          [id],
        )
      ).rows,
    ).toEqual([{ state: "scheduled", received: 1 }]);
    expect((await rows()).rows).toEqual([
      { receive_id: "a", payload: "early" },
      { receive_id: "b", payload: null },
    ]);
    expect(await claim("second", version)).toBeNull();
    expect(await sendVersion(version, "late")).toBe("accepted");
    expect((await legacy()).rows).toEqual([]);
    expect(await claim("other", "café")).toBeNull();
    const resumed = (await claim("second", version))!;
    await expect(queue.receiveSignal(first, "first", "review", "a")).rejects.toBeInstanceOf(
      SignalWaitLeaseLostError,
    );
    expect(await queue.receiveSignal(resumed, "second", "review", "a")).toMatchObject({
      payload: "early",
    });
    expect(await queue.receiveSignal(resumed, "second", "review", "b")).toMatchObject({
      payload: "late",
    });
  });

  it("rolls back admission and the idempotency key with the caller's transaction", async () => {
    const id = await queue.enqueue("transactional-inbox", {}, { handlerVersion });
    const client = await pool.connect();
    try {
      await client.query("CREATE TEMP TABLE caller_receipt (task_id uuid PRIMARY KEY)");
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query("INSERT INTO caller_receipt VALUES ($1)", [id]);
      const tx = queue.forDatabase(client);
      expect(await tx.sendInboxSignal(id, "review", 1, request, "inbox-v1")).toBe("accepted");
      expect(
        (
          await client.query(
            "SELECT FROM workhorse.task_signal_inbox JOIN caller_receipt USING (task_id) WHERE task_id=$1",
            [id],
          )
        ).rowCount,
      ).toBe(1);
      await client.query("ROLLBACK");
      expect((await client.query("SELECT FROM caller_receipt")).rowCount).toBe(0);
    } finally {
      await client.query("ROLLBACK");
      client.release(true);
    }
    expect(await queue.sendInboxSignal(id, "review", 2, request, "inbox-v1")).toBe("accepted");
  });

  it("rolls back a wake, its assignment and the send event together", async () => {
    const id = await queue.enqueue("rollback-wake", {}, { handlerVersion });
    const owner = (await queue.claim("worker", {
      handlerVersions: { "rollback-wake": handlerVersion },
    }))!;
    await queue.receiveSignal(owner, "worker", "review", "first");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const sent = await client.query(
        "SELECT status FROM workhorse.send_inbox_signal_v1($1,'review','1','one','reviewer','inbox-v1')",
        [id],
      );
      expect(sent.rows).toEqual([{ status: "accepted" }]);
      expect(
        (await client.query("SELECT state FROM workhorse.task_runtime WHERE task_id=$1", [id]))
          .rows,
      ).toEqual([{ state: "ready" }]);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(
      (
        await pool.query(
          `SELECT state, wait_name, sent_at, consumed_at,
        EXISTS (SELECT FROM workhorse.task_event WHERE task_id=$1 AND event_type='signal_received') AS received
        FROM workhorse.task_runtime JOIN workhorse.task_signal_inbox USING(task_id) WHERE task_id=$1`,
          [id],
        )
      ).rows,
    ).toEqual([
      { state: "scheduled", wait_name: "first", sent_at: null, consumed_at: null, received: false },
    ]);
    expect(await post(id, "one")).toBe("accepted");
  });

  it("refuses a fixed snapshot for admission and assignment", async () => {
    const id = await queue.enqueue("isolation", {}, { handlerVersion });
    const task = (await queue.claim("worker", { handlerVersions: { isolation: handlerVersion } }))!;
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      await expect(
        client.query(
          "SELECT * FROM workhorse.send_inbox_signal_v1($1,'review','1','key','sender','inbox-v1')",
          [id],
        ),
      ).rejects.toMatchObject({ code: "0A000" });
      await client.query("ROLLBACK");
      await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      await expect(
        client.query("SELECT * FROM workhorse.receive_signal_v1($1,'worker',$2,'review','first')", [
          id,
          task.fenceToken,
        ]),
      ).rejects.toMatchObject({ code: "0A000" });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("records an inbox delivery with an attempt only while that attempt is open", async () => {
    const id = await queue.enqueue("history", {}, { handlerVersion, maxAttempts: 2 });
    const claim = () => queue.claim("worker", { handlerVersions: { history: handlerVersion } });
    const sendAt = async (stage: string) => expect(await post(id, stage, stage)).toBe("accepted");
    await sendAt("before-claim");
    const first = (await claim())!;
    await sendAt("active");
    expect(await queue.receiveSignal(first, "worker", "wake", "answer")).toMatchObject({
      status: "waiting",
    });
    await sendAt("suspended");
    await sendAt("wake");
    await sendAt("ready-to-resume");
    const resumed = (await claim())!;
    expect(resumed.attempt).toBe(1);
    expect(await queue.fail(resumed, "worker", new Error("retry"), 0)).toBe("ready");
    await sendAt("before-retry");
    expect((await claim())?.attempt).toBe(2);
    await sendAt("retried");

    const timeline = await admin.getTaskTimeline(id);
    expect(
      timeline.items.filter(
        (item) => item.kind === "event" && item.eventType === "signal_received",
      ),
    ).toMatchObject([
      { attempt: 2, details: { name: "retried" } },
      { attempt: null, details: { name: "before-retry" } },
      { attempt: 1, details: { name: "ready-to-resume" } },
      { attempt: 1, details: { name: "wake", receive_id: "answer" } },
      { attempt: 1, details: { name: "suspended" } },
      { attempt: 1, details: { name: "active" } },
      { attempt: null, details: { name: "before-claim" } },
    ]);
  });

  it("sees a committed send after acquiring the runtime lock", async () => {
    const id = await queue.enqueue("inbox-lock", {}, { handlerVersion });
    const task = (await queue.claim("worker", {
      handlerVersions: { "inbox-lock": handlerVersion },
    }))!;
    expect(task.id).toBe(id);
    const sender = await pool.connect();
    const reader = await pool.connect();
    try {
      const pid = (await reader.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await sender.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await reader.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await reader.query("SET LOCAL statement_timeout = '5s'");
      expect(
        await queue.forDatabase(sender).sendInboxSignal(id, "review", 1, request, handlerVersion),
      ).toBe("accepted");
      const [received, committed] = await Promise.allSettled([
        reader.query("SELECT * FROM workhorse.receive_signal_v1($1,'worker',$2,'review','first')", [
          id,
          task.fenceToken,
        ]),
        waitForLock(pid).then(async () => {
          const blockers = await sender.query(
            "SELECT pg_backend_pid() = ANY(pg_blocking_pids($1)) AS blocked",
            [pid],
          );
          expect(blockers.rows).toEqual([{ blocked: true }]);
          await sender.query("COMMIT");
        }),
      ]);
      if (committed.status === "rejected") throw committed.reason;
      if (received.status === "rejected") throw received.reason;
      expect(received.value.rows).toEqual([{ status: "delivered", payload: 1 }]);
      await reader.query("COMMIT");
    } finally {
      await sender.query("ROLLBACK");
      await reader.query("ROLLBACK");
      sender.release();
      reader.release();
    }
    const result = await pool.query(
      `SELECT state, wait_name, receive_id, consumed_at IS NOT NULL AS assigned,
              EXISTS (SELECT FROM workhorse.task_event WHERE task_id=$1 AND event_type='signal_waiting') AS suspended
         FROM workhorse.task_runtime JOIN workhorse.task_signal_inbox USING (task_id) WHERE task_id=$1`,
      [id],
    );
    expect(result.rows).toEqual([
      { state: "active", wait_name: null, receive_id: "first", assigned: true, suspended: false },
    ]);
  });

  it("orders distinct sends, scopes keys by mailbox and preserves the first actor", async () => {
    const id = await queue.enqueue("inbox", {}, { handlerVersion });
    expect((await queue.sendSignal(id, "review", null, request)).status).toBe("not_waiting");
    expect(await Promise.all([post(id, "one"), post(id, "one")])).toEqual(
      expect.arrayContaining(["accepted", "duplicate"]),
    );
    await expect(post(id, "two")).resolves.toBe("accepted");
    await expect(post(id, "one", "other")).resolves.toBe("accepted");
    await expect(
      queue.sendInboxSignal(
        id,
        "review",
        { key: "one" },
        { idempotencyKey: "one", requestedBy: "other" },
        "inbox-v1",
      ),
    ).rejects.toBeInstanceOf(SignalIdempotencyConflictError);
    const task = (await queue.claim("worker", { handlerVersions: { inbox: handlerVersion } }))!;
    await expect(queue.waitForSignal(task, "worker", "review")).rejects.toBeInstanceOf(
      SignalWaitConflictError,
    );
    const read = (key: string) => queue.receiveSignal(task, "worker", "review", key);
    expect(await Promise.all([read("a"), read("a")])).toEqual(
      Array.from({ length: 2 }, () => ({ status: "delivered", payload: { key: "one" } })),
    );
    await expect(queue.receiveSignal(task, "worker", "other", "a")).rejects.toBeInstanceOf(
      SignalReceiveConflictError,
    );
    await expect(read("b")).resolves.toEqual({ status: "delivered", payload: { key: "two" } });
    const events = await pool.query(
      `SELECT details FROM workhorse.task_event WHERE task_id = $1 AND event_type = 'signal_replayed'`,
      [id],
    );
    expect(events.rows).toEqual([{ details: { mode: "inbox", name: "review", receive_id: "a" } }]);
    const { rows } = await pool.query(
      "SELECT requested_by, receive_id FROM workhorse.task_signal_inbox WHERE task_id = $1 ORDER BY position",
      [id],
    );
    expect(rows).toEqual(
      ["a", "b", null].map((receive_id) => ({ requested_by: "reviewer", receive_id })),
    );
  });

  it("serializes the first inbox send against a legacy wait for the same name", async () => {
    const id = await queue.enqueue("modes", {}, { handlerVersion });
    const task = (await queue.claim("worker", { handlerVersions: { modes: handlerVersion } }))!;
    const [sent, wait] = await Promise.all([
      post(id, "first"),
      queue.waitForSignal(task, "worker", "review").catch((error: unknown) => {
        if (!(error instanceof SignalWaitConflictError)) throw error;
        return { status: "conflict" };
      }),
    ]);
    expect([
      ["accepted", "conflict"],
      ["stale", "waiting"],
    ]).toContainEqual([sent, wait.status]);
    expect((await queue.sendSignal(id, "review", null, request)).status).toBe(
      sent === "accepted" ? "not_waiting" : "delivered",
    );
  });

  it("keeps the legacy retry policy for a wait on an inbox name", async () => {
    const id = await queue.enqueue("legacy-retry", {}, { handlerVersion, maxAttempts: 2 });
    expect(await post(id, "first")).toBe("accepted");
    const worker = new Worker(queue, { retryDelayMs: 0 }).handleVersioned(
      "legacy-retry",
      handlerVersion,
      async (_, context) => context.waitForSignal("review"),
    );
    await worker.runOnce();
    await expect(admin.getTask(id)).resolves.toMatchObject({ state: "ready", currentAttempt: 2 });
    await worker.runOnce();
    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: "failed",
      currentAttempt: 2,
      error: {
        name: "SignalWaitConflictError",
        message: expect.stringContaining("already waiting for delivery"),
      },
    });
  });

  it("suspends on the empty mailbox when the handler catches an overlapping conflict", async () => {
    const id = await queue.enqueue("overlap", {}, { handlerVersion });
    let conflict: unknown;
    const worker = new Worker(queue).handleVersioned(
      "overlap",
      handlerVersion,
      async (_, context) => {
        const first = context.receiveSignal("a", "r");
        await context.receiveSignal("b", "r").catch((error: unknown) => {
          conflict = error;
        });
        return first;
      },
    );
    await worker.runOnce();
    expect(conflict).toBeInstanceOf(SignalReceiveConflictError);
    const pending = await pool.query(
      `SELECT state, mailbox, receive_id FROM workhorse.task_runtime
         JOIN workhorse.task_signal_inbox USING (task_id) WHERE task_id=$1 AND sent_at IS NULL`,
      [id],
    );
    expect(pending.rows).toEqual([{ state: "scheduled", mailbox: "a", receive_id: "r" }]);
  });

  it("shares overlapping reads by ID and rejects a different mailbox before issuing SQL", async () => {
    const id = await queue.enqueue("overlap", {}, { handlerVersion });
    await post(id, "one");
    const worker = new Worker(queue).handleVersioned(
      "overlap",
      handlerVersion,
      async (_, context) => {
        const first = context.receiveSignal("review", "same");
        const second = context.receiveSignal("review", "same");
        await expect(context.receiveSignal("other", "same")).rejects.toBeInstanceOf(
          SignalReceiveConflictError,
        );
        return Promise.all([first, second]);
      },
    );
    await worker.runOnce();
    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: "succeeded",
      result: [{ key: "one" }, { key: "one" }],
    });
    expect(
      (
        await pool.query(
          "SELECT FROM workhorse.task_event WHERE task_id=$1 AND event_type='signal_replayed'",
          [id],
        )
      ).rowCount,
    ).toBe(0);
  });

  it("does not count an inbox receive as a timer with the same name", async () => {
    await queue.enqueue("timer", {}, { handlerVersion });
    const task = (await queue.claim("worker", { handlerVersions: { timer: handlerVersion } }))!;
    await queue.scheduleWait(task, "worker", "first", { wakeAt: new Date(0) });
    await queue.receiveSignal(task, "worker", "review", "first");
    await expect(queue.health()).resolves.toMatchObject({
      sleepingTasks: 0,
      externalWaits: { pendingSignals: 1 },
    });
    const pages = await pool.query(`
      SELECT workhorse.dashboard_tasks_v1('{}')->'tasks'->0 AS task
      UNION ALL
      SELECT workhorse.dashboard_tasks_cursor_v1('{}')->'tasks'->0 AS task`);
    for (const { task: item } of pages.rows) {
      expect(item).toMatchObject({ id: task.id, wakeAt: null, wait: null, signalWait: null });
    }
    const filtered = await pool.query(`
      SELECT workhorse.dashboard_tasks_v1('{"filter":"waiting"}')->'tasks' AS tasks
      UNION ALL
      SELECT workhorse.dashboard_tasks_cursor_v1('{"filter":"waiting"}')->'tasks' AS tasks`);
    expect(filtered.rows).toEqual([{ tasks: [] }, { tasks: [] }]);
  });

  it("keeps the reservation through promotion and run now until the matching send", async () => {
    const id = await queue.enqueue("reserved", {}, { handlerVersion });
    const claim = () => queue.claim("worker", { handlerVersions: { reserved: handlerVersion } });
    const first = (await claim())!;
    await queue.receiveSignal(first, "worker", "review", "answer");
    expect(await post(id, "unrelated", "other")).toBe("accepted");
    expect((await pool.query("SELECT workhorse.promote_v1() AS promoted")).rows).toEqual([
      { promoted: 0 },
    ]);
    expect(await admin.runTaskNow(id, adminAudit())).toMatchObject({
      status: "waiting",
      state: "scheduled",
    });
    expect(await claim()).toBeNull();
    expect(await post(id, "matching")).toBe("accepted");
    const resumed = (await claim())!;
    expect(await queue.receiveSignal(resumed, "worker", "review", "answer")).toEqual({
      status: "delivered",
      payload: { key: "matching" },
    });
    expect(await queue.receiveSignal(resumed, "worker", "review", "next")).toMatchObject({
      status: "waiting",
    });
  });

  it("keeps permit diagnostics and attributes a later inbox wait with the same marker", async () => {
    await queue.syncBudgets("accounts", [
      { name: "provider", rate: { limit: 1, intervalMs: 60_000, burst: 2 } },
    ]);
    const id = await queue.enqueue(
      "permit-inbox",
      {},
      { handlerVersion, budget: "own", budgetCost: 2 },
    );
    const task = (await queue.claim("permit-owner", {
      handlerVersions: { "permit-inbox": handlerVersion },
    }))!;
    expect(
      (
        await pool.query(
          "SELECT details FROM workhorse.task_event WHERE task_id=$1 AND event_type='claimed'",
          [id],
        )
      ).rows[0].details,
    ).toMatchObject({ claim_budget: { name: "own", cost: 2 } });
    const marker = `permit:${task.fenceToken}`;
    await pool.query("SELECT * FROM workhorse.cooldown_v1($1,'permit-owner',$2,'provider',60000)", [
      id,
      task.fenceToken,
    ]);
    expect(
      (
        await pool.query(
          "SELECT status FROM workhorse.checkpoint_permit_v1($1,'permit-owner',$2,'write',NULL,'provider',2,true)",
          [id, task.fenceToken],
        )
      ).rows,
    ).toEqual([{ status: "scheduled" }]);
    expect(await post(id, "early", marker)).toBe("accepted");
    expect(
      (
        await pool.query(
          `SELECT runtime.wait_name, runtime.budget_cost, permit.worker_id, permit.cost
      FROM workhorse.dashboard_checkpoint_permit_v1 permit JOIN workhorse.task_runtime runtime USING (task_id)
      WHERE runtime.task_id=$1 AND runtime.run_at=permit.wake_at`,
          [id],
        )
      ).rows,
    ).toEqual([{ wait_name: marker, budget_cost: 2, worker_id: "permit-owner", cost: 2 }]);
    await expect(queue.health()).resolves.toMatchObject({ externalWaits: { pendingSignals: 0 } });
    await pool.query("UPDATE workhorse.task_runtime SET run_at=now() WHERE task_id=$1", [id]);
    expect(await queue.promote()).toBe(1);
    const resumed = (await queue.claim("inbox-owner", {
      handlerVersions: { "permit-inbox": handlerVersion },
    }))!;
    await expect(
      queue.receiveSignal(resumed, "inbox-owner", marker, "early"),
    ).resolves.toMatchObject({ payload: { key: "early" } });
    await queue.receiveSignal(resumed, "inbox-owner", "review", marker);
    expect(
      (
        await pool.query("SELECT FROM workhorse.dashboard_checkpoint_permit_v1 WHERE task_id=$1", [
          id,
        ])
      ).rowCount,
    ).toBe(0);
    await expect(queue.health()).resolves.toMatchObject({ externalWaits: { pendingSignals: 1 } });
    await queue.cancel(id);
    expect(
      (
        await pool.query(
          "SELECT worker_id, outcome FROM workhorse.attempt_history WHERE task_id=$1",
          [id],
        )
      ).rows,
    ).toEqual([{ worker_id: "inbox-owner", outcome: "canceled" }]);
  });

  it("assigns each buffered signal once when two receive IDs race", async () => {
    const id = await queue.enqueue("race-buffer", {}, { handlerVersion });
    await post(id, "one");
    await post(id, "two");
    const task = (await queue.claim("worker", {
      handlerVersions: { "race-buffer": handlerVersion },
    }))!;
    const read = (key: string) => queue.receiveSignal(task, "worker", "review", key);
    const results = await Promise.all([read("a"), read("b")]);
    expect(results.map((result) => result.payload)).toEqual(
      expect.arrayContaining([{ key: "one" }, { key: "two" }]),
    );
    expect(await Promise.all([read("b"), read("a")])).toEqual([results[1], results[0]]);
  });

  it("reserves one empty receive and fences the concurrent loser", async () => {
    const id = await queue.enqueue("two-receives", {}, { handlerVersion });
    const task = (await queue.claim("worker", {
      handlerVersions: { "two-receives": handlerVersion },
    }))!;
    const results = await Promise.allSettled(
      ["first", "second"].map((key) => queue.receiveSignal(task, "worker", "review", key)),
    );
    expect(results).toEqual(
      expect.arrayContaining([
        { status: "fulfilled", value: { status: "waiting", payload: null } },
        { status: "rejected", reason: expect.any(SignalWaitLeaseLostError) },
      ]),
    );
    const winner = results[0]!.status === "fulfilled" ? "first" : "second";
    await expect(queue.receiveSignal(task, "worker", "review", winner)).rejects.toBeInstanceOf(
      SignalWaitConflictError,
    );
    const unread = async () =>
      (
        await pool.query(
          `SELECT payload FROM workhorse.task_signal_inbox WHERE task_id = $1 AND sent_at IS NOT NULL AND receive_id IS NULL`,
          [id],
        )
      ).rows;
    expect(await unread()).toEqual([]);
    await expect(post(id, "one")).resolves.toBe("accepted");
    expect(await unread()).toEqual([]);
    await expect(post(id, "two")).resolves.toBe("accepted");
    expect(await unread()).toEqual([{ payload: { key: "two" } }]);
    const resumed = (await queue.claim("next", {
      handlerVersions: { "two-receives": handlerVersion },
    }))!;
    await expect(queue.receiveSignal(resumed, "next", "review", winner)).resolves.toEqual({
      status: "delivered",
      payload: { key: "one" },
    });
  });

  it("binds a waiting receive only once and replays it after retry", async () => {
    const deadline = new Date(Date.now() + 3_600_000);
    const id = await queue.enqueue("retry-inbox", {}, { handlerVersion, maxAttempts: 2, deadline });
    const worker = new Worker(queue, { retryDelayMs: 0 }).handleVersioned(
      "retry-inbox",
      handlerVersion,
      async (_, context) => {
        const first = await context.receiveSignal("review", "first", { timeoutMs: 60_000 });
        if (context.task.attempt === 1) throw new Error("retry after receive");
        return [first, await context.receiveSignal("review", "second")];
      },
    );
    await worker.runOnce();
    await expect(queue.health()).resolves.toMatchObject({
      externalWaits: { pendingSignals: 1 },
      sleepingTasks: 0,
    });
    expect((await queue.sendSignal(id, "first", null, request)).status).toBe("not_waiting");
    expect(await post(id, "one", "unrelated")).toBe("accepted");
    expect(await worker.runOnce()).toBe(false);
    expect(await Promise.all([post(id, "one"), post(id, "two")])).toEqual(["accepted", "accepted"]);
    expect(
      (await pool.query("SELECT deadline_at FROM workhorse.task_runtime WHERE task_id=$1", [id]))
        .rows[0].deadline_at,
    ).toEqual(deadline);
    const { rows } = await pool.query(
      "SELECT payload FROM workhorse.task_signal_inbox WHERE task_id=$1 AND mailbox='review' ORDER BY position",
      [id],
    );
    await worker.runOnce();
    await worker.runOnce();
    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: "succeeded",
      currentAttempt: 2,
      result: rows.map((row) => row.payload),
    });
    await expect(post(id, "one")).resolves.toBe("stale");
  });

  it("retains the waiting worker on timeout and excludes a late sender before cleanup", async () => {
    const id = await queue.enqueue("timeout", {}, { handlerVersion });
    expect(await post(id, "early", "other")).toBe("accepted");
    const task = (await queue.claim("worker", { handlerVersions: { timeout: handlerVersion } }))!;
    await queue.receiveSignal(task, "worker", "review", "first", { timeoutMs: 5 });
    await waitForDatabaseCondition(async () => (await queue.health()).externalWaits.overdue === 1);
    await expect(post(id, "early", "other")).resolves.toBe("stale");
    await expect(post(id, "late")).resolves.toBe("stale");
    await queue.tick();
    await expect(admin.getTask(id)).resolves.toMatchObject({
      state: "failed",
      error: { name: "DeadlineExceeded" },
    });
    expect(
      (
        await pool.query(
          "SELECT worker_id, outcome FROM workhorse.attempt_history WHERE task_id=$1",
          [id],
        )
      ).rows,
    ).toEqual([{ worker_id: "worker", outcome: "deadline_exceeded" }]);
    const redrive = await admin.redrive(id, { actor: "test", reason: "new task", requestId: id });
    expect(redrive.status).toBe("redriven");
    expect(
      (
        await pool.query("SELECT 1 FROM workhorse.task_signal_inbox WHERE task_id=$1", [
          redrive.targetTaskId,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it("serializes cancellation with delivery and removes the inbox only with the task", async () => {
    const id = await queue.enqueue("cancel-inbox", {}, { handlerVersion });
    const task = (await queue.claim("worker", {
      handlerVersions: { "cancel-inbox": handlerVersion },
    }))!;
    await queue.receiveSignal(task, "worker", "review", "first");
    const [canceled, sent] = await Promise.all([queue.cancel(id), post(id, "cancel")]);
    expect(canceled.status).toBe("canceled");
    expect(["accepted", "stale"]).toContain(sent);
    expect(
      (
        await pool.query(
          "SELECT worker_id, outcome FROM workhorse.attempt_history WHERE task_id=$1",
          [id],
        )
      ).rows,
    ).toEqual([{ worker_id: "worker", outcome: "canceled" }]);
    const count = async () =>
      (await pool.query("SELECT 1 FROM workhorse.task_signal_inbox WHERE task_id=$1", [id]))
        .rowCount;
    expect(await count()).toBe(1);
    await pool.query("SELECT workhorse.prune_terminal_tasks_v1(now(),now(),now(),10)");
    expect(await count()).toBe(1);
    await pool.query("DELETE FROM workhorse.task_event WHERE task_id=$1", [id]);
    await pool.query("DELETE FROM workhorse.attempt_history WHERE task_id=$1", [id]);
    await pool.query("SELECT workhorse.prune_terminal_tasks_v1(now(),now(),now(),10)");
    expect(await count()).toBe(0);
    await expect(post(id, "late")).resolves.toBe("not_found");
  });

  it("rejects a receive that loses its fence while it waits for the runtime lock", async () => {
    const id = await queue.enqueue("race", {}, { handlerVersion });
    const task = (await queue.claim("worker", { handlerVersions: { race: handlerVersion } }))!;
    await post(id, "one");
    const owner = await pool.connect();
    const reader = await pool.connect();
    try {
      const pid = (await reader.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await owner.query("BEGIN");
      await owner.query("SELECT FROM workhorse.task_runtime WHERE task_id = $1 FOR UPDATE", [id]);
      const pending = reader.query(
        "SELECT status FROM workhorse.receive_signal_v1($1,'worker',$2,'review','first')",
        [id, task.fenceToken],
      );
      await waitForLock(pid);
      await owner.query("SELECT * FROM workhorse.cancel_v1($1)", [id]);
      await owner.query("COMMIT");
      expect((await pending).rows).toEqual([{ status: "stale" }]);
    } finally {
      await owner.query("ROLLBACK");
      owner.release();
      reader.release();
    }
    expect(
      (
        await pool.query("SELECT receive_id FROM workhorse.task_signal_inbox WHERE task_id=$1", [
          id,
        ])
      ).rows,
    ).toEqual([{ receive_id: null }]);
    await expect(post(id, "late")).resolves.toBe("stale");
    await expect(post(id, "one")).resolves.toBe("duplicate");
  });

  it("reserves the last slot for a pending receive and keeps consumed slots", async () => {
    const id = await queue.enqueue("capacity", {}, { handlerVersion });
    await pool.query(
      `INSERT INTO workhorse.task_signal_inbox(task_id,mailbox,idempotency_key_hash,payload,requested_by,sent_at)
      SELECT $1,'other',workhorse.idempotency_key_hash_v1('fixture', number::text),'null','fixture',now() FROM generate_series(1,999) number`,
      [id],
    );
    const task = (await queue.claim("worker", { handlerVersions: { capacity: handlerVersion } }))!;
    await queue.receiveSignal(task, "worker", "review", "first");
    await expect(post(id, "overflow", "other")).resolves.toBe("limit_exceeded");
    await expect(post(id, "last")).resolves.toBe("accepted");
    await expect(post(id, "last")).resolves.toBe("duplicate");
    const resumed = (await queue.claim("next", { handlerVersions: { capacity: handlerVersion } }))!;
    await expect(queue.receiveSignal(resumed, "next", "review", "first")).resolves.toMatchObject({
      status: "delivered",
    });
    await expect(queue.receiveSignal(resumed, "next", "review", "second")).rejects.toBeInstanceOf(
      SignalWaitLimitExceededError,
    );
    expect(await queue.complete(resumed, "next", null)).toBe(true);
    await pool.query("DELETE FROM workhorse.task_event WHERE task_id=$1", [id]);
    await pool.query("DELETE FROM workhorse.attempt_history WHERE task_id=$1", [id]);
    await pool.query("SELECT workhorse.prune_terminal_tasks_v1(now(),now(),now(),10)");
    expect(
      (await pool.query("SELECT FROM workhorse.task_signal_inbox WHERE task_id=$1", [id])).rowCount,
    ).toBe(0);
  });

  it("refuses fast tasks and invalid or oversized requests", async () => {
    await admin.setQueueTier("fast-inbox", "fast", adminAudit("fast tier"));
    const id = await queue.enqueue("fast", {}, { handlerVersion, queue: "fast-inbox" });
    await expect(post(id, "fast")).resolves.toBe("stale");
    const fast = (await queue.claim("fast", {
      queue: "fast-inbox",
      handlerVersions: { fast: handlerVersion },
    }))!;
    expect(
      (
        await pool.query(
          "SELECT status FROM workhorse.receive_signal_v1($1,'fast',$2,'review','first')",
          [id, fast.fenceToken],
        )
      ).rows,
    ).toEqual([{ status: "stale" }]);
    expect(
      (await pool.query("SELECT FROM workhorse.task_signal_inbox WHERE task_id=$1", [id])).rowCount,
    ).toBe(0);
    for (const version of ["", "v\0", "\ud800", "🔔".repeat(65)]) {
      await expect(queue.sendInboxSignal(id, "review", null, request, version)).rejects.toThrow(
        /256/,
      );
    }
    await expect(
      queue.sendInboxSignal(id, "review", "x".repeat(65_535), request, "inbox-v1"),
    ).rejects.toThrow(/65536/);
    await expect(post(id, "key", " padded")).rejects.toThrow(/whitespace/);
  });
});

describe("a signal to a terminal task that has no wait", () => {
  it("answers stale and writes no event, while v1 keeps not_waiting", async () => {
    const id = await queue.enqueue("order.publish", {}, { queue: "signal-terminal" });
    await failTerminally("signal-terminal", "signal-terminal-worker");
    await expect(admin.getTask(id)).resolves.toMatchObject({ state: "failed" });

    await expect(send(2, id, "review-77")).resolves.toBe("stale");
    await expect(send(2, id, "review-77")).resolves.toBe("stale");
    expect(await rejections(id)).toBe(0);
    await expect(send(1, id, "review-77")).resolves.toBe("not_waiting");
    expect(await rejections(id)).toBe(1);
  });

  it("answers for a task with no runtime row in each tier", async () => {
    // A full-tier task leaves task_runtime at its terminal transition and keeps its task row.
    const full = await queue.enqueue("order.publish", {}, { queue: "signal-full-terminal" });
    const claimed = (await queue.claim("full-terminal-worker", { queue: "signal-full-terminal" }))!;
    expect(await queue.complete(claimed, "full-terminal-worker", null)).toBe(true);
    await expect(send(2, full, "full")).resolves.toBe("stale");
    // A fast-tier task keeps its live state in fast_task_runtime. It cannot wait for a signal, so
    // a live one answers not_waiting, and a terminal one answers stale with no event.
    await admin.setQueueTier("signal-fast", "fast", adminAudit("fast tier"));
    const fast = await queue.enqueue("order.publish", {}, { queue: "signal-fast" });
    await expect(send(2, fast, "fast-live")).resolves.toBe("not_waiting");
    const [fastTask] = await queue.claimFast("fast-worker", 1, { queue: "signal-fast" });
    expect(fastTask?.id).toBe(fast);
    expect(await queue.complete(fastTask!, "fast-worker", null)).toBe(true);
    await expect(send(2, fast, "fast-terminal")).resolves.toBe("stale");
    expect(await rejections(fast)).toBe(1);
    // An unknown task identity also has no task row.
    await expect(send(2, "00000000-0000-7000-8000-000000000000", "unknown")).resolves.toBe(
      "not_found",
    );
    expect(await rejections(full)).toBe(0);
  });

  it("still answers not_waiting for a live task that has not reached the wait", async () => {
    const id = await queue.enqueue("order.publish", {}, { queue: "signal-early" });
    await expect(send(2, id, "early")).resolves.toBe("not_waiting");
    const claimed = await queue.claim("signal-early-worker", { queue: "signal-early" });
    expect(claimed?.id).toBe(id);
    await expect(send(2, id, "early")).resolves.toBe("not_waiting");
    expect(await rejections(id)).toBe(2);
  });

  it("waits for a terminal transition that holds the runtime row, then answers stale", async () => {
    const id = await queue.enqueue("order.publish", {}, { queue: "signal-terminal-race" });
    const task = (await queue.claim("race-worker", { queue: "signal-terminal-race" }))!;
    const finisher = await pool.connect();
    const sender = await pool.connect();
    try {
      const senderPid = (await sender.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
        .rows[0]!.pid;
      await finisher.query("BEGIN");
      await finisher.query("SELECT workhorse.complete_v1($1, $2, $3, 'null'::jsonb)", [
        id,
        "race-worker",
        task.fenceToken.toString(),
      ]);
      const pending = send(2, id, "race", sender);
      await waitForLock(senderPid);
      await finisher.query("COMMIT");
      await expect(pending).resolves.toBe("stale");
    } finally {
      await finisher.query("ROLLBACK").catch(() => undefined);
      finisher.release();
      sender.release();
    }
    await expect(admin.getTask(id)).resolves.toMatchObject({ state: "succeeded" });
    expect(await rejections(id)).toBe(0);
  });

  it("orders a terminal transition after a send that answered not_waiting", async () => {
    const id = await queue.enqueue("order.publish", {}, { queue: "signal-live-race" });
    const task = (await queue.claim("live-race-worker", { queue: "signal-live-race" }))!;
    const finisher = await pool.connect();
    const sender = await pool.connect();
    try {
      const finisherPid = (await finisher.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
        .rows[0]!.pid;
      await sender.query("BEGIN");
      await expect(send(2, id, "live-race", sender)).resolves.toBe("not_waiting");
      const completion = finisher.query<{ accepted: boolean }>(
        "SELECT workhorse.complete_v1($1, $2, $3, 'null'::jsonb) AS accepted",
        [id, "live-race-worker", task.fenceToken.toString()],
      );
      await waitForLock(finisherPid);
      await sender.query("COMMIT");
      await expect(completion).resolves.toMatchObject({ rows: [{ accepted: true }] });
    } finally {
      await sender.query("ROLLBACK").catch(() => undefined);
      finisher.release();
      sender.release();
    }
    expect(await rejections(id)).toBe(1);
    await expect(send(2, id, "live-race")).resolves.toBe("stale");
  });
});
