import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Pool, type PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  CancellationRequestedError,
  DeadlineExceededError,
  ExecutionTimeoutError,
  type Json,
  Queue,
  RateLimit,
  Worker,
  type WorkerMaintenanceTelemetry,
} from "../src/index.js";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import { workerHeartbeatReservation } from "../src/worker-internal.js";
import { createIntegrationTestContext } from "./support/integration.js";
import { withoutTaskTypeFilter } from "./support/unfiltered-claims.js";
import { unreservedQueue } from "../src/worker-internal.js";

const { databaseUrl, deferred, pool, queue, waitForDatabaseCondition, admin, adminAudit } =
  createIntegrationTestContext(import.meta.url);

describe("claim lease fence", () => {
  it("heartbeats every owned lease in one HOT batch update", async () => {
    const workerId = `heartbeat-batch-${randomUUID()}`;
    const ids = await queue.enqueueMany(
      ["first", "second"].map((name) => ({ type: `heartbeat-${name}`, payload: null })),
    );
    const tasks = await Promise.all(ids.map(() => queue.claim(workerId, { leaseMs: 5_000 })));
    expect(tasks.every((task) => task !== null)).toBe(true);

    await pool.query("SELECT pg_stat_force_next_flush()");
    const before = await pool.query<{ hot_updates: string }>(
      `SELECT n_tup_hot_upd::text AS hot_updates
         FROM pg_stat_user_tables
        WHERE schemaname = 'workhorse' AND relname = 'task_runtime'`,
    );
    const hotUpdatesBefore = Number(before.rows[0]?.hot_updates ?? 0);
    await expect(
      queue.heartbeatMany(tasks as NonNullable<(typeof tasks)[number]>[], workerId, 5_000),
    ).resolves.toEqual(new Map(ids.map((id) => [id, "accepted"])));
    await pool.query("SELECT pg_stat_force_next_flush()");
    await waitForDatabaseCondition(async () => {
      const result = await pool.query<{ hot_updates: string }>(
        `SELECT n_tup_hot_upd::text AS hot_updates
           FROM pg_stat_user_tables
          WHERE schemaname = 'workhorse' AND relname = 'task_runtime'`,
      );
      return Number(result.rows[0]?.hot_updates ?? 0) - hotUpdatesBefore >= tasks.length;
    });

    const stale = { ...tasks[1]!, fenceToken: tasks[1]!.fenceToken + 1n };
    await expect(queue.heartbeatMany([tasks[0]!, stale], workerId, 5_000)).resolves.toEqual(
      new Map([
        [tasks[0]!.id, "accepted"],
        [stale.id, "stale"],
      ]),
    );
  });

  it("splits a heartbeat of more than 100 leases into statements of at most 100", async () => {
    // A rejected fused completion keeps its lease registered while it waits for PostgreSQL, and
    // the task that it claimed registers too. So a worker round can hold more than 100 leases.
    const workerId = `heartbeat-split-${randomUUID()}`;
    const [id] = await queue.enqueueMany([{ type: "heartbeat-split", payload: null }]);
    const owned = await queue.claim(workerId, { leaseMs: 5_000 });
    expect(owned?.id).toBe(id);
    const unknown = Array.from({ length: 150 }, () => ({ ...owned!, id: randomUUID() }));
    const statuses = await queue.heartbeatMany([...unknown, owned!], workerId, 5_000);
    expect(statuses.size).toBe(151);
    expect(statuses.get(owned!.id)).toBe("accepted");
    expect(unknown.every((task) => statuses.get(task.id) === "stale")).toBe(true);
  });

  it("sends a reserved round of more than 100 leases as batches of at most 100 in one statement", async () => {
    const workerId = `heartbeat-pool-split-${randomUUID()}`;
    const [id] = await queue.enqueueMany([{ type: "heartbeat-pool-split", payload: null }]);
    const owned = await queue.claim(workerId, { leaseMs: 5_000 });
    expect(owned?.id).toBe(id);
    const unknown = Array.from({ length: 150 }, () => ({ ...owned!, id: randomUUID() }));
    const channel = queue[workerHeartbeatReservation](1_000)!;
    const sent: unknown[][] = [];
    const connect = vi.spyOn(pool, "connect");
    try {
      connect.mockImplementation((async () => {
        const client = await (Pool.prototype.connect as () => Promise<PoolClient>).call(pool);
        const original = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        // The pool lends this client again later and passes a callback, so every argument goes on.
        Object.assign(client, {
          query: (...args: unknown[]) => {
            if (args[0] === SQL_STATEMENTS["heartbeat_pool_v1"]) sent.push(args[1] as unknown[]);
            return original(...args);
          },
        });
        return client;
      }) as unknown as typeof pool.connect);
      const statuses = await channel.heartbeatMany([...unknown, owned!], workerId, 5_000, 1_000);
      expect(statuses.size).toBe(151);
      expect(statuses.get(owned!.id)).toBe("accepted");
      expect(unknown.every((task) => statuses.get(task.id) === "stale")).toBe(true);
    } finally {
      connect.mockRestore();
      await channel.close();
    }
    expect(sent).toHaveLength(1);
    const batches = JSON.parse(sent[0]![0] as string) as Array<{
      workerId: string;
      leases: unknown[];
    }>;
    expect(batches.map((batch) => [batch.workerId, batch.leases.length])).toEqual([
      [workerId, 100],
      [workerId, 51],
    ]);
  });

  it("preserves strict priority through promotion and retry under competing claims", async () => {
    const queueName = `priority-${randomUUID()}`;
    const low = await queue.enqueue("low", null, { queue: queueName, priority: 10 });
    const scheduledHigh = await queue.enqueue("scheduled-high", null, {
      queue: queueName,
      priority: 90,
      runAt: new Date(Date.now() + 20),
    });
    await sleep(30);
    await queue.promote();

    const promoted = await queue.claim("priority-promoted", { queue: queueName });
    expect(promoted).toMatchObject({ id: scheduledHigh, priority: 90 });
    expect(await queue.fail(promoted!, "priority-promoted", new Error("retry priority"), 0)).toBe(
      "ready",
    );
    await expect(admin.getTask(scheduledHigh)).resolves.toMatchObject({
      state: "ready",
      priority: 90,
    });
    const elevatedPeer = await queue.enqueue("elevated-peer", null, {
      queue: queueName,
      priority: 85,
    });
    await expect(queue.claim("priority-retried", { queue: queueName })).resolves.toMatchObject({
      id: scheduledHigh,
      priority: 90,
    });

    const highPeers = await queue.enqueueMany([
      { type: "high-peer-a", payload: null, options: { queue: queueName, priority: 80 } },
      { type: "high-peer-b", payload: null, options: { queue: queueName, priority: 80 } },
    ]);
    const claims = await Promise.all([
      queue.claim("priority-competitor-a", { queue: queueName }),
      queue.claim("priority-competitor-b", { queue: queueName }),
    ]);
    expect(claims.map((claim) => claim?.id)).toEqual(
      expect.arrayContaining([elevatedPeer, highPeers[0]]),
    );
    expect(claims.every((claim) => claim !== null && claim.priority >= 80)).toBe(true);
    await expect(admin.getTask(low)).resolves.toMatchObject({ state: "ready", priority: 10 });
  });

  it("validates cancellation metadata and idempotently cancels never-started tasks", async () => {
    const readyId = await queue.enqueue("cancel-ready", { value: 1 });
    await expect(queue.cancel(readyId, { requestedBy: "" })).rejects.toThrow(
      "requested_by must contain between 1 and 200 characters",
    );
    await expect(queue.cancel(readyId, { requestedBy: "x".repeat(201) })).rejects.toThrow(
      "requested_by must contain between 1 and 200 characters",
    );
    await expect(queue.cancel(readyId, { reason: "" })).rejects.toThrow(
      "reason must contain between 1 and 2000 characters",
    );
    await expect(queue.cancel(readyId, { reason: "x".repeat(2001) })).rejects.toThrow(
      "reason must contain between 1 and 2000 characters",
    );

    const first = await queue.cancel(readyId, {
      requestedBy: "integration-test",
      reason: "no longer needed",
    });
    expect(first).toMatchObject({
      status: "canceled",
      taskId: readyId,
      state: "canceled",
      currentAttempt: 1,
      requestedBy: "integration-test",
      reason: "no longer needed",
    });
    expect(first.requestedAt).toBeInstanceOf(Date);
    expect(first.finishedAt).toBeInstanceOf(Date);

    const repeated = await queue.cancel(readyId, {
      requestedBy: "ignored-retry",
      reason: "ignored retry metadata",
    });
    expect(repeated).toEqual(first);
    expect(await admin.getTask(readyId)).toMatchObject({
      state: "canceled",
      currentAttempt: 1,
      fenceToken: 0n,
      error: {
        name: "CancellationRequested",
        message: "task cancellation was requested",
        requested_by: "integration-test",
        reason: "no longer needed",
      },
    });

    const scheduledId = await queue.enqueue("cancel-scheduled", null, {
      runAt: new Date(Date.now() + 60_000),
    });
    expect((await queue.cancel(scheduledId)).status).toBe("canceled");
    const neverStarted = await pool.query<{ task_id: string; attempts: number; events: number }>(
      `SELECT task.id AS task_id,
              (SELECT count(*)::integer FROM workhorse.attempt_history history
                WHERE history.task_id = task.id) AS attempts,
              (SELECT count(*)::integer FROM workhorse.task_event event
                WHERE event.task_id = task.id AND event.event_type = 'canceled') AS events
         FROM workhorse.task task WHERE task.id = ANY($1::uuid[]) ORDER BY task.id`,
      [[readyId, scheduledId]],
    );
    expect(neverStarted.rows).toHaveLength(2);
    expect(neverStarted.rows).toEqual(
      expect.arrayContaining([
        { task_id: readyId, attempts: 0, events: 1 },
        { task_id: scheduledId, attempts: 0, events: 1 },
      ]),
    );

    const missing = await queue.cancel("00000000-0000-4000-8000-000000000001");
    expect(missing).toEqual({
      status: "not_found",
      taskId: "00000000-0000-4000-8000-000000000001",
      state: null,
      currentAttempt: null,
      requestedAt: null,
      requestedBy: null,
      reason: null,
      finishedAt: null,
    });

    const succeededId = await queue.enqueue("already-terminal", null);
    const succeeded = await queue.claim("terminal-worker", { leaseMs: 5_000 });
    expect(succeeded?.id).toBe(succeededId);
    expect(await queue.complete(succeeded!, "terminal-worker", { ok: true })).toBe(true);
    expect(await queue.cancel(succeededId)).toMatchObject({
      status: "already_terminal",
      state: "succeeded",
      currentAttempt: 1,
      requestedAt: null,
    });
  });

  it("cancels a durable wait with the latest retained claim attribution", async () => {
    const id = await queue.enqueue("cancel-wait", null);
    const firstClaim = await queue.claim("wait-cancel-worker-1", { leaseMs: 5_000 });
    expect(firstClaim?.id).toBe(id);
    const originalClaim = await pool.query<{ attempt_started_at: Date; acquired_at: Date }>(
      `SELECT attempt_started_at, acquired_at FROM workhorse.task_runtime WHERE task_id = $1`,
      [id],
    );
    expect(
      await queue.scheduleWait(firstClaim!, "wait-cancel-worker-1", "first-pause", {
        durationMs: 1,
      }),
    ).toMatchObject({ status: "scheduled" });
    await sleep(10);
    expect(await queue.promote()).toBe(1);
    const continuation = await queue.claim("wait-cancel-worker-2", { leaseMs: 5_000 });
    expect(continuation?.id).toBe(id);
    const latestClaim = await pool.query<{ acquired_at: Date }>(
      `SELECT acquired_at FROM workhorse.task_runtime WHERE task_id = $1`,
      [id],
    );
    const scheduled = await queue.scheduleWait(
      continuation!,
      "wait-cancel-worker-2",
      "second-pause",
      {
        durationMs: 60_000,
      },
    );
    expect(scheduled.status).toBe("scheduled");

    expect(await queue.cancel(id, { reason: "timer is obsolete" })).toMatchObject({
      status: "canceled",
      state: "canceled",
      currentAttempt: 1,
      reason: "timer is obsolete",
    });
    const history = await pool.query<{
      attempt: number;
      fence_token: string;
      worker_id: string;
      outcome: string;
      started_at: Date;
      claimed_at: Date;
    }>(
      `SELECT attempt, fence_token::text, worker_id, outcome, started_at, claimed_at
         FROM workhorse.attempt_history WHERE task_id = $1`,
      [id],
    );
    expect(history.rows).toEqual([
      {
        attempt: 1,
        fence_token: continuation!.fenceToken.toString(),
        worker_id: "wait-cancel-worker-2",
        outcome: "canceled",
        started_at: originalClaim.rows[0]!.attempt_started_at,
        claimed_at: latestClaim.rows[0]!.acquired_at,
      },
    ]);
  });

  it("requests active cancellation once and fences every later owner write", async () => {
    const id = await queue.enqueue("cancel-active", null, { maxAttempts: 2 });
    const claimed = await queue.claim("active-cancel-worker", { leaseMs: 5_000 });
    expect(claimed?.id).toBe(id);

    const first = await queue.cancel(id, { requestedBy: "operator-7", reason: "superseded" });
    expect(first).toMatchObject({
      status: "cancel_requested",
      state: "active",
      currentAttempt: 1,
      requestedBy: "operator-7",
      reason: "superseded",
      finishedAt: null,
    });
    expect(await queue.cancel(id, { requestedBy: "operator-8", reason: "duplicate" })).toEqual(
      first,
    );
    expect(await admin.getTask(id)).toMatchObject({
      state: "active",
      cancelRequestedAt: first.requestedAt,
      cancelRequestedBy: "operator-7",
      cancelReason: "superseded",
    });
    expect(await queue.heartbeatStatus(claimed!, "active-cancel-worker", 5_000)).toBe(
      "cancel_requested",
    );
    expect(await queue.heartbeat(claimed!, "active-cancel-worker", 5_000)).toBe(false);
    expect(await queue.complete(claimed!, "active-cancel-worker", null)).toBe(false);
    expect(await queue.fail(claimed!, "active-cancel-worker", new Error("late failure"), 0)).toBe(
      "cancel_requested",
    );
    await expect(
      queue.saveCheckpoint(claimed!, "active-cancel-worker", "late", { value: 1 }),
    ).rejects.toThrow("stale or expired");
    await expect(
      queue.scheduleWait(claimed!, "active-cancel-worker", "late", { durationMs: 1_000 }),
    ).rejects.toThrow("stale or expired");

    const requestEvents = await pool.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM workhorse.task_event
        WHERE task_id = $1 AND event_type = 'cancel_requested'`,
      [id],
    );
    expect(requestEvents.rows[0]?.count).toBe(1);
    expect(await queue.acknowledgeCancel(claimed!, "active-cancel-worker")).toBe(true);
    expect(await queue.acknowledgeCancel(claimed!, "active-cancel-worker")).toBe(false);
    expect(await admin.getTask(id)).toMatchObject({
      state: "canceled",
      cancelRequestedAt: null,
      cancelRequestedBy: null,
      cancelReason: null,
    });
    expect(await queue.heartbeatStatus(claimed!, "active-cancel-worker", 5_000)).toBe("stale");
    expect(await queue.complete(claimed!, "active-cancel-worker", null)).toBe(false);
    expect(await queue.fail(claimed!, "active-cancel-worker", new Error("stale"), 0)).toBe("stale");
    const terminalRows = await pool.query<{ events: number; attempts: number }>(
      `SELECT
        (SELECT count(*)::integer FROM workhorse.task_event
          WHERE task_id = $1 AND event_type = 'canceled') AS events,
        (SELECT count(*)::integer FROM workhorse.attempt_history
          WHERE task_id = $1 AND outcome = 'canceled') AS attempts`,
      [id],
    );
    expect(terminalRows.rows[0]).toEqual({ events: 1, attempts: 1 });
  });

  // A rolling deployment runs old and new workers side by side, and a claim carries no task-type
  // filter. The old worker must hand a task of the new release's type back untouched: failing it
  // would spend the attempt, and a task allowed one attempt would be dead-lettered without ever
  // running.
  it("type filter: claims a handled task behind a higher-priority task of another type", async () => {
    const queueName = `type-filter-${randomUUID()}`;
    const unhandled = await queue.enqueue("order.ship-v2", {}, { queue: queueName, priority: 5 });
    const handled = await queue.enqueue("order.ship", {}, { queue: queueName, priority: 0 });
    const ran: string[] = [];
    const worker = new Worker(queue, {
      workerName: "type-filter-worker",
      queue: queueName,
      leaseMs: 5_000,
      registryIntervalMs: 0,
    }).handle("order.ship", async (_payload, context) => {
      ran.push(context.task.id);
      return null;
    });

    await expect(worker.runOnce()).resolves.toBe(true);
    expect(ran).toEqual([handled]);
    await expect(worker.runOnce()).resolves.toBe(false);
    expect(await admin.getTask(unhandled)).toMatchObject({ state: "ready", currentAttempt: 1 });
    const events = await pool.query<{ events: number }>(
      `SELECT count(*)::integer AS events FROM workhorse.task_event
        WHERE task_id = $1 AND event_type IN ('claimed', 'released')`,
      [unhandled],
    );
    expect(events.rows[0]!.events).toBe(0);
  });

  it("type filter: a queue API without claimMany claims one task of a handled type", async () => {
    const queueName = `type-filter-single-${randomUUID()}`;
    const unhandled = await queue.enqueue("order.ship-v2", {}, { queue: queueName, priority: 5 });
    const handled = await queue.enqueue("order.ship", {}, { queue: queueName, priority: 0 });
    // The worker falls back to one claim at a time when the queue API has no batch claim.
    const singleClaims = new Proxy(queue, {
      get(target, property) {
        if (property === "claimMany" || property === "claimFast") return undefined;
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const ran: string[] = [];
    const worker = new Worker(singleClaims, {
      workerName: "type-filter-single-worker",
      queue: queueName,
      leaseMs: 5_000,
      registryIntervalMs: 0,
    }).handle("order.ship", async (_payload, context) => {
      ran.push(context.task.id);
      return null;
    });

    await expect(worker.runOnce()).resolves.toBe(true);
    expect(ran).toEqual([handled]);
    expect(await admin.getTask(unhandled)).toMatchObject({ state: "ready", currentAttempt: 1 });
  });

  it("releases a task of an unregistered type with its attempt intact", async () => {
    const queueName = `unknown-type-${randomUUID()}`;
    const id = await queue.enqueue(
      "released.only-new-workers-handle-this",
      { index: 1 },
      {
        queue: queueName,
        maxAttempts: 1,
      },
    );

    // A worker of this release does not claim a type without a handler (SM-2085). The wrapper
    // stands in for a worker of an earlier release, whose claims name no types.
    const oldRelease = new Worker(withoutTaskTypeFilter(queue), {
      workerName: "release-old-worker",
      queue: queueName,
      leaseMs: 5_000,
      registryIntervalMs: 0,
    }).handle("released.some-other-type", async () => null);
    // The pass handed its claim back, so it made no progress. The false result tells a caller in a
    // loop to wait. The worker keeps no state between calls, so the next call claims again.
    expect(await oldRelease.runOnce()).toBe(false);
    expect(await oldRelease.runOnce()).toBe(false);

    expect(await admin.getTask(id)).toMatchObject({ state: "ready", currentAttempt: 1 });
    const afterRelease = await pool.query<{ attempts: number; releases: number }>(
      `SELECT
        (SELECT count(*)::integer FROM workhorse.attempt_history WHERE task_id = $1) AS attempts,
        (SELECT count(*)::integer FROM workhorse.task_event
          WHERE task_id = $1 AND event_type = 'released') AS releases`,
      [id],
    );
    expect(afterRelease.rows[0]).toEqual({ attempts: 0, releases: 2 });

    const handled: Array<{ index: number }> = [];
    const newRelease = new Worker(queue, {
      workerName: "release-new-worker",
      queue: queueName,
      leaseMs: 5_000,
      registryIntervalMs: 0,
    }).handle("released.only-new-workers-handle-this", async (payload: { index: number }) => {
      handled.push(payload);
      return { ran: true };
    });
    expect(await newRelease.runOnce()).toBe(true);

    expect(handled).toEqual([{ index: 1 }]);
    expect(await admin.getTask(id)).toMatchObject({ state: "succeeded", currentAttempt: 1 });
  });

  it("refuses a release from a worker whose fence is stale", async () => {
    const queueName = `stale-release-${randomUUID()}`;
    const id = await queue.enqueue("stale-release", null, { queue: queueName });
    const claimed = await queue.claim("stale-release-owner", { queue: queueName, leaseMs: 5_000 });
    expect(claimed).not.toBeNull();

    const stale = { ...claimed!, fenceToken: claimed!.fenceToken + 1n };
    expect(await queue.releaseOwned(stale, "stale-release-owner")).toBe("stale");
    expect(await queue.releaseOwned(claimed!, "another-worker")).toBe("stale");
    expect(await admin.getTask(id)).toMatchObject({ state: "active" });

    expect(await queue.releaseOwned(claimed!, "stale-release-owner")).toBe("released");
    expect(await admin.getTask(id)).toMatchObject({ state: "ready", currentAttempt: 1 });
    // The lease is gone, so the same call cannot release the task a second owner may already hold.
    expect(await queue.releaseOwned(claimed!, "stale-release-owner")).toBe("stale");
  });

  it("cancels a released task without attributing its unrun attempt", async () => {
    const queueName = `cancel-released-${randomUUID()}`;
    const id = await queue.enqueue("cancel-released", null, { queue: queueName });
    const claimed = await queue.claim("cancel-released-owner", {
      queue: queueName,
      leaseMs: 5_000,
    });
    expect(claimed?.id).toBe(id);
    expect(await queue.releaseOwned(claimed!, "cancel-released-owner")).toBe("released");

    expect(await queue.cancel(id, { reason: "no worker handles it" })).toMatchObject({
      status: "canceled",
      state: "canceled",
      currentAttempt: 1,
      reason: "no worker handles it",
    });
    expect(await admin.getTask(id)).toMatchObject({
      state: "canceled",
      error: { name: "CancellationRequested", reason: "no worker handles it" },
    });
    // The releasing worker never reached a handler, so no attempt closes and the outcome carries
    // no fence, exactly as for work that was never claimed.
    const evidence = await pool.query<{
      attempts: number;
      fence_token: string;
      event_attempt: number | null;
    }>(
      `SELECT
        (SELECT count(*)::integer FROM workhorse.attempt_history WHERE task_id = $1) AS attempts,
        (SELECT fence_token::text FROM workhorse.task_outcome WHERE task_id = $1) AS fence_token,
        (SELECT attempt FROM workhorse.task_event
          WHERE task_id = $1 AND event_type = 'canceled') AS event_attempt`,
      [id],
    );
    expect(evidence.rows[0]).toEqual({ attempts: 0, fence_token: "0", event_attempt: null });
  });

  it("terminalizes a released task at its deadline and commits the rest of the batch", async () => {
    const queueName = `deadline-released-${randomUUID()}`;
    const deadline = new Date(Date.now() + 1_500);
    const released = await queue.enqueue("deadline-released", null, {
      queue: queueName,
      deadline,
    });
    const claimed = await queue.claim("deadline-released-owner", {
      queue: queueName,
      leaseMs: 5_000,
    });
    expect(claimed?.id).toBe(released);
    expect(await queue.releaseOwned(claimed!, "deadline-released-owner")).toBe("released");
    // Enqueued after the release, so it stays ready behind the released task and shares its batch.
    const neighbour = await queue.enqueue("deadline-released-neighbour", null, {
      queue: queueName,
      deadline,
    });

    await sleep(Math.max(0, deadline.getTime() - Date.now()) + 50);
    expect(await queue.recoverExpired()).toBeGreaterThanOrEqual(2);

    for (const id of [released, neighbour]) {
      expect(await admin.getTask(id)).toMatchObject({
        state: "failed",
        error: { name: "DeadlineExceeded" },
      });
    }
    const evidence = await pool.query<{
      attempts: number;
      fence_token: string;
      event_attempt: number | null;
      started: boolean;
    }>(
      `SELECT
        (SELECT count(*)::integer FROM workhorse.attempt_history WHERE task_id = $1) AS attempts,
        (SELECT fence_token::text FROM workhorse.task_outcome WHERE task_id = $1) AS fence_token,
        event.attempt AS event_attempt, (event.details->>'started')::boolean AS started
         FROM workhorse.task_event event
        WHERE event.task_id = $1 AND event.event_type = 'deadline_exceeded'`,
      [released],
    );
    expect(evidence.rows).toEqual([
      { attempts: 0, fence_token: "0", event_attempt: null, started: false },
    ]);
  });

  it("delivers CancellationRequestedError and acknowledges cooperative handler settlement", async () => {
    const started = deferred();
    const aborted = deferred<unknown>();
    const id = await queue.enqueue("cooperative-cancel", null);
    const worker = new Worker(queue, {
      workerName: "cooperative-cancel-worker",
      leaseMs: 5_000,
      heartbeatMs: 100,
      maintenanceIntervalMs: 100,
      maintenanceRoutinePollMs: 100,
    }).handle("cooperative-cancel", async (_payload, context) => {
      started.resolve();
      await new Promise<void>((_resolve, reject) => {
        const onAbort = () => {
          aborted.resolve(context.signal.reason);
          reject(context.signal.reason);
        };
        if (context.signal.aborted) onAbort();
        else context.signal.addEventListener("abort", onAbort, { once: true });
      });
      return null;
    });

    const execution = worker.runOnce();
    await started.promise;
    expect((await queue.cancel(id)).status).toBe("cancel_requested");
    expect(await aborted.promise).toBeInstanceOf(CancellationRequestedError);
    await execution;
    expect(await admin.getTask(id)).toMatchObject({ state: "canceled" });
  });

  it("acknowledges cancellation after a default-concurrency handler ignores AbortSignal", async () => {
    const started = deferred();
    const aborted = deferred<unknown>();
    const release = deferred();
    const id = await queue.enqueue("ignore-cancel", null);
    const worker = new Worker(queue, {
      workerName: "ignore-cancel-worker",
      leaseMs: 5_000,
      heartbeatMs: 100,
      maintenanceIntervalMs: 100,
      maintenanceRoutinePollMs: 100,
    }).handle("ignore-cancel", async (_payload, context) => {
      expect(worker.concurrency).toBe(1);
      started.resolve();
      context.signal.addEventListener("abort", () => aborted.resolve(context.signal.reason), {
        once: true,
      });
      await release.promise;
      return { ignored: true };
    });

    const execution = worker.runOnce();
    await started.promise;
    await queue.cancel(id);
    expect(await aborted.promise).toBeInstanceOf(CancellationRequestedError);
    expect(await admin.getTask(id)).toMatchObject({ state: "active" });
    release.resolve();
    await execution;
    expect(await admin.getTask(id)).toMatchObject({ state: "canceled", result: null });
  });

  it.each([
    ["CancellationRequestedError", (id: string) => new CancellationRequestedError(id)],
    ["DeadlineExceededError", (id: string) => new DeadlineExceededError(id)],
    ["ExecutionTimeoutError", (id: string) => new ExecutionTimeoutError(id, 1)],
  ])(
    "fails an attempt whose handler throws its own %s with no verdict pending",
    async (name, create) => {
      const type = `handler-thrown-${name}`;
      const id = await queue.enqueue(type, null);
      const thrown = create(id);
      const worker = new Worker(queue, {
        workerName: `${type}-worker`,
        // The lease outlives the test, so only fail_v1 can move the task out of active.
        leaseMs: 60_000,
        heartbeatMs: 10_000,
        retryDelayMs: 0,
      }).handle(type, async () => {
        throw thrown;
      });

      await worker.runOnce();

      expect(await admin.getTask(id)).toMatchObject({ state: "ready" });
      const history = await pool.query<{ outcome: string; name: string; message: string }>(
        `SELECT outcome, error->>'name' AS name, error->>'message' AS message
           FROM workhorse.attempt_history WHERE task_id = $1`,
        [id],
      );
      expect(history.rows).toEqual([
        { outcome: "retry", name: thrown.name, message: thrown.message },
      ]);
    },
  );

  it("cancels a task whose handler requests its cancellation and throws CancellationRequestedError", async () => {
    const id = await queue.enqueue("self-cancel", null);
    const worker = new Worker(queue, {
      workerName: "self-cancel-worker",
      leaseMs: 60_000,
      // No heartbeat runs before the handler throws, so the settlement must find the request.
      heartbeatMs: 10_000,
    }).handle("self-cancel", async (_payload, context) => {
      expect((await queue.cancel(context.task.id)).status).toBe("cancel_requested");
      throw new CancellationRequestedError(context.task.id);
    });

    await worker.runOnce();

    expect(await admin.getTask(id)).toMatchObject({ state: "canceled", result: null });
    const history = await pool.query<{ outcome: string }>(
      "SELECT outcome FROM workhorse.attempt_history WHERE task_id = $1",
      [id],
    );
    expect(history.rows).toEqual([{ outcome: "canceled" }]);
  });

  it("fails an attempt whose handler throws while an early expiry request waits for its boundary", async () => {
    // The local timer fires about 60 s before the stored attempt timeout, so expire_owned_v1
    // answers not_due and the worker would ask again until the boundary.
    const notDue = deferred();
    const earlyTimerQueue = new Proxy(queue, {
      get(target, property, receiver) {
        if (property === "claimMany") {
          return async (...args: Parameters<Queue["claimMany"]>) => {
            const claimed = await target.claimMany(...args);
            for (const task of claimed) {
              // The worker counts the expiry from the claim reading, leaseExpiresAt minus the lease.
              if (task.attemptTimeoutAt) {
                task.attemptTimeoutAt = new Date(task.leaseExpiresAt.getTime() - 60_000 + 20);
              }
            }
            return claimed;
          };
        }
        if (property === "expireOwned") {
          return async (...args: Parameters<Queue["expireOwned"]>) => {
            const status = await target.expireOwned(...args);
            if (status === "not_due") notDue.resolve();
            return status;
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const id = await queue.enqueue("early-expiry-failure", null, { executionTimeoutMs: 60_000 });
    const thrown = new TypeError("payment provider refused the charge");
    const worker = new Worker(earlyTimerQueue, {
      workerName: "early-expiry-failure-worker",
      leaseMs: 60_000,
      heartbeatMs: 100,
      retryDelayMs: 0,
    }).handle("early-expiry-failure", async () => {
      await notDue.promise;
      throw thrown;
    });

    const execution = worker.runOnce();
    const settled = await Promise.race([
      execution.then(() => "settled"),
      sleep(5_000).then(() => "waiting"),
    ]);

    expect(settled).toBe("settled");
    expect(await admin.getTask(id)).toMatchObject({ state: "ready" });
    const history = await pool.query<{ outcome: string; name: string; message: string }>(
      `SELECT outcome, error->>'name' AS name, error->>'message' AS message
         FROM workhorse.attempt_history WHERE task_id = $1`,
      [id],
    );
    expect(history.rows).toEqual([
      { outcome: "retry", name: "TypeError", message: thrown.message },
    ]);
  });

  it("fails an attempt whose handler throws while its expiry request never answers", async () => {
    // The local timer fires early, and the expiry request stays unanswered, as on a connection that
    // stops receiving replies. Settlement must not wait for it.
    const requested = deferred();
    const silentExpiryQueue = new Proxy(queue, {
      get(target, property, receiver) {
        if (property === "claimMany") {
          return async (...args: Parameters<Queue["claimMany"]>) => {
            const claimed = await target.claimMany(...args);
            for (const task of claimed) {
              if (task.attemptTimeoutAt) {
                task.attemptTimeoutAt = new Date(task.leaseExpiresAt.getTime() - 60_000 + 20);
              }
            }
            return claimed;
          };
        }
        if (property === "expireOwned") {
          return () => {
            requested.resolve();
            return new Promise<never>(() => {});
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const id = await queue.enqueue("silent-expiry-failure", null, { executionTimeoutMs: 60_000 });
    const thrown = new TypeError("inventory service rejected the reservation");
    const worker = new Worker(silentExpiryQueue, {
      workerName: "silent-expiry-failure-worker",
      leaseMs: 60_000,
      heartbeatMs: 100,
      retryDelayMs: 0,
    }).handle("silent-expiry-failure", async () => {
      await requested.promise;
      throw thrown;
    });

    const execution = worker.runOnce();
    const settled = await Promise.race([
      execution.then(() => "settled"),
      sleep(5_000).then(() => "waiting"),
    ]);

    expect(settled).toBe("settled");
    expect(await admin.getTask(id)).toMatchObject({ state: "ready" });
    const history = await pool.query<{ outcome: string; name: string; message: string }>(
      `SELECT outcome, error->>'name' AS name, error->>'message' AS message
         FROM workhorse.attempt_history WHERE task_id = $1`,
      [id],
    );
    expect(history.rows).toEqual([
      { outcome: "retry", name: "TypeError", message: thrown.message },
    ]);
  });

  it("materializes cancellation while a handler is scheduling a durable wait", async () => {
    const schedulingStarted = deferred();
    const releaseScheduling = deferred();
    const racingQueue = new Proxy(queue, {
      get(target, property, receiver) {
        if (property !== "scheduleWait") return Reflect.get(target, property, receiver);
        return async (...args: Parameters<Queue["scheduleWait"]>) => {
          schedulingStarted.resolve();
          await releaseScheduling.promise;
          return target.scheduleWait(...args);
        };
      },
    });
    const id = await queue.enqueue("cancel-during-wait", null);
    const worker = new Worker(racingQueue, {
      workerName: "cancel-during-wait-worker",
      leaseMs: 5_000,
      heartbeatMs: 1_000,
    }).handle("cancel-during-wait", async (_payload, context) => {
      await context.sleep("blocked-wait", 60_000);
      return { shouldNotComplete: true };
    });

    const execution = worker.runOnce();
    try {
      await schedulingStarted.promise;
      expect(await queue.cancel(id)).toMatchObject({ status: "cancel_requested" });
      releaseScheduling.resolve();
      await expect(execution).resolves.toBe(true);
    } finally {
      releaseScheduling.resolve();
      await execution.catch(() => undefined);
    }

    await expect(admin.getTask(id)).resolves.toMatchObject({ state: "canceled", result: null });
    await expect(admin.listWaits(id)).resolves.toEqual([]);
  });

  it("isolates cancellation across concurrent default-concurrency workers", async () => {
    const ids = await Promise.all([
      queue.enqueue("concurrent-worker-cancel", { sequence: 1 }),
      queue.enqueue("concurrent-worker-cancel", { sequence: 2 }),
    ]);
    const started = new Set<string>();
    const bothStarted = deferred();
    const canceledSignal = deferred<unknown>();
    const releaseSibling = deferred();
    const handler = async (
      _payload: unknown,
      context: { task: { id: string }; signal: AbortSignal },
    ) => {
      started.add(context.task.id);
      if (started.size === 2) bothStarted.resolve();
      if (context.task.id === ids[0]) {
        await new Promise<void>((_resolve, reject) => {
          context.signal.addEventListener(
            "abort",
            () => {
              canceledSignal.resolve(context.signal.reason);
              reject(context.signal.reason);
            },
            { once: true },
          );
        });
      } else {
        await releaseSibling.promise;
      }
      return null;
    };
    const firstWorker = new Worker(queue, {
      workerName: "concurrent-cancel-a",
      leaseMs: 5_000,
      heartbeatMs: 100,
      maintenanceIntervalMs: 100,
      maintenanceRoutinePollMs: 100,
    }).handle("concurrent-worker-cancel", handler);
    const secondWorker = new Worker(queue, {
      workerName: "concurrent-cancel-b",
      leaseMs: 5_000,
      heartbeatMs: 100,
      maintenanceIntervalMs: 100,
      maintenanceRoutinePollMs: 100,
    }).handle("concurrent-worker-cancel", handler);

    expect(firstWorker.concurrency).toBe(1);
    expect(secondWorker.concurrency).toBe(1);
    const running = Promise.all([firstWorker.runOnce(), secondWorker.runOnce()]);
    try {
      await bothStarted.promise;
      expect((await queue.cancel(ids[0]!)).status).toBe("cancel_requested");
      expect(await canceledSignal.promise).toBeInstanceOf(CancellationRequestedError);
      releaseSibling.resolve();
      await running;
      expect(await Promise.all(ids.map((id) => admin.getTask(id)))).toEqual([
        expect.objectContaining({ id: ids[0], state: "canceled" }),
        expect.objectContaining({ id: ids[1], state: "succeeded" }),
      ]);
    } finally {
      releaseSibling.resolve();
      await queue.cancel(ids[0]!).catch(() => undefined);
      await running.catch(() => undefined);
    }
  });

  it("materializes expired requested cancellation instead of retrying and rejects stale fencing", async () => {
    const id = await queue.enqueue("recover-cancel", null, { maxAttempts: 3 });
    const claimed = await queue.claim("recover-cancel-worker", { leaseMs: 5_000 });
    expect(claimed?.id).toBe(id);
    expect((await queue.cancel(id)).status).toBe("cancel_requested");
    await pool.query(
      `UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() - interval '1 second'
        WHERE task_id = $1`,
      [id],
    );
    expect(await queue.acknowledgeCancel(claimed!, "recover-cancel-worker")).toBe(false);
    expect(await queue.recoverExpired()).toBe(1);
    expect(await admin.getTask(id)).toMatchObject({ state: "canceled", currentAttempt: 1 });
    expect(await queue.heartbeatStatus(claimed!, "recover-cancel-worker", 5_000)).toBe("stale");
    expect(await queue.complete(claimed!, "recover-cancel-worker", null)).toBe(false);
    expect(await queue.fail(claimed!, "recover-cancel-worker", new Error("late"), 0)).toBe("stale");
    const history = await pool.query<{ attempt: number; outcome: string }>(
      "SELECT attempt, outcome FROM workhorse.attempt_history WHERE task_id = $1",
      [id],
    );
    expect(history.rows).toEqual([{ attempt: 1, outcome: "canceled" }]);
  });

  it("validates, persists, and idempotently fingerprints deadlines and execution timeouts", async () => {
    const deadline = new Date(Date.now() + 60_000);
    const options = {
      deadline,
      executionTimeoutMs: 2_500,
      idempotency: { key: "deadline-definition", scope: "p1-03" },
    } as const;
    const first = await queue.enqueue("deadline-definition", { value: 1 }, options);
    expect(await queue.enqueue("deadline-definition", { value: 1 }, options)).toBe(first);
    expect(await admin.getTask(first)).toMatchObject({
      deadlineAt: deadline,
      executionTimeoutMs: 2_500,
    });
    await expect(
      queue.enqueue(
        "deadline-definition",
        { value: 1 },
        {
          ...options,
          executionTimeoutMs: 2_501,
        },
      ),
    ).rejects.toMatchObject({
      conflictingFields: ["executionTimeoutMs"],
    });
    await expect(
      queue.enqueue(
        "deadline-definition",
        { value: 1 },
        { ...options, deadline: new Date(deadline.getTime() + 1) },
      ),
    ).rejects.toMatchObject({ conflictingFields: ["deadline"] });
    await expect(
      pool.query(
        `SELECT * FROM workhorse.enqueue_batch_v1(
          '[{"queue":"default","type":"invalid-timeout","executionTimeoutMs":0}]'::jsonb
        )`,
      ),
    ).rejects.toThrow(/executionTimeoutMs must be an integer/);
    await expect(
      pool.query(
        `SELECT * FROM workhorse.enqueue_batch_v1(
          '[{"queue":"default","type":"invalid-deadline","deadline":"infinity"}]'::jsonb
        )`,
      ),
    ).rejects.toThrow(/deadline must be a finite absolute timestamp/);

    const expired = await queue.enqueue("already-expired", null, {
      queue: "expired-deadline-only",
      deadline: new Date(Date.now() - 1_000),
      maxAttempts: 5,
    });
    expect(
      await queue.claim("expired-deadline-worker", { queue: "expired-deadline-only" }),
    ).toBeNull();
    expect(await admin.getTask(expired)).toMatchObject({
      state: "failed",
      currentAttempt: 1,
      fenceToken: 0n,
      error: { name: "DeadlineExceeded" },
    });
    const evidence = await pool.query<{ event_type: string; outcome: string | null }>(
      `SELECT event.event_type, history.outcome
         FROM workhorse.task_event event
         LEFT JOIN workhorse.attempt_history history ON history.task_id = event.task_id
        WHERE event.task_id = $1 AND event.event_type = 'deadline_exceeded'`,
      [expired],
    );
    expect(evidence.rows).toEqual([{ event_type: "deadline_exceeded", outcome: null }]);
  });

  it("cooperatively aborts active deadlines and durably fences handlers that ignore the signal", async () => {
    const started = deferred();
    const aborted = deferred<unknown>();
    const release = deferred();
    const id = await queue.enqueue("ignored-deadline", null, {
      deadline: new Date(Date.now() + 5_000),
      maxAttempts: 4,
    });
    // The lease and the heartbeat interval are long. Thus on a slow host, a heartbeat round that
    // reaches its bound cannot end the attempt before the deadline. The lease watchdog cannot too.
    const worker = new Worker(queue, {
      workerName: "ignored-deadline-worker",
      leaseMs: 30_000,
      heartbeatMs: 1_000,
    }).handle("ignored-deadline", async (_payload, context) => {
      started.resolve();
      context.signal.addEventListener("abort", () => aborted.resolve(context.signal.reason), {
        once: true,
      });
      await release.promise;
      return { tooLate: true };
    });

    const execution = worker.runOnce();
    await started.promise;
    expect(await aborted.promise).toBeInstanceOf(DeadlineExceededError);
    await waitForDatabaseCondition(async () => (await admin.getTask(id))?.state === "failed");
    expect(await admin.getTask(id)).toMatchObject({
      state: "failed",
      currentAttempt: 1,
      result: null,
      error: { name: "DeadlineExceeded" },
    });
    release.resolve();
    await execution;
    const evidence = await pool.query<{ event_type: string; outcome: string }>(
      `SELECT event.event_type, history.outcome
         FROM workhorse.task_event event
         JOIN workhorse.attempt_history history
           ON history.task_id = event.task_id AND history.attempt = event.attempt
        WHERE event.task_id = $1 AND event.event_type = 'deadline_exceeded'`,
      [id],
    );
    expect(evidence.rows).toEqual([
      { event_type: "deadline_exceeded", outcome: "deadline_exceeded" },
    ]);
  }, 30_000);

  it("retries timed-out attempts with remaining budget and terminally distinguishes exhaustion", async () => {
    const reasons: unknown[] = [];
    const handled: { id: string; attempt: number }[] = [];
    const id = await queue.enqueue("attempt-timeout", null, {
      executionTimeoutMs: 100,
      maxAttempts: 2,
    });
    const worker = new Worker(queue, {
      workerName: "attempt-timeout-worker",
      leaseMs: 5_000,
      heartbeatMs: 100,
    }).handle("attempt-timeout", async (_payload, context) => {
      handled.push({ id: context.task.id, attempt: context.task.attempt });
      await new Promise<void>((_resolve, reject) => {
        context.signal.addEventListener(
          "abort",
          () => {
            reasons.push(context.signal.reason);
            reject(context.signal.reason);
          },
          { once: true },
        );
      });
      return null;
    });

    expect(await worker.runOnce()).toBe(true);
    expect(await admin.getTask(id)).toMatchObject({ state: "ready", currentAttempt: 2 });
    // No heartbeat holds the row of the settled task, so the next pass claims it at once.
    expect(await worker.runOnce()).toBe(true);
    expect(handled).toEqual([
      { id, attempt: 1 },
      { id, attempt: 2 },
    ]);
    expect(reasons).toHaveLength(2);
    expect(reasons.every((reason) => reason instanceof ExecutionTimeoutError)).toBe(true);
    await waitForDatabaseCondition(async () => (await admin.getTask(id))?.state === "failed");
    expect(await admin.getTask(id)).toMatchObject({
      state: "failed",
      currentAttempt: 2,
      error: { name: "ExecutionTimeout" },
    });
    const evidence = await pool.query<{ outcome: string; source: string }>(
      `SELECT history.outcome, event.details->>'retry_delay_source' AS source
         FROM workhorse.attempt_history history
         JOIN workhorse.task_event event
           ON event.task_id = history.task_id AND event.attempt = history.attempt
          AND event.event_type = 'execution_timed_out'
        WHERE history.task_id = $1 ORDER BY history.attempt`,
      [id],
    );
    expect(evidence.rows).toEqual([
      { outcome: "timeout", source: "execution-timeout-immediate" },
      { outcome: "timeout", source: null },
    ]);
  });

  it("durably times out an attempt whose local timer fires before the database clock agrees", async () => {
    // Regression for the not_due swallow. node-postgres hands attemptTimeoutAt back at millisecond
    // precision while PostgreSQL stores microseconds, so the worker's local expiration timer can
    // fire before clock_timestamp() reaches the stored value and expire_owned_v1 answers not_due.
    // The worker used to treat that answer as completion and abandon the attempt in active state.
    // This claim wrapper widens the natural sub-millisecond window to one no scheduler can hide:
    // the timer fires 100ms early, and the worker must keep asking until the database agrees.
    const skewMs = 100;
    const earlyTimerQueue = new Proxy(queue, {
      get(target, property, receiver) {
        if (property !== "claim") return Reflect.get(target, property, receiver);
        return async (...args: Parameters<Queue["claim"]>) => {
          const claimed = await target.claim(...args);
          if (claimed?.attemptTimeoutAt) {
            claimed.attemptTimeoutAt = new Date(claimed.attemptTimeoutAt.getTime() - skewMs);
          }
          return claimed;
        };
      },
    });
    const id = await queue.enqueue("early-timer-timeout", null, {
      executionTimeoutMs: 200,
      maxAttempts: 2,
    });
    const reasons: unknown[] = [];
    const handled: { id: string; attempt: number }[] = [];
    const worker = new Worker(earlyTimerQueue, {
      workerName: "early-timer-worker",
      leaseMs: 5_000,
      heartbeatMs: 100,
    }).handle("early-timer-timeout", async (_payload, context) => {
      handled.push({ id: context.task.id, attempt: context.task.attempt });
      await new Promise<void>((_resolve, reject) => {
        context.signal.addEventListener(
          "abort",
          () => {
            reasons.push(context.signal.reason);
            reject(context.signal.reason);
          },
          { once: true },
        );
      });
      return null;
    });

    expect(await worker.runOnce()).toBe(true);
    expect(await admin.getTask(id)).toMatchObject({ state: "ready", currentAttempt: 2 });
    // No heartbeat holds the row of the settled task, so the next pass claims it at once.
    expect(await worker.runOnce()).toBe(true);
    expect(handled).toEqual([
      { id, attempt: 1 },
      { id, attempt: 2 },
    ]);
    expect(reasons).toHaveLength(2);
    expect(reasons.every((reason) => reason instanceof ExecutionTimeoutError)).toBe(true);
    expect(await admin.getTask(id)).toMatchObject({
      state: "failed",
      currentAttempt: 2,
      error: { name: "ExecutionTimeout" },
    });
  });

  it("keeps the handler running when a timer-driven expiration request fails", async () => {
    const expirationStarted = deferred();
    const releaseHandler = deferred();
    const expirationFailure = new Error("expiration connection lost");
    const unhandledRejections: unknown[] = [];
    const recordUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    // Only the first request, which the local timer sends, fails. The reconciliation of the refused
    // completion sends its own request, and a failure of that request would end the run.
    let expirationRequests = 0;
    const rejectingQueue = new Proxy(queue, {
      get(target, property, receiver) {
        if (property === "expireOwned") {
          return async (...args: Parameters<Queue["expireOwned"]>) => {
            expirationRequests += 1;
            if (expirationRequests > 1) return target.expireOwned(...args);
            expirationStarted.resolve();
            throw expirationFailure;
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const id = await queue.enqueue("expiration-rejection", null, { executionTimeoutMs: 50 });
    let signal: AbortSignal | undefined;
    const worker = new Worker(rejectingQueue, {
      workerName: "expiration-rejection-worker",
      leaseMs: 5_000,
      heartbeatMs: 1_000,
    }).handle("expiration-rejection", async (_payload, context) => {
      signal = context.signal;
      await releaseHandler.promise;
      return null;
    });

    process.on("unhandledRejection", recordUnhandledRejection);
    const execution = worker.runOnce();
    try {
      await expirationStarted.promise;
      await sleep(0);
      expect(unhandledRejections).toEqual([]);
      // A failed request does not confirm the expiry, so the attempt keeps its task.
      expect(signal?.aborted).toBe(false);
      releaseHandler.resolve();
      await expect(execution).resolves.toBe(true);
    } finally {
      releaseHandler.resolve();
      await execution.catch(() => undefined);
      process.off("unhandledRejection", recordUnhandledRejection);
    }
    expect(unhandledRejections).toEqual([]);
    // The late completion meets the passed timeout in PostgreSQL. The reconciliation then closes
    // the attempt through expire_owned_v1.
    await expect(admin.getTask(id)).resolves.toMatchObject({
      currentAttempt: 2,
      error: { name: "ExecutionTimeout" },
    });
  });

  it("keeps lease recovery authoritative when it wins an attempt-timeout race", async () => {
    const expirationStarted = deferred();
    const releaseExpiration = deferred();
    const localTimerLeadMs = 400;
    const racingQueue = new Proxy(queue, {
      get(target, property, receiver) {
        if (property === "claim") {
          return async (...args: Parameters<Queue["claim"]>) => {
            const claimed = await target.claim(...args);
            if (claimed?.attemptTimeoutAt) {
              claimed.attemptTimeoutAt = new Date(
                claimed.attemptTimeoutAt.getTime() - localTimerLeadMs,
              );
            }
            return claimed;
          };
        }
        if (property === "expireOwned") {
          return async (...args: Parameters<Queue["expireOwned"]>) => {
            expirationStarted.resolve();
            await releaseExpiration.promise;
            return target.expireOwned(...args);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const id = await queue.enqueue("timeout-lease-race", null, {
      executionTimeoutMs: 500,
      maxAttempts: 2,
    });
    const reasons: unknown[] = [];
    const worker = new Worker(racingQueue, {
      workerName: "timeout-lease-race-worker",
      leaseMs: 5_000,
      heartbeatMs: 1_000,
      retryDelayMs: 0,
    }).handle("timeout-lease-race", async (_payload, context) => {
      await new Promise<void>((_resolve, reject) => {
        context.signal.addEventListener(
          "abort",
          () => {
            reasons.push(context.signal.reason);
            reject(context.signal.reason);
          },
          { once: true },
        );
      });
      return null;
    });

    const execution = worker.runOnce();
    try {
      await expirationStarted.promise;
      await pool.query(
        `UPDATE workhorse.task_runtime
            SET expires_at = clock_timestamp() - interval '1 ms',
                attempt_timeout_at = clock_timestamp() + interval '1 second'
          WHERE task_id = $1`,
        [id],
      );
      expect(await queue.recoverExpired(100, 0)).toBe(1);
      releaseExpiration.resolve();
      await expect(execution).resolves.toBe(true);
    } finally {
      releaseExpiration.resolve();
      await execution.catch(() => undefined);
    }

    // The handler runs until PostgreSQL answers, and that answer is that recovery took the task.
    expect(reasons).toEqual([new Error("Task lease was lost")]);
    await expect(admin.getTask(id)).resolves.toMatchObject({ state: "ready", currentAttempt: 2 });
    const history = await pool.query<{ outcome: string }>(
      "SELECT outcome FROM workhorse.attempt_history WHERE task_id = $1",
      [id],
    );
    expect(history.rows).toEqual([{ outcome: "lease_expired" }]);
  });

  it("materializes cancellation requested before an overdue deadline without stranding runtime", async () => {
    // A claim skips a task whose deadline has passed. The deadline is far away when the task is
    // claimed, and the test moves it into the past after the cancellation request. Under load, a
    // deadline only a short time after the enqueue can pass before the claim.
    const id = await queue.enqueue("cancel-before-deadline", null, {
      deadline: new Date(Date.now() + 60_000),
      maxAttempts: 3,
    });
    const claimed = await queue.claim("cancel-before-deadline-worker", { leaseMs: 5_000 });
    expect(claimed?.id).toBe(id);
    expect((await queue.cancel(id, { reason: "operator won" })).status).toBe("cancel_requested");
    await pool.query(
      `UPDATE workhorse.task SET deadline_at = clock_timestamp() - interval '1 second'
        WHERE id = $1`,
      [id],
    );
    await pool.query(
      `UPDATE workhorse.task_runtime SET deadline_at = clock_timestamp() - interval '1 second'
        WHERE task_id = $1`,
      [id],
    );
    expect(await queue.recoverExpired()).toBe(1);
    expect(await admin.getTask(id)).toMatchObject({
      state: "canceled",
      error: { name: "CancellationRequested", reason: "operator won" },
    });
    const evidence = await pool.query<{ outcome: string; source: string }>(
      `SELECT history.outcome, event.details->>'source' AS source
         FROM workhorse.attempt_history history
         JOIN workhorse.task_event event ON event.task_id = history.task_id
          AND event.attempt = history.attempt AND event.event_type = 'canceled'
        WHERE history.task_id = $1`,
      [id],
    );
    expect(evidence.rows).toEqual([{ outcome: "canceled", source: "deadline_reaper" }]);
  });

  it("times out an attempt behind timed-out attempts that wait for their cancellation", async () => {
    // The worker of a cancel-requested attempt still holds its lease, so the timeout scan must not
    // lock the attempt. A limit of three leaves no room for the canceled rows (SM-1866).
    const canceled = 3;
    const ids: string[] = [];
    for (let index = 0; index <= canceled; index += 1) {
      ids.push(
        await queue.enqueue("timeout-behind-cancel", null, {
          executionTimeoutMs: 60_000,
          maxAttempts: 2,
        }),
      );
      const claimed = await queue.claim("timeout-behind-cancel-worker", { leaseMs: 60_000 });
      expect(claimed?.id).toBe(ids[index]);
    }
    const timedOut = ids[canceled]!;
    for (const id of ids.slice(0, canceled)) {
      expect((await queue.cancel(id)).status).toBe("cancel_requested");
    }
    // The canceled attempts timed out first, so the scan order puts them before the other one.
    await pool.query(
      `UPDATE workhorse.task_runtime
          SET attempt_timeout_at = clock_timestamp()
            - CASE WHEN task_id = $2 THEN interval '1 second' ELSE interval '2 seconds' END
        WHERE task_id = ANY($1::uuid[])`,
      [ids, timedOut],
    );

    const recovered = await pool.query<{ count: number }>(
      "SELECT workhorse.recover_expired_v1($1) AS count",
      [canceled],
    );
    expect(recovered.rows).toEqual([{ count: 1 }]);
    expect(await admin.getTask(timedOut)).toMatchObject({ state: "ready", currentAttempt: 2 });
    const history = await pool.query<{ outcome: string }>(
      "SELECT outcome FROM workhorse.attempt_history WHERE task_id = $1",
      [timedOut],
    );
    expect(history.rows).toEqual([{ outcome: "timeout" }]);
    for (const id of ids.slice(0, canceled)) {
      expect(await admin.getTask(id)).toMatchObject({ state: "active", currentAttempt: 1 });
    }
  });

  it("cancels an attempt whose timeout passed before its deadline and its cancellation", async () => {
    // The timeout is earlier than the deadline, so the deadline scan leaves the row to the timeout
    // scan. The pending cancellation then wins, as it does in terminalize_deadline_v1.
    const id = await queue.enqueue("timeout-then-deadline-cancel", null, {
      deadline: new Date(Date.now() + 60_000),
      executionTimeoutMs: 60_000,
      maxAttempts: 3,
    });
    const claimed = await queue.claim("timeout-then-deadline-cancel-worker", { leaseMs: 60_000 });
    expect(claimed?.id).toBe(id);
    expect((await queue.cancel(id, { reason: "operator won" })).status).toBe("cancel_requested");
    await pool.query(
      `UPDATE workhorse.task SET deadline_at = clock_timestamp() - interval '1 second'
        WHERE id = $1`,
      [id],
    );
    await pool.query(
      `UPDATE workhorse.task_runtime
          SET deadline_at = clock_timestamp() - interval '1 second',
              attempt_timeout_at = clock_timestamp() - interval '2 seconds'
        WHERE task_id = $1`,
      [id],
    );

    expect(await queue.recoverExpired()).toBe(1);
    expect(await admin.getTask(id)).toMatchObject({
      state: "canceled",
      error: { name: "CancellationRequested", reason: "operator won" },
    });
    const evidence = await pool.query<{ outcome: string; source: string }>(
      `SELECT history.outcome, event.details->>'source' AS source
         FROM workhorse.attempt_history history
         JOIN workhorse.task_event event ON event.task_id = history.task_id
          AND event.attempt = history.attempt AND event.event_type = 'canceled'
        WHERE history.task_id = $1`,
      [id],
    );
    expect(evidence.rows).toEqual([{ outcome: "canceled", source: "deadline_reaper" }]);
  });

  it("classifies the earliest elapsed deadline or execution-timeout boundary", async () => {
    const timeoutFirstId = await queue.enqueue("timeout-before-deadline", null, {
      deadline: new Date(Date.now() + 60_000),
      executionTimeoutMs: 5_000,
      maxAttempts: 2,
    });
    const timeoutFirst = await queue.claim("timeout-before-deadline-worker", { leaseMs: 5_000 });
    expect(timeoutFirst?.id).toBe(timeoutFirstId);
    await pool.query(
      `UPDATE workhorse.task SET deadline_at = clock_timestamp() - interval '1 second'
        WHERE id = $1`,
      [timeoutFirstId],
    );
    await pool.query(
      `UPDATE workhorse.task_runtime
          SET deadline_at = clock_timestamp() - interval '1 second',
              attempt_timeout_at = clock_timestamp() - interval '2 seconds'
        WHERE task_id = $1`,
      [timeoutFirstId],
    );
    expect(await queue.recoverExpired()).toBe(1);
    expect(await admin.getTask(timeoutFirstId)).toMatchObject({
      state: "ready",
      currentAttempt: 2,
      error: { name: "ExecutionTimeout" },
    });
    expect(await queue.recoverExpired()).toBe(1);
    expect(await admin.getTask(timeoutFirstId)).toMatchObject({
      state: "failed",
      currentAttempt: 2,
      error: { name: "DeadlineExceeded" },
    });

    const deadlineFirstId = await queue.enqueue("deadline-before-timeout", null, {
      deadline: new Date(Date.now() + 60_000),
      executionTimeoutMs: 5_000,
      maxAttempts: 2,
    });
    const deadlineFirst = await queue.claim("deadline-before-timeout-worker", { leaseMs: 5_000 });
    expect(deadlineFirst?.id).toBe(deadlineFirstId);
    await pool.query(
      `UPDATE workhorse.task SET deadline_at = clock_timestamp() - interval '2 seconds'
        WHERE id = $1`,
      [deadlineFirstId],
    );
    await pool.query(
      `UPDATE workhorse.task_runtime
          SET deadline_at = clock_timestamp() - interval '2 seconds',
              attempt_timeout_at = clock_timestamp() - interval '1 second'
        WHERE task_id = $1`,
      [deadlineFirstId],
    );
    expect(await queue.expireOwned(deadlineFirst!, "deadline-before-timeout-worker")).toBe(
      "deadline_exceeded",
    );
    expect(await admin.getTask(deadlineFirstId)).toMatchObject({
      state: "failed",
      currentAttempt: 1,
      error: { name: "DeadlineExceeded" },
    });
    const outcomes = await pool.query<{ task_id: string; outcome: string }>(
      `SELECT task_id::text, outcome FROM workhorse.attempt_history
        WHERE task_id = ANY($1::uuid[]) ORDER BY task_id, attempt`,
      [[timeoutFirstId, deadlineFirstId]],
    );
    expect(outcomes.rows).toEqual(
      expect.arrayContaining([
        { task_id: timeoutFirstId, outcome: "timeout" },
        { task_id: deadlineFirstId, outcome: "deadline_exceeded" },
      ]),
    );
  });

  it("returns cancellation after waiting behind a concurrent cancellation request", async () => {
    const id = await queue.enqueue("expire-cancel-race", null, {
      deadline: new Date(Date.now() + 60_000),
    });
    const claimed = await queue.claim("expire-cancel-race-worker", { leaseMs: 5_000 });
    expect(claimed?.id).toBe(id);
    await pool.query(
      `UPDATE workhorse.task SET deadline_at = clock_timestamp() - interval '1 second'
        WHERE id = $1`,
      [id],
    );
    await pool.query(
      `UPDATE workhorse.task_runtime SET deadline_at = clock_timestamp() - interval '1 second'
        WHERE task_id = $1`,
      [id],
    );

    const cancelClient = await pool.connect();
    try {
      await cancelClient.query("BEGIN");
      await cancelClient.query("SELECT status FROM workhorse.cancel_v1($1, NULL, $2)", [
        id,
        "cancel won row lock",
      ]);
      const expiring = queue.expireOwned(claimed!, "expire-cancel-race-worker");
      await sleep(25);
      await cancelClient.query("COMMIT");
      expect(await expiring).toBe("cancel_requested");
    } finally {
      await cancelClient.query("ROLLBACK").catch(() => undefined);
      cancelClient.release();
    }
    expect(await queue.acknowledgeCancel(claimed!, "expire-cancel-race-worker")).toBe(true);
    expect(await admin.getTask(id)).toMatchObject({
      state: "canceled",
      error: { name: "CancellationRequested", reason: "cancel won row lock" },
    });
  });

  it("excludes durable wait suspension from attempt execution budget while deadlines keep running", async () => {
    let activations = 0;
    // The pause alone outlasts the execution budget, so the second activation succeeds only if the
    // suspension is excluded. The budget still leaves a loaded runner room for both activations.
    const timeoutId = await queue.enqueue("wait-timeout-budget", null, {
      executionTimeoutMs: 1_000,
    });
    const timeoutWorker = new Worker(queue, {
      workerName: "wait-timeout-budget-worker",
      leaseMs: 5_000,
      heartbeatMs: 100,
    }).handle("wait-timeout-budget", async (_payload, context) => {
      activations += 1;
      if (activations === 1) await context.sleep("pause", 1_200);
      return { activations };
    });
    expect(await timeoutWorker.runOnce()).toBe(true);
    // The wake time is judged by PostgreSQL's clock, so wait until PostgreSQL promotes the task.
    await vi.waitFor(
      async () => {
        await queue.promote();
        expect(await admin.getTask(timeoutId)).toMatchObject({ state: "ready" });
      },
      { timeout: 10_000, interval: 50 },
    );
    expect(await timeoutWorker.runOnce()).toBe(true);
    expect(await admin.getTask(timeoutId)).toMatchObject({
      state: "succeeded",
      currentAttempt: 1,
      result: { activations: 2 },
    });

    const deadlineId = await queue.enqueue("wait-deadline", null, {
      deadline: new Date(Date.now() + 60_000),
      executionTimeoutMs: 5_000,
    });
    const deadlineWorker = new Worker(queue, {
      workerName: "wait-deadline-worker",
      leaseMs: 5_000,
      heartbeatMs: 100,
    }).handle("wait-deadline", async (_payload, context) => {
      await context.sleep("long-pause", 1_000);
      return null;
    });
    expect(await deadlineWorker.runOnce()).toBe(true);
    expect(await admin.getTask(deadlineId)).toMatchObject({ state: "scheduled" });
    // The deadline has to expire while the task is suspended. A real 120 ms deadline raced this
    // setup on a loaded runner: the handler saw it pass and failed the attempt itself, leaving
    // recovery nothing to reclaim. Expiring it here keeps the assertion on recovery.
    await pool.query(
      `UPDATE workhorse.task_runtime SET deadline_at = clock_timestamp() - interval '1 second'
        WHERE task_id = $1`,
      [deadlineId],
    );
    expect(await queue.recoverExpired()).toBe(1);
    expect(await admin.getTask(deadlineId)).toMatchObject({
      state: "failed",
      currentAttempt: 1,
      error: { name: "DeadlineExceeded" },
    });
  });

  it("reports deadline and active execution-timeout pressure without broad terminal indexes", async () => {
    const deadline = new Date(Date.now() + 30_000);
    const id = await queue.enqueue("deadline-health", null, {
      deadline,
      executionTimeoutMs: 5_000,
    });
    expect((await queue.claim("deadline-health-worker", { leaseMs: 10_000 }))?.id).toBe(id);
    const health = await queue.health();
    expect(health.deadlinePressure).toEqual({
      pending: 1,
      overdue: 0,
      dueWithinMinute: 1,
      earliestAt: deadline,
    });
    expect(health.activeExecutionTimeouts).toBe(1);
    expect(health.overdueExecutionTimeouts).toBe(0);
    const indexes = await pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
        WHERE schemaname = 'workhorse'
          AND indexname IN ('task_runtime_deadline_idx', 'task_runtime_timeout_idx')
        ORDER BY indexname`,
    );
    expect(indexes.rows).toEqual([
      expect.objectContaining({
        indexname: "task_runtime_deadline_idx",
        indexdef: expect.stringContaining("WHERE (deadline_at IS NOT NULL)"),
      }),
      expect.objectContaining({
        indexname: "task_runtime_timeout_idx",
        indexdef: expect.stringContaining(
          "WHERE ((state = 'active'::text) AND (attempt_timeout_at IS NOT NULL))",
        ),
      }),
    ]);
  });

  it("lock-orders cancellation against completion, failure, heartbeat, checkpoint, and wait", async () => {
    const transitions: Array<{
      name: string;
      query: string;
      expected: Record<string, unknown>;
    }> = [
      {
        name: "complete",
        query: "SELECT workhorse.complete_v1($1, $2, $3, 'null'::jsonb) AS accepted",
        expected: { accepted: false },
      },
      {
        name: "fail",
        query: 'SELECT workhorse.fail_v1($1, $2, $3, \'{"name":"late"}\'::jsonb, 0) AS state',
        expected: { state: "cancel_requested" },
      },
      {
        name: "heartbeat",
        query: "SELECT workhorse.heartbeat_v1($1, $2, $3, 5000) AS status",
        expected: { status: "cancel_requested" },
      },
      {
        name: "checkpoint",
        query: "SELECT status FROM workhorse.save_checkpoint_v1($1, $2, $3, 'late', 'null'::jsonb)",
        expected: { status: "stale" },
      },
      {
        name: "wait",
        query: "SELECT status FROM workhorse.schedule_wait_v1($1, $2, $3, 'late', 1000, NULL)",
        expected: { status: "stale" },
      },
    ];

    for (const transition of transitions) {
      const workerId = `race-${transition.name}`;
      const id = await queue.enqueue(`race-${transition.name}`, null, { maxAttempts: 1 });
      const claimed = await queue.claim(workerId, { leaseMs: 5_000 });
      expect(claimed?.id).toBe(id);
      const locker = await pool.connect();
      try {
        await locker.query("BEGIN");
        const requested = await locker.query<{ status: string }>(
          "SELECT status FROM workhorse.cancel_v1($1, 'race-test', $2)",
          [id, transition.name],
        );
        expect(requested.rows[0]?.status).toBe("cancel_requested");
        const later = pool.query(transition.query, [id, workerId, claimed!.fenceToken.toString()]);
        await locker.query("COMMIT");
        expect((await later).rows[0]).toEqual(transition.expected);
      } finally {
        await locker.query("ROLLBACK").catch(() => undefined);
        locker.release();
      }
      expect(await queue.acknowledgeCancel(claimed!, workerId)).toBe(true);
    }

    for (const terminal of ["complete", "fail"] as const) {
      const workerId = `terminal-wins-${terminal}`;
      const id = await queue.enqueue(`terminal-wins-${terminal}`, null, { maxAttempts: 1 });
      const claimed = await queue.claim(workerId, { leaseMs: 5_000 });
      const locker = await pool.connect();
      try {
        await locker.query("BEGIN");
        let committedState: string | boolean;
        if (terminal === "complete") {
          committedState = (
            await locker.query<{ accepted: boolean }>(
              "SELECT workhorse.complete_v1($1, $2, $3, 'null'::jsonb) AS accepted",
              [id, workerId, claimed!.fenceToken.toString()],
            )
          ).rows[0]!.accepted;
        } else {
          committedState = (
            await locker.query<{ state: string }>(
              'SELECT workhorse.fail_v1($1, $2, $3, \'{"name":"terminal"}\'::jsonb, 0) AS state',
              [id, workerId, claimed!.fenceToken.toString()],
            )
          ).rows[0]!.state;
        }
        expect(committedState).toBe(terminal === "complete" ? true : "failed");
        const cancellation = queue.cancel(id);
        await locker.query("COMMIT");
        expect(await cancellation).toMatchObject({
          status: "already_terminal",
          state: terminal === "complete" ? "succeeded" : "failed",
        });
      } finally {
        await locker.query("ROLLBACK").catch(() => undefined);
        locker.release();
      }
    }
  });

  it("rejects a NULL batch limit or lease before claiming any task on either tier", async () => {
    const fullQueue = `null-limit-full-${randomUUID()}`;
    const fastQueue = `null-limit-fast-${randomUUID()}`;
    await expect(
      admin.setQueueTier(fastQueue, "fast", adminAudit("move to the fast tier")),
    ).resolves.toBe("fast");
    // More ready tasks than any accepted limit, so an unbounded claim would be visible.
    for (const queueName of [fullQueue, fastQueue]) {
      await queue.enqueueMany(
        Array.from({ length: 101 }, (_, ordinal) => ({
          type: "null-limit",
          payload: { ordinal },
          options: { queue: queueName },
        })),
      );
    }

    for (const queueName of [fullQueue, fastQueue]) {
      await expect(
        pool.query(SQL_STATEMENTS.claim_many_v2, [
          queueName,
          "null-limit-worker",
          null,
          30_000,
          null,
        ]),
      ).rejects.toMatchObject({ code: "P0001", message: "limit must be between 1 and 100" });
      await expect(
        pool.query(SQL_STATEMENTS.claim_many_v2, [queueName, "null-lease-worker", 1, null, null]),
      ).rejects.toMatchObject({
        code: "P0001",
        message: "lease_ms must be between 100 and 86400000",
      });
    }
    const active = await pool.query<{ queue_name: string; count: number }>(
      `SELECT queue_name, count(*)::integer AS count
         FROM (SELECT queue_name, state FROM workhorse.task_runtime
               UNION ALL
               SELECT queue_name, state FROM workhorse.fast_task_runtime) runtime
        WHERE queue_name = ANY($1::text[]) AND state = 'active'
        GROUP BY queue_name`,
      [[fullQueue, fastQueue]],
    );
    expect(active.rows).toEqual([]);
  });

  it("claims exclusively and rejects stale completion after recovery", async () => {
    const id = await queue.enqueue("email", { to: "a@example.com" }, { maxAttempts: 2 });
    const first = await queue.claim("worker-a", { leaseMs: 100 });
    expect(first?.id).toBe(id);
    expect(await queue.claim("worker-b", { leaseMs: 100 })).toBeNull();
    await sleep(130);
    expect(await queue.recoverExpired()).toBe(1);
    expect((await admin.getTask(id))?.fenceToken).toBe(0n);
    const second = await queue.claim("worker-b", { leaseMs: 1_000 });
    expect(second?.attempt).toBe(2);
    expect(second!.fenceToken).toBeGreaterThan(first!.fenceToken);
    expect(await queue.complete(first!, "worker-a", { stale: true })).toBe(false);
    expect(await queue.complete(second!, "worker-b", { delivered: true })).toBe(true);
    expect((await admin.getTask<{ delivered: boolean }>(id))?.result).toEqual({ delivered: true });
  });

  it("enforces queue concurrency atomically across competing claims", async () => {
    const queueName = `concurrency-total-${randomUUID()}`;
    await queue.syncConcurrencyPolicies("test", [{ queue: queueName, maxActive: 1 }]);
    const firstId = await queue.enqueue("limited", { ordinal: 1 }, { queue: queueName });
    const secondId = await queue.enqueue("limited", { ordinal: 2 }, { queue: queueName });

    // Both claims leave at once on separate pooled connections, so the limit is enforced by the
    // admission write rather than by the test's ordering.
    const contested = await Promise.all(
      ["total-worker-a", "total-worker-b"].map(async (workerId) => ({
        workerId,
        claim: await queue.claim(workerId, { queue: queueName }),
      })),
    );
    const admitted = contested.filter((attempt) => attempt.claim !== null);
    expect(admitted).toHaveLength(1);
    expect(admitted[0]!.claim!.id).toBe(firstId);

    await expect(queue.complete(admitted[0]!.claim!, admitted[0]!.workerId, null)).resolves.toBe(
      true,
    );
    await expect(queue.claim("total-worker-c", { queue: queueName })).resolves.toMatchObject({
      id: secondId,
    });
  });

  it("serializes first policy activation against claims that already started", async () => {
    const queueName = `concurrency-activation-${randomUUID()}`;
    await queue.enqueue("limited", { ordinal: 1 }, { queue: queueName });
    await queue.enqueue("limited", { ordinal: 2 }, { queue: queueName });
    const deployment = await pool.connect();

    try {
      await deployment.query("BEGIN");
      await deployment.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('workhorse:concurrency-policy:' || $1, 0))",
        [queueName],
      );
      const claims = Promise.all([
        queue.claim("activation-worker-a", { queue: queueName }),
        queue.claim("activation-worker-b", { queue: queueName }),
      ]);
      await sleep(20);
      await deployment.query(
        "SELECT * FROM workhorse.sync_concurrency_policies_v1($1, $2::jsonb, true)",
        ["activation-test", JSON.stringify([{ queue: queueName, maxActive: 1 }])],
      );
      await deployment.query("COMMIT");

      const admitted = (await claims).filter((task) => task !== null);
      expect(admitted).toHaveLength(1);
      await expect(queue.claim("activation-worker-c", { queue: queueName })).resolves.toBeNull();
    } finally {
      await deployment.query("ROLLBACK").catch(() => undefined);
      deployment.release();
    }
  });

  it("does not serialize heartbeat lease renewal with policy admission", async () => {
    const queueName = `concurrency-heartbeat-${randomUUID()}`;
    await queue.syncConcurrencyPolicies("heartbeat-test", [{ queue: queueName, maxActive: 1 }]);
    await queue.enqueue("limited", { ordinal: 1 }, { queue: queueName });
    await queue.enqueue("limited", { ordinal: 2 }, { queue: queueName });
    const held = await queue.claim("heartbeat-holder", { queue: queueName, leaseMs: 100 });
    const heartbeat = await pool.connect();

    try {
      await heartbeat.query("BEGIN");
      await expect(
        heartbeat.query<{ status: string }>(
          "SELECT workhorse.heartbeat_v1($1, $2, $3, 1000) AS status",
          [held!.id, "heartbeat-holder", held!.fenceToken.toString()],
        ),
      ).resolves.toMatchObject({ rows: [{ status: "accepted" }] });
      await sleep(120);

      const competing = queue.claim("heartbeat-competitor", { queue: queueName });
      await expect(competing).resolves.toMatchObject({ type: "limited" });
      await heartbeat.query("COMMIT");
    } finally {
      await heartbeat.query("ROLLBACK").catch(() => undefined);
      heartbeat.release();
    }
  });

  it("computes claim lease timestamps after waiting for policy locks", async () => {
    const queueName = `concurrency-timestamp-${randomUUID()}`;
    await queue.syncConcurrencyPolicies("timestamp-test", [{ queue: queueName, maxActive: 1 }]);
    await queue.enqueue("limited", {}, { queue: queueName });
    const blocker = await pool.connect();

    try {
      await blocker.query("BEGIN");
      // A policy synchronization holds this lock, and every claim of the queue waits for it.
      await blocker.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('workhorse:concurrency-policy:' || $1, 0))",
        [queueName],
      );
      const blockerPid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
        .rows[0]!.pid;
      const leaseMs = 30_000;
      const claiming = queue.claim("timestamp-worker", { queue: queueName, leaseMs });
      await vi.waitFor(
        async () => {
          const waiting = await pool.query<{ count: number }>(
            `SELECT count(*)::integer AS count FROM pg_stat_activity
              WHERE $1::integer = ANY(pg_blocking_pids(pid))`,
            [blockerPid],
          );
          expect(waiting.rows[0]!.count).toBe(1);
        },
        { timeout: 10_000, interval: 20 },
      );
      // Every timestamp comes from PostgreSQL's clock. A lease computed before the wait would end
      // before this release time plus the lease.
      const releasedAt = (
        await blocker.query<{ at: string }>("SELECT clock_timestamp()::text AS at")
      ).rows[0]!.at;
      await blocker.query("COMMIT");

      const claimed = await claiming;
      expect(claimed).not.toBeNull();
      const bounds = await pool.query<{ after_release: boolean; before_now: boolean }>(
        `SELECT expires_at >= $2::timestamptz + $3 * interval '1 millisecond' AS after_release,
                expires_at <= clock_timestamp() + $3 * interval '1 millisecond' AS before_now
           FROM workhorse.task_runtime WHERE task_id = $1`,
        [claimed!.id, releasedAt, leaseMs],
      );
      expect(bounds.rows[0]).toEqual({ after_release: true, before_now: true });
    } finally {
      await blocker.query("ROLLBACK").catch(() => undefined);
      blocker.release();
    }
  });

  it("uses bounded work-conserving lookahead when the FIFO head key is saturated", async () => {
    const queueName = `concurrency-key-${randomUUID()}`;
    await queue.syncConcurrencyPolicies("test", [
      { queue: queueName, maxActive: 3, maxActivePerKey: 1 },
    ]);
    const firstA = await queue.enqueue("keyed", {}, { queue: queueName, concurrencyKey: "a" });
    await queue.enqueue("keyed", {}, { queue: queueName, concurrencyKey: "a" });
    const firstB = await queue.enqueue("keyed", {}, { queue: queueName, concurrencyKey: "b" });

    await expect(queue.claim("key-worker-a", { queue: queueName })).resolves.toMatchObject({
      id: firstA,
    });
    await expect(queue.claim("key-worker-b", { queue: queueName })).resolves.toMatchObject({
      id: firstB,
    });
    await expect(queue.claim("key-worker-c", { queue: queueName })).resolves.toBeNull();
  });

  it("locks no ready row when every key in the window is saturated", async () => {
    const queueName = `concurrency-key-locks-${randomUUID()}`;
    await queue.syncConcurrencyPolicies("test", [
      { queue: queueName, maxActive: 10, maxActivePerKey: 1 },
    ]);
    for (const key of ["a", "a", "b", "b"]) {
      await queue.enqueue("keyed", {}, { queue: queueName, concurrencyKey: key });
    }
    await expect(queue.claim("lock-worker-a", { queue: queueName })).resolves.not.toBeNull();
    await expect(queue.claim("lock-worker-b", { queue: queueName })).resolves.not.toBeNull();

    // The claim holds its transaction open, so a second session sees every row lock it took.
    const claimer = await pool.connect();
    try {
      await claimer.query("BEGIN");
      const claimed = await claimer.query(SQL_STATEMENTS["claim_v1"], [
        queueName,
        "lock-worker-c",
        30_000,
      ]);
      expect(claimed.rowCount).toBe(0);
      await expect(lockedReadyRows(queueName)).resolves.toBe(0);
    } finally {
      await claimer.query("ROLLBACK").catch(() => undefined);
      claimer.release();
    }
  });

  it("locks only the row an admitting claim takes", async () => {
    const queueName = `concurrency-key-one-lock-${randomUUID()}`;
    await queue.syncConcurrencyPolicies("test", [
      { queue: queueName, maxActive: 10, maxActivePerKey: 1 },
    ]);
    for (const key of ["a", "a", "b", "b"]) {
      await queue.enqueue("keyed", {}, { queue: queueName, concurrencyKey: key });
    }
    await expect(queue.claim("one-lock-worker-a", { queue: queueName })).resolves.not.toBeNull();

    const claimer = await pool.connect();
    try {
      await claimer.query("BEGIN");
      const claimed = await claimer.query(SQL_STATEMENTS["claim_v1"], [
        queueName,
        "one-lock-worker-b",
        30_000,
      ]);
      expect(claimed.rowCount).toBe(1);
      await expect(lockedReadyRows(queueName)).resolves.toBe(1);
    } finally {
      await claimer.query("ROLLBACK").catch(() => undefined);
      claimer.release();
    }
  });

  it("restores dispatch capacity at lease expiry without promising mutual exclusion", async () => {
    const queueName = `concurrency-expiry-${randomUUID()}`;
    await queue.syncConcurrencyPolicies("test", [{ queue: queueName, maxActive: 1 }]);
    await queue.enqueue("expiring", { ordinal: 1 }, { queue: queueName });
    const secondId = await queue.enqueue("expiring", { ordinal: 2 }, { queue: queueName });

    await expect(
      queue.claim("expiry-worker-a", { queue: queueName, leaseMs: 100 }),
    ).resolves.toMatchObject({ payload: { ordinal: 1 } });
    await sleep(120);
    await expect(queue.claim("expiry-worker-b", { queue: queueName })).resolves.toMatchObject({
      id: secondId,
    });
  });

  it("synchronizes token-bucket policies and limits starts across completed tasks", async () => {
    const queueName = `rate-limit-total-${randomUUID()}`;
    await expect(
      queue.syncRateLimitPolicies("test", [
        {
          queue: queueName,
          rate: { limit: 1, intervalMs: 60_000, burst: 1 },
        },
      ]),
    ).resolves.toMatchObject([
      {
        namespace: "test",
        queue: queueName,
        rate: { limit: 1, intervalMs: 60_000, burst: 1 },
        perKey: null,
      },
    ]);

    const firstId = await queue.enqueue("rate-limited", { ordinal: 1 }, { queue: queueName });
    const secondId = await queue.enqueue("rate-limited", { ordinal: 2 }, { queue: queueName });
    const first = await queue.claim("rate-worker-a", { queue: queueName });
    expect(first?.id).toBe(firstId);
    await expect(queue.complete(first!, "rate-worker-a", null)).resolves.toBe(true);
    await expect(queue.claim("rate-worker-b", { queue: queueName })).resolves.toBeNull();
    await expect(queue.rateLimitStatuses([queueName])).resolves.toMatchObject([
      {
        queue: queueName,
        availableTokens: expect.any(Number),
        throttledReady: 1,
        throttledKeys: 0,
        nextEligibleAt: expect.any(Date),
        sampleCapped: false,
      },
    ]);

    // The bucket refills one token a minute, so time that passes between the claims under load
    // cannot refill it. Move the refill time back one interval instead of waiting for it.
    await pool.query(
      `UPDATE workhorse.admission_shard
          SET refilled_at = refilled_at - interval '60 seconds'
        WHERE queue_name = $1`,
      [queueName],
    );
    await expect(queue.claim("rate-worker-b", { queue: queueName })).resolves.toMatchObject({
      id: secondId,
    });
    await expect(queue.listRateLimitPolicies([queueName])).resolves.toMatchObject([
      {
        queue: queueName,
        rate: { limit: 1, intervalMs: 60_000, burst: 1 },
      },
    ]);
    // The deprecated alias stays for the rest of 0.x and reads through the new method.
    await expect(queue.rateLimitPolicies([queueName])).resolves.toEqual(
      await queue.listRateLimitPolicies([queueName]),
    );
  });

  it("admits another key while the FIFO head key is throttled", async () => {
    const queueName = `rate-limit-key-${randomUUID()}`;
    await queue.syncRateLimitPolicies("test", [
      {
        queue: queueName,
        rate: { limit: 100, intervalMs: 1_000, burst: 100 },
        // A key refills one token a minute, so time between the claims cannot refill key a.
        perKey: RateLimit.every(60_000),
      },
    ]);
    const firstA = await queue.enqueue("key-rate", {}, { queue: queueName, concurrencyKey: "a" });
    await queue.enqueue("key-rate", {}, { queue: queueName, concurrencyKey: "a" });
    const firstB = await queue.enqueue("key-rate", {}, { queue: queueName, concurrencyKey: "b" });

    await expect(queue.claim("key-rate-worker-a", { queue: queueName })).resolves.toMatchObject({
      id: firstA,
    });
    await expect(queue.claim("key-rate-worker-b", { queue: queueName })).resolves.toMatchObject({
      id: firstB,
    });
    await expect(queue.claim("key-rate-worker-c", { queue: queueName })).resolves.toBeNull();
  });

  it("consumes one queue token across competing claims and recovers by elapsed database time", async () => {
    const queueName = `rate-limit-atomic-${randomUUID()}`;
    const rate: RateLimit = RateLimit.every(60_000);
    expect(rate).toEqual({ limit: 1, intervalMs: 60_000, burst: 1 });
    const [policy] = await queue.syncRateLimitPolicies("test", [{ queue: queueName, rate }]);
    expect(policy?.rate).toEqual(rate);
    await queue.enqueueMany([
      { type: "atomic-rate", payload: { ordinal: 1 }, options: { queue: queueName } },
      { type: "atomic-rate", payload: { ordinal: 2 }, options: { queue: queueName } },
    ]);

    const claims = await Promise.all([
      queue.claim("atomic-rate-worker-a", { queue: queueName }),
      queue.claim("atomic-rate-worker-b", { queue: queueName }),
    ]);
    expect(claims.filter((claim) => claim !== null)).toHaveLength(1);
    await pool.query(
      `UPDATE workhorse.admission_shard
          SET refilled_at = clock_timestamp() - interval '30 seconds'
        WHERE queue_name = $1`,
      [queueName],
    );
    await expect(queue.claim("atomic-rate-worker-c", { queue: queueName })).resolves.toBeNull();
    await pool.query(
      `UPDATE workhorse.admission_shard
          SET refilled_at = clock_timestamp() - interval '60 seconds'
        WHERE queue_name = $1`,
      [queueName],
    );
    await expect(queue.claim("atomic-rate-worker-c", { queue: queueName })).resolves.not.toBeNull();
  });

  it("keeps competing batch claims within every concurrency and rate cap", async () => {
    // Policy queues admit a batch as a set, so this contends batch claims with single claims and
    // checks each cap against what the database holds afterwards.
    const suffix = randomUUID();
    const concurrencyQueue = `set-concurrency-${suffix}`;
    const perKeyQueue = `set-per-key-${suffix}`;
    const rateQueue = `set-rate-${suffix}`;
    const budgetQueue = `set-budget-${suffix}`;
    const budget = `set-budget-${suffix}`;
    await queue.syncConcurrencyPolicies("test", [
      { queue: concurrencyQueue, maxActive: 3 },
      { queue: perKeyQueue, maxActive: 50, maxActivePerKey: 2 },
    ]);
    await queue.syncRateLimitPolicies("test", [
      { queue: rateQueue, rate: { limit: 1, intervalMs: 3_600_000, burst: 4 } },
    ]);
    await queue.syncBudgets("test", [{ name: budget, maxActive: 5 }]);
    await queue.enqueueMany([
      ...Array.from({ length: 20 }, (_, ordinal) => ({
        type: "set-limited",
        payload: { ordinal },
        options: { queue: concurrencyQueue },
      })),
      ...Array.from({ length: 20 }, (_, ordinal) => ({
        type: "set-limited",
        payload: { ordinal },
        options: { queue: perKeyQueue, concurrencyKey: `key-${ordinal % 3}` },
      })),
      ...Array.from({ length: 20 }, (_, ordinal) => ({
        type: "set-limited",
        payload: { ordinal },
        options: { queue: rateQueue },
      })),
      ...Array.from({ length: 20 }, (_, ordinal) => ({
        type: "set-limited",
        payload: { ordinal },
        options: { queue: budgetQueue, budget },
      })),
    ]);

    const contend = async (queueName: string) => {
      const claims = await Promise.all(
        Array.from({ length: 6 }, async (_, index) =>
          index % 3 === 2
            ? [await queue.claim(`set-worker-${index}`, { queue: queueName })].filter(
                (claim) => claim !== null,
              )
            : await queue.claimMany(`set-worker-${index}`, 10, { queue: queueName }),
        ),
      );
      return claims.flat();
    };
    const [concurrencyClaims, perKeyClaims, rateClaims, budgetClaims] = await Promise.all([
      contend(concurrencyQueue),
      contend(perKeyQueue),
      contend(rateQueue),
      contend(budgetQueue),
    ]);

    // Nothing else holds these queues, so a free slot left unclaimed would also be a defect.
    expect(concurrencyClaims).toHaveLength(3);
    expect(perKeyClaims).toHaveLength(6);
    expect(rateClaims).toHaveLength(4);
    expect(budgetClaims).toHaveLength(5);
    for (const claims of [concurrencyClaims, perKeyClaims, rateClaims, budgetClaims]) {
      expect(new Set(claims.map((claim) => claim.id)).size).toBe(claims.length);
    }

    const active = await pool.query<{
      queue_name: string;
      concurrency_key: string | null;
      n: number;
    }>(
      `SELECT queue_name, concurrency_key, count(*)::int AS n
         FROM workhorse.task_runtime
        WHERE queue_name = ANY($1) AND state = 'active'
        GROUP BY 1, 2`,
      [[concurrencyQueue, perKeyQueue, rateQueue, budgetQueue]],
    );
    const activeIn = (queueName: string) =>
      active.rows
        .filter((row) => row.queue_name === queueName)
        .reduce((sum, row) => sum + row.n, 0);
    expect(activeIn(concurrencyQueue)).toBe(3);
    expect(activeIn(rateQueue)).toBe(4);
    expect(activeIn(budgetQueue)).toBe(5);
    expect(active.rows.filter((row) => row.queue_name === perKeyQueue).map((row) => row.n)).toEqual(
      [2, 2, 2],
    );
  });

  it.each([
    { cap: "concurrency", maxActive: 4 as number | undefined, burst: undefined },
    { cap: "rate", maxActive: undefined, burst: 4 as number | undefined },
  ])(
    "admits exactly the $cap cap across admission shards another claim holds",
    async ({ maxActive, burst }) => {
      // Four shards own one start each. An open claim spends its own shard, and a claim from another
      // session cannot see that start. It must still spend only the three shards it can lock.
      const queueName = `shard-boundary-${randomUUID()}`;
      if (maxActive !== undefined) {
        await queue.syncConcurrencyPolicies("test", [{ queue: queueName, maxActive }]);
      }
      if (burst !== undefined) {
        await queue.syncRateLimitPolicies("test", [
          { queue: queueName, rate: { limit: 1, intervalMs: 3_600_000, burst } },
        ]);
      }
      const shards = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM workhorse.admission_shard WHERE queue_name = $1",
        [queueName],
      );
      expect(shards.rows[0]!.n).toBe(4);

      const holder = await pool.connect();
      const listener = await pool.connect();
      const notifications: string[] = [];
      listener.on("notification", (message) => notifications.push(message.payload ?? ""));
      try {
        await listener.query("LISTEN workhorse_tasks");
        await queue.enqueueMany(
          Array.from({ length: 10 }, (_, ordinal) => ({
            type: "shard-boundary",
            payload: { ordinal },
            options: { queue: queueName },
          })),
        );
        await holder.query("BEGIN");
        await expect(
          holder.query(SQL_STATEMENTS.claim_many_v2, [queueName, "shard-holder", 1, 30_000, null]),
        ).resolves.toMatchObject({ rowCount: 1 });
        notifications.length = 0;

        await expect(
          queue.claimMany("shard-borrower", 10, { queue: queueName }),
        ).resolves.toHaveLength(3);
        // The borrower stopped short at a shard with room, so it wakes a worker for that room.
        await waitForDatabaseCondition(async () => notifications.includes(queueName));
        await holder.query("COMMIT");

        await expect(queue.claimMany("shard-over", 10, { queue: queueName })).resolves.toHaveLength(
          0,
        );
        const active = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM workhorse.task_runtime
            WHERE queue_name = $1 AND state = 'active'`,
          [queueName],
        );
        expect(active.rows[0]!.n).toBe(4);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await listener.query("UNLISTEN workhorse_tasks").catch(() => undefined);
        holder.release();
        listener.release();
      }
    },
  );

  it("publishes concurrency capacity only when a release leaves a full queue or key", async () => {
    // A release below every cap cannot unblock a claim, so it must not wake a busy worker.
    const suffix = randomUUID();
    const totalQueue = `capacity-total-${suffix}`;
    const keyQueue = `capacity-key-${suffix}`;
    const spareQueue = `capacity-spare-${suffix}`;
    await queue.syncConcurrencyPolicies("test", [
      { queue: totalQueue, maxActive: 3 },
      { queue: keyQueue, maxActive: 50, maxActivePerKey: 1 },
      { queue: spareQueue, maxActive: 50 },
    ]);
    await queue.enqueueMany([
      ...Array.from({ length: 6 }, (_, ordinal) => ({
        type: "capacity",
        payload: { ordinal },
        options: { queue: totalQueue },
      })),
      ...Array.from({ length: 2 }, (_, ordinal) => ({
        type: "capacity",
        payload: { ordinal },
        options: { queue: keyQueue, concurrencyKey: "only-key" },
      })),
      ...Array.from({ length: 2 }, (_, ordinal) => ({
        type: "capacity",
        payload: { ordinal },
        options: { queue: spareQueue },
      })),
    ]);
    const listener = await pool.connect();
    const notifications: string[] = [];
    listener.on("notification", (message) => notifications.push(message.payload ?? ""));
    const published = async (queueName: string): Promise<number> => {
      await sleep(100);
      const count = notifications.filter((payload) => payload === queueName).length;
      notifications.length = 0;
      return count;
    };
    try {
      await listener.query("LISTEN workhorse_tasks");
      const full = await queue.claimMany("capacity-worker", 3, { queue: totalQueue });
      expect(full).toHaveLength(3);
      await published(totalQueue);

      await expect(queue.complete(full[0]!, "capacity-worker", null)).resolves.toBe(true);
      await expect(published(totalQueue)).resolves.toBe(1);

      // Each of the queue's three admission shards owns one start, so this release leaves a full
      // shard even though the queue has room. A claim that has not committed may hold the other
      // shards, and this release cannot see what it admitted.
      await expect(queue.complete(full[1]!, "capacity-worker", null)).resolves.toBe(true);
      await expect(published(totalQueue)).resolves.toBe(1);

      // Two starts fill neither the queue nor the shard they count against.
      const spare = await queue.claimMany("capacity-worker", 2, { queue: spareQueue });
      expect(spare).toHaveLength(2);
      await published(spareQueue);
      await expect(queue.complete(spare[0]!, "capacity-worker", null)).resolves.toBe(true);
      await expect(published(spareQueue)).resolves.toBe(0);

      // One statement releases every row of a full queue, and its first row still sees the cap.
      await expect(
        queue.claimMany("capacity-worker", 2, { queue: totalQueue }),
      ).resolves.toHaveLength(2);
      await published(totalQueue);
      await pool.query(
        `DELETE FROM workhorse.task
          WHERE id IN (
            SELECT task_id FROM workhorse.task_runtime WHERE queue_name = $1 AND state = 'active'
          )`,
        [totalQueue],
      );
      await expect(published(totalQueue)).resolves.toBe(1);

      // The queue is far below max_active, but the task's concurrency key was full.
      const keyed = await queue.claim("capacity-worker", { queue: keyQueue });
      expect(keyed).not.toBeNull();
      await published(keyQueue);
      await expect(queue.complete(keyed!, "capacity-worker", null)).resolves.toBe(true);
      await expect(published(keyQueue)).resolves.toBe(1);
    } finally {
      await listener.query("UNLISTEN workhorse_tasks");
      listener.release();
    }
  });

  it("wakes a waiting claimer when a release races a claim that fills the queue", async () => {
    // A release that reads the queue while a claim has not committed must not miss the cap.
    const queueName = `capacity-race-${randomUUID()}`;
    await queue.syncConcurrencyPolicies("test", [{ queue: queueName, maxActive: 2 }]);
    await queue.enqueueMany(
      Array.from({ length: 3 }, (_, ordinal) => ({
        type: "capacity",
        payload: { ordinal },
        options: { queue: queueName },
      })),
    );
    const held = await queue.claim("race-holder", { queue: queueName });
    expect(held).not.toBeNull();

    const listener = await pool.connect();
    const claimer = await pool.connect();
    const completer = await pool.connect();
    const notifications: string[] = [];
    listener.on("notification", (message) => notifications.push(message.payload ?? ""));
    try {
      await listener.query("LISTEN workhorse_tasks");
      await claimer.query("BEGIN");
      await expect(
        claimer.query(SQL_STATEMENTS.claim_many_v2, [queueName, "race-claimer", 1, 30_000, null]),
      ).resolves.toMatchObject({ rowCount: 1 });

      await completer.query("BEGIN");
      const completion = completer.query(SQL_STATEMENTS.complete_v1, [
        held!.id,
        "race-holder",
        held!.fenceToken.toString(),
        null,
      ]);
      await sleep(50);
      // The claim commits and fills the queue while the release is still open.
      await claimer.query("COMMIT");
      await sleep(50);

      // The waiter reads the queue before the release commits.
      const waiter = queue.claim("race-waiter", { queue: queueName });
      await sleep(50);
      await expect(completion).resolves.toMatchObject({ rows: [{ accepted: true }] });
      await completer.query("COMMIT");

      // The waiter either takes the freed slot or, having found the queue full, hears the release.
      const claimed = await waiter;
      const published =
        claimed === null &&
        (await waitForDatabaseCondition(async () => notifications.includes(queueName)).then(
          () => true,
          () => false,
        ));
      expect({ claimed: claimed !== null, published }).not.toEqual({
        claimed: false,
        published: false,
      });
    } finally {
      await claimer.query("ROLLBACK").catch(() => undefined);
      await completer.query("ROLLBACK").catch(() => undefined);
      await listener.query("UNLISTEN workhorse_tasks");
      listener.release();
      claimer.release();
      completer.release();
    }
  });

  it("publishes capacity when an expired lease still fills the queue", async () => {
    // A claim that found the queue full may have counted a lease that expired since.
    const queueName = `capacity-expired-${randomUUID()}`;
    await queue.syncConcurrencyPolicies("test", [{ queue: queueName, maxActive: 2 }]);
    await queue.enqueueMany(
      Array.from({ length: 3 }, (_, ordinal) => ({
        type: "capacity",
        payload: { ordinal },
        options: { queue: queueName },
      })),
    );
    const [expired, live] = await queue.claimMany("capacity-worker", 2, { queue: queueName });
    expect(live).toBeDefined();
    await pool.query(
      "UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() - interval '1 second' WHERE task_id = $1",
      [expired!.id],
    );

    const listener = await pool.connect();
    const notifications: string[] = [];
    listener.on("notification", (message) => notifications.push(message.payload ?? ""));
    try {
      await listener.query("LISTEN workhorse_tasks");
      await expect(queue.complete(live!, "capacity-worker", null)).resolves.toBe(true);
      await expect(
        waitForDatabaseCondition(async () => notifications.includes(queueName)),
      ).resolves.toBeUndefined();
    } finally {
      await listener.query("UNLISTEN workhorse_tasks");
      listener.release();
    }
  });

  it("finds capacity from an expired lease at recovery, not when the lease expires", async () => {
    // An expiring lease changes no row, so no trigger publishes the capacity it returns.
    const queueName = `capacity-lease-expiry-${randomUUID()}`;
    const waiterName = "lease-expiry-waiter";
    const pollMs = 60_000;
    await queue.syncConcurrencyPolicies("test", [{ queue: queueName, maxActive: 2 }]);
    await queue.enqueueMany(
      Array.from({ length: 3 }, (_, ordinal) => ({
        type: "capacity",
        payload: { ordinal },
        options: { queue: queueName },
      })),
    );
    const [expiring, live] = await queue.claimMany("capacity-holder", 2, { queue: queueName });
    expect(live).toBeDefined();

    const claimMany = vi.spyOn(queue, "claimMany");
    const waiterClaims = () => claimMany.mock.calls.filter(([id]) => id === worker.id).length;
    const recoveries: WorkerMaintenanceTelemetry[] = [];
    const started = deferred<number>();
    const worker = new Worker(queue, {
      workerName: waiterName,
      queue: queueName,
      pollMs,
      maintenanceIntervalMs: pollMs,
      maintenanceRoutinePollMs: pollMs,
      registryIntervalMs: 0,
      onMaintenance: (telemetry) => {
        if (telemetry.phase === "recover") recoveries.push(telemetry);
      },
    }).handle("capacity", async () => {
      started.resolve(Date.now());
      return null;
    });
    const running = worker.run();
    const probe = await pool.connect();
    try {
      // The worker found the queue full and its startup recovery ran before the lease expired.
      await vi.waitFor(() => {
        expect(waiterClaims()).toBeGreaterThan(0);
        expect(recoveries).toHaveLength(1);
      });
      await sleep(200);
      const idleClaims = waiterClaims();
      for (const result of claimMany.mock.results) {
        await expect(result.value).resolves.toEqual([]);
      }

      await pool.query(
        "UPDATE workhorse.task_runtime SET expires_at = clock_timestamp() - interval '1 second' WHERE task_id = $1",
        [expiring!.id],
      );
      // A claim would succeed now. The probe rolls back so the slot stays free.
      await probe.query("BEGIN");
      await expect(
        probe.query(SQL_STATEMENTS.claim_many_v2, [
          queueName,
          "lease-expiry-probe",
          1,
          30_000,
          null,
        ]),
      ).resolves.toMatchObject({ rowCount: 1 });
      await probe.query("ROLLBACK");

      // The sleeping worker does not claim the free slot before its fallback poll.
      await sleep(1_000);
      expect(waiterClaims()).toBe(idleClaims);

      // Recovery releases the expired row while it still counts toward the cap, so it publishes.
      const recoveredAt = Date.now();
      await queue.tick();
      const claimedAt = await started.promise;
      expect(claimedAt - recoveredAt).toBeLessThan(pollMs / 4);
      expect(waiterClaims()).toBeGreaterThan(idleClaims);
    } finally {
      await probe.query("ROLLBACK").catch(() => undefined);
      probe.release();
      worker.stop();
      await running;
      claimMany.mockRestore();
    }
  });

  it("refills continuously between interval boundaries", async () => {
    const queueName = `rate-limit-continuous-${randomUUID()}`;
    await queue.syncRateLimitPolicies("test", [
      { queue: queueName, rate: { limit: 2, intervalMs: 1_000, burst: 2 } },
    ]);
    await queue.enqueueMany([
      { type: "continuous-rate", payload: 1, options: { queue: queueName } },
      { type: "continuous-rate", payload: 2, options: { queue: queueName } },
      { type: "continuous-rate", payload: 3, options: { queue: queueName } },
    ]);
    await expect(queue.claim("continuous-rate-a", { queue: queueName })).resolves.not.toBeNull();
    await expect(queue.claim("continuous-rate-b", { queue: queueName })).resolves.not.toBeNull();
    await pool.query(
      `UPDATE workhorse.admission_shard
          SET refilled_at = clock_timestamp() - interval '250 milliseconds'
        WHERE queue_name = $1`,
      [queueName],
    );

    const partial = (await queue.rateLimitStatuses([queueName]))[0]!.availableTokens;
    expect(partial).toBeGreaterThan(0.4);
    expect(partial).toBeLessThan(1);
    await expect(queue.claim("continuous-rate-c", { queue: queueName })).resolves.toBeNull();

    await pool.query(
      `UPDATE workhorse.admission_shard
          SET refilled_at = clock_timestamp() - interval '550 milliseconds'
        WHERE queue_name = $1`,
      [queueName],
    );
    await expect(queue.claim("continuous-rate-c", { queue: queueName })).resolves.not.toBeNull();
  });

  it("rolls token consumption back with a crashed claim transaction", async () => {
    const queueName = `rate-limit-rollback-${randomUUID()}`;
    await queue.syncRateLimitPolicies("test", [
      { queue: queueName, rate: { limit: 1, intervalMs: 60_000, burst: 1 } },
    ]);
    await queue.enqueueMany([
      { type: "rollback-rate", payload: 1, options: { queue: queueName } },
      { type: "rollback-rate", payload: 2, options: { queue: queueName } },
    ]);

    const transaction = await pool.connect();
    try {
      await transaction.query("BEGIN");
      await expect(
        new Queue(transaction).claim("rollback-rate-crashed", { queue: queueName }),
      ).resolves.not.toBeNull();
      await transaction.query("ROLLBACK");
    } finally {
      transaction.release();
    }

    await expect(
      queue.claim("rollback-rate-survivor", { queue: queueName }),
    ).resolves.not.toBeNull();
    await expect(queue.claim("rollback-rate-blocked", { queue: queueName })).resolves.toBeNull();
  });

  it("bounds durable state by pruning fully refilled key buckets during claims", async () => {
    const queueName = `rate-limit-key-pruning-${randomUUID()}`;
    await queue.syncRateLimitPolicies("test", [
      {
        queue: queueName,
        rate: { limit: 100, intervalMs: 1_000, burst: 100 },
        perKey: { limit: 1, intervalMs: 100, burst: 1 },
      },
    ]);
    for (const key of ["a", "b", "c"]) {
      await queue.enqueue("pruned-key-rate", null, { queue: queueName, concurrencyKey: key });
      const claimed = await queue.claim(`pruned-key-${key}`, { queue: queueName });
      await queue.complete(claimed!, `pruned-key-${key}`, null);
    }
    await pool.query(
      `UPDATE workhorse.rate_limit_bucket
          SET refilled_at = clock_timestamp() - interval '1 second'
        WHERE queue_name = $1 AND bucket_scope = 'key'`,
      [queueName],
    );
    await queue.enqueue("pruned-key-rate", null, {
      queue: queueName,
      concurrencyKey: "replacement",
    });
    await expect(
      queue.claim("pruned-key-replacement", { queue: queueName }),
    ).resolves.not.toBeNull();
    await expect(
      pool.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM workhorse.rate_limit_bucket
          WHERE queue_name = $1 AND bucket_scope = 'key'`,
        [queueName],
      ),
    ).resolves.toMatchObject({ rows: [{ count: "1" }] });
  });

  it("keeps the rate interval in whole milliseconds from one millisecond to one day", async () => {
    for (const intervalMs of [1, 86_400_000]) {
      const [policy] = await queue.syncRateLimitPolicies("test", [
        { queue: "spacing", rate: RateLimit.every(intervalMs) },
      ]);
      expect(policy?.rate).toEqual({ limit: 1, intervalMs, burst: 1 });
    }
    for (const intervalMs of [-1, 0, 1.5, 86_400_001]) {
      await expect(
        queue.syncRateLimitPolicies("test", [
          { queue: "spacing", rate: RateLimit.every(intervalMs) },
        ]),
      ).rejects.toThrow(/bounded positive integers/);
    }
  });

  it("charges retries as new starts and validates deployment ownership", async () => {
    const queueName = `rate-limit-retry-${randomUUID()}`;
    // A 100 ms interval let an ordinary CI stall refill the bucket before the assertion that the
    // retry is still charged, and made the refill itself a fixed sleep. An interval no stall can
    // outlast, plus an explicit refill-clock rewind, asserts the same charge deterministically.
    await queue.syncRateLimitPolicies("deployment-a", [
      { queue: queueName, rate: RateLimit.every(60_000) },
    ]);
    await expect(
      queue.syncRateLimitPolicies("deployment-b", [
        { queue: queueName, rate: { limit: 1, intervalMs: 60_000, burst: 1 } },
      ]),
    ).rejects.toThrow(/owned by another namespace/);
    await expect(
      queue.syncRateLimitPolicies("deployment-a", [
        { queue: queueName, rate: { limit: 0, intervalMs: 60_000, burst: 1 } },
      ]),
    ).rejects.toThrow(/bounded positive integers/);

    await queue.enqueue("rate-retry", {}, { queue: queueName, maxAttempts: 2 });
    const first = await queue.claim("rate-retry-worker", { queue: queueName });
    await expect(queue.fail(first!, "rate-retry-worker", new Error("retry"), 0)).resolves.toBe(
      "ready",
    );
    await expect(queue.claim("rate-retry-worker", { queue: queueName })).resolves.toBeNull();
    await pool.query(
      `UPDATE workhorse.admission_shard
          SET refilled_at = clock_timestamp() - interval '61 seconds'
        WHERE queue_name = $1`,
      [queueName],
    );
    await expect(queue.claim("rate-retry-worker", { queue: queueName })).resolves.toMatchObject({
      attempt: 2,
    });
  });

  it("does not manufacture tokens when the persisted refill clock is ahead", async () => {
    const queueName = `rate-limit-clock-${randomUUID()}`;
    await queue.syncRateLimitPolicies("test", [
      { queue: queueName, rate: { limit: 1, intervalMs: 100, burst: 1 } },
    ]);
    await queue.enqueueMany([
      { type: "clock-rate", payload: 1, options: { queue: queueName } },
      { type: "clock-rate", payload: 2, options: { queue: queueName } },
    ]);
    await expect(queue.claim("clock-rate-worker", { queue: queueName })).resolves.not.toBeNull();
    const skewed = await pool.query<{ refilled_at: Date }>(
      `UPDATE workhorse.admission_shard
          SET refilled_at = clock_timestamp() + interval '1 hour'
        WHERE queue_name = $1
        RETURNING refilled_at`,
      [queueName],
    );

    await sleep(110);
    await expect(queue.claim("clock-rate-worker", { queue: queueName })).resolves.toBeNull();
    await sleep(110);
    await expect(queue.claim("clock-rate-worker", { queue: queueName })).resolves.toBeNull();
    await expect(
      pool.query<{ refilled_at: Date }>(
        `SELECT refilled_at FROM workhorse.admission_shard
          WHERE queue_name = $1`,
        [queueName],
      ),
    ).resolves.toMatchObject({ rows: [{ refilled_at: skewed.rows[0]!.refilled_at }] });
  });

  it("uses selective live-work indexes for concurrency admission checks", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Auto-analyze cannot see the tasks that this transaction inserts. Analyze both sides of
      // the join here so the planner sees 25 ready and 25 active tasks in each of the 40 queues.
      // ANALYZE prevents auto-analyze until ROLLBACK. ROLLBACK restores the pg_statistic rows
      // but not the row and page counts in pg_class.
      const planQueues = Array.from({ length: 40 }, (_, index) => `concurrency-plan-${index}`);
      const seeding = new Queue(client);
      for (const half of [planQueues.slice(0, 20), planQueues.slice(20)]) {
        await seeding.enqueueMany(
          half.flatMap((queueName) =>
            Array.from({ length: 50 }, () => ({
              type: "concurrency-plan",
              payload: null,
              options: { queue: queueName },
            })),
          ),
        );
      }
      for (const queueName of planQueues) {
        await expect(
          seeding.claimMany("concurrency-plan-worker", 25, { queue: queueName }),
        ).resolves.toHaveLength(25);
      }
      await client.query("ANALYZE workhorse.task, workhorse.task_runtime");
      await client.query("SET LOCAL enable_seqscan = off");

      const activePlan = (
        await client.query<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF)
          SELECT count(*)
            FROM workhorse.task_runtime active
           WHERE active.state = 'active'
             AND active.queue_name = 'concurrency-plan-0'
             AND active.expires_at > clock_timestamp()`)
      ).rows
        .map((row) => row["QUERY PLAN"])
        .join("\n");
      // Both partial indexes of the active leases of a queue serve this count. Since SM-1991,
      // task_runtime_active_queue_shard_idx is the smaller one, so the planner can choose it.
      expect(activePlan).toMatch(
        /task_runtime_active_queue_key_expiry_idx|task_runtime_active_queue_shard_idx/,
      );

      const readyPlan = (
        await client.query<{ "QUERY PLAN": string }>(`EXPLAIN (COSTS OFF)
          SELECT runtime.task_id, runtime.concurrency_key, runtime.priority, runtime.sequence
            FROM workhorse.task_runtime runtime
            JOIN workhorse.task task ON task.id = runtime.task_id
           WHERE runtime.state = 'ready'
             AND runtime.queue_name = 'concurrency-plan-0'
             AND (runtime.deadline_at IS NULL OR runtime.deadline_at > clock_timestamp())
             AND (task.execution_timeout_ms IS NULL
               OR runtime.execution_used_ms < task.execution_timeout_ms)
           ORDER BY runtime.priority DESC, runtime.sequence, runtime.task_id
           LIMIT 100
           FOR UPDATE OF runtime SKIP LOCKED`)
      ).rows
        .map((row) => row["QUERY PLAN"])
        .join("\n");
      expect(readyPlan).toContain("task_runtime_ready_idx");
      expect(`${activePlan}\n${readyPlan}`).not.toMatch(
        /task_outcome|task_event|attempt_history|task_query/,
      );
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("terminally fails an exhausted expired attempt without retaining runtime", async () => {
    const id = await queue.enqueue("email", {}, { maxAttempts: 1 });
    await queue.claim("worker-a", { leaseMs: 100 });
    await sleep(130);
    expect(await queue.recoverExpired()).toBe(1);
    expect((await admin.getTask(id))?.state).toBe("failed");
    expect(
      (
        await pool.query(
          "SELECT count(*)::integer AS count FROM workhorse.task_runtime WHERE task_id = $1",
          [id],
        )
      ).rows[0].count,
    ).toBe(0);
    expect(
      (await pool.query("SELECT state FROM workhorse.task_outcome WHERE task_id = $1", [id]))
        .rows[0].state,
    ).toBe("failed");
  });

  it("heartbeats only the current fenced lease", async () => {
    await queue.enqueue("email", { to: "a@example.com" });
    const task = await queue.claim("worker-a", { leaseMs: 1_000 });
    expect(await queue.heartbeat(task!, "worker-a", 1_000)).toBe(true);
    expect(
      await queue.heartbeat({ ...task!, fenceToken: task!.fenceToken + 1n }, "worker-a", 1_000),
    ).toBe(false);
    expect(await queue.heartbeat(task!, "worker-b", 1_000)).toBe(false);
  });
  it("persists bounded trace context separately from the payload and returns it on claim", async () => {
    const traceContext = {
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      tracestate: "vendor=value",
    };
    const enqueued = await pool.query<{ task_id: string }>(
      "SELECT task_id FROM workhorse.enqueue_batch_v1($1::jsonb)",
      [JSON.stringify([{ queue: "default", type: "traced", payload: { value: 1 }, traceContext }])],
    );

    const stored = await pool.query<{ payload: Json; trace_context: Json }>(
      "SELECT payload, trace_context FROM workhorse.task WHERE id = $1",
      [enqueued.rows[0]!.task_id],
    );
    expect(stored.rows[0]).toEqual({ payload: { value: 1 }, trace_context: traceContext });
    expect((await queue.claim("trace-worker"))?.traceContext).toEqual(traceContext);

    await expect(
      pool.query("SELECT * FROM workhorse.enqueue_batch_v1($1::jsonb)", [
        JSON.stringify([
          {
            queue: "default",
            type: "invalid-trace",
            payload: null,
            traceContext: { traceparent: "valid-shape", baggage: "not accepted" },
          },
        ]),
      ]),
    ).rejects.toThrow(/traceContext/);
  });

  it("surfaces a database error on the completion write without charging the attempt", async () => {
    const queueName = `settlement-write-${randomUUID()}`;
    const writeError = new Error("connection reset during complete_v1");
    const flakyWrites = new Queue(
      {
        query: (text: string, values?: readonly unknown[]) =>
          text === SQL_STATEMENTS.complete_v1
            ? Promise.reject(writeError)
            : pool.query(text, values as unknown[]),
      },
      queueName,
    );
    const id = await flakyWrites.enqueue("settlement-write", null, { maxAttempts: 1 });
    const worker = new Worker(unreservedQueue(flakyWrites), {
      // The wrapper has no pool to lend a heartbeat connection from.
      workerName: "settlement-write-worker",
      registryIntervalMs: 0,
    }).handle("settlement-write", async () => ({ ok: true }));

    await expect(worker.runOnce()).rejects.toBe(writeError);

    await expect(admin.getTask(id)).resolves.toMatchObject({ state: "active", currentAttempt: 1 });
  });
  it("renews leases on a reserved connection while handlers hold every other pooled one", async () => {
    // A round has a bound of three quarters of the interval, so an interval of 2 s gives 1.5 s. A
    // COMMIT that waits for a slow disk can pass a short bound. The worker then counts the round as
    // failed, but PostgreSQL can still renew the lease. Later rounds report the row busy until that
    // COMMIT ends, and a busy answer does not move the watchdog. Under load, an interval of 500 ms
    // let the watchdog end the attempt (SM-1698). The test waits up to 12 s for each of two
    // renewals. Both waits fit in the lease of 30 s.
    const leaseMs = 30_000;
    const renewalWait = { timeout: 12_000, interval: 20 };
    const small = new Pool({ connectionString: databaseUrl, max: 3 });
    try {
      const smallQueue = new Queue(small, `reserved-heartbeat-${randomUUID()}`);
      const id = await smallQueue.enqueue("reserved-heartbeat", null, { maxAttempts: 1 });
      let abortedBy: unknown;
      const renewals: number[] = [];
      const worker = new Worker(smallQueue, {
        workerName: "reserved-heartbeat-worker",
        registryIntervalMs: 0,
        leaseMs,
        heartbeatMs: 2_000,
      }).handle("reserved-heartbeat", async (_payload, context) => {
        // Take every connection the pool can still lend, as busy handlers would.
        const held: PoolClient[] = [];
        while (small.totalCount < 3 || small.idleCount > 0) held.push(await small.connect());
        try {
          // Two renewals while the pool lends nothing prove that the reserved connection renews.
          let previous = await expiresAt(id);
          for (let renewal = 0; renewal < 2; renewal += 1) {
            await vi.waitFor(async () => {
              const current = await expiresAt(id);
              expect(current, `renewal ${renewal + 1} of the held-pool lease`).toBeGreaterThan(
                previous,
              );
              previous = current;
            }, renewalWait);
            renewals.push(previous);
          }
        } finally {
          for (const client of held) client.release();
        }
        abortedBy = context.signal.reason;
        return { ok: true };
      });

      await expect(worker.runOnce()).resolves.toBe(true);

      expect(renewals).toHaveLength(2);
      expect(abortedBy).toBeUndefined();
      await expect(admin.getTask(id)).resolves.toMatchObject({ state: "succeeded" });
    } finally {
      await small.end();
    }
  }, 60_000);
});

/** The lease end of one full-tier task, read from a connection outside the worker's pool. */
async function expiresAt(taskId: string): Promise<number> {
  const result = await pool.query<{ expires_at: Date }>(
    "SELECT expires_at FROM workhorse.task_runtime WHERE task_id = $1",
    [taskId],
  );
  return result.rows[0]!.expires_at.getTime();
}

/** Ready rows of one queue that another session cannot lock, counted from a third connection. */
async function lockedReadyRows(queueName: string): Promise<number> {
  const result = await pool.query<{ locked: number }>(
    `SELECT (
       SELECT count(*) FROM workhorse.task_runtime runtime
        WHERE runtime.queue_name = $1 AND runtime.state = 'ready'
     ) - (
       SELECT count(*) FROM (
         SELECT 1 FROM workhorse.task_runtime runtime
          WHERE runtime.queue_name = $1 AND runtime.state = 'ready'
          FOR UPDATE SKIP LOCKED
       ) lockable
     ) AS locked`,
    [queueName],
  );
  return Number(result.rows[0]!.locked);
}

// A claim computes its lease from a clock sample taken after its row lock (SM-1963). A wait on the
// update chain of a ready row happens inside one statement, so a test cannot time it. The holder
// here takes a table lock on workhorse.task instead. A claim reads that table first in the
// statement that locks its row, so the claim waits at the same point as on an update chain.
describe("claim lease after a lock wait", () => {
  const leaseMs = 200;
  const holdMs = 4 * leaseMs;

  const entries = [
    ["claim_one_v1", "SELECT * FROM workhorse.claim_one_v1($1, 'lease-wait-worker', $2, true)"],
    ["claim_many_v1", "SELECT * FROM workhorse.claim_many_v1($1, 'lease-wait-worker', 1, $2)"],
  ] as const;
  // The table lock makes the claim wait before it locks its runtime row. The row lock makes the
  // claim wait after that, for the key-share lock on the task row that the claim event takes.
  const holds = [
    ["a table lock", () => "LOCK TABLE workhorse.task IN ACCESS EXCLUSIVE MODE"],
    [
      "a task row lock",
      (taskId: string) => `SELECT 1 FROM workhorse.task WHERE id = '${taskId}' FOR UPDATE`,
    ],
  ] as const;
  const cases = entries.flatMap(([entry, statement]) =>
    holds.map(([hold, lock]) => ({ entry, statement, hold, lock })),
  );

  it.each(cases)(
    "starts the lease of $entry after a wait for $hold",
    async ({ statement, lock }) => {
      const queueName = `lease-wait-${randomUUID()}`;
      const taskId = await queue.enqueue("lease-wait", {}, { queue: queueName });
      const holder = await pool.connect();
      const claimer = await pool.connect();
      try {
        const claimerPid = (await claimer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
          .rows[0]!.pid;
        await holder.query("BEGIN");
        await holder.query(lock(taskId));
        const claim = claimer.query<{ task_id: string; lease_expires_at: Date }>(statement, [
          queueName,
          leaseMs,
        ]);
        await waitForDatabaseCondition(async () => {
          const waiting = await pool.query<{ blocked: boolean }>(
            "SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked",
            [claimerPid],
          );
          return waiting.rows[0]!.blocked;
        });
        await sleep(holdMs);
        const released = (await holder.query<{ at: Date }>("SELECT clock_timestamp() AS at"))
          .rows[0]!.at;
        await holder.query("ROLLBACK");

        const claimed = (await claim).rows;
        expect(claimed.map((row) => row.task_id)).toEqual([taskId]);
        expect(claimed[0]!.lease_expires_at.getTime()).toBeGreaterThan(released.getTime());
        const runtime = await pool.query<{ acquired_at: Date; heartbeat_at: Date }>(
          "SELECT acquired_at, heartbeat_at FROM workhorse.task_runtime WHERE task_id = $1",
          [taskId],
        );
        expect(runtime.rows[0]!.acquired_at.getTime()).toBeGreaterThanOrEqual(released.getTime());
        expect(runtime.rows[0]!.heartbeat_at.getTime()).toBeGreaterThanOrEqual(released.getTime());
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
        claimer.release();
      }
    },
  );

  // The activating update tests the deadline with the first clock sample, as before SM-1963. A
  // picked task whose deadline passes during the wait is still activated, so the claim locks no
  // other task row than its claim event locks.
  it.each(entries)(
    "activates the picked task of %s when its deadline passes during the wait",
    async (_entry, statement) => {
      const queueName = `lease-deadline-${randomUUID()}`;
      // The margin covers the setup before the claim. The holder then keeps its lock until the
      // deadline has passed.
      const deadline = new Date(Date.now() + 3_000);
      const picked = await queue.enqueue("lease-deadline", {}, { queue: queueName, deadline });
      const later = await queue.enqueue("lease-deadline", {}, { queue: queueName });
      const holder = await pool.connect();
      const claimer = await pool.connect();
      try {
        const claimerPid = (await claimer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid"))
          .rows[0]!.pid;
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM workhorse.task WHERE id = $1 FOR UPDATE", [picked]);
        const claim = claimer.query<{ task_id: string; lease_expires_at: Date }>(statement, [
          queueName,
          leaseMs,
        ]);
        await waitForDatabaseCondition(async () => {
          const waiting = await pool.query<{ blocked: boolean }>(
            "SELECT cardinality(pg_blocking_pids($1)) > 0 AS blocked",
            [claimerPid],
          );
          return waiting.rows[0]!.blocked;
        });
        await sleep(Math.max(holdMs, deadline.getTime() - Date.now() + 100));
        const released = (await holder.query<{ at: Date }>("SELECT clock_timestamp() AS at"))
          .rows[0]!.at;
        await holder.query("ROLLBACK");

        const claimed = (await claim).rows;
        expect(claimed.map((row) => row.task_id)).toEqual([picked]);
        expect(claimed[0]!.lease_expires_at.getTime()).toBeGreaterThan(released.getTime());
        const states = await pool.query<{ task_id: string; state: string; claims: number }>(
          `SELECT runtime.task_id::text, runtime.state,
                  (SELECT count(*)::integer FROM workhorse.task_event event
                    WHERE event.task_id = runtime.task_id AND event.event_type = 'claimed') AS claims
             FROM workhorse.task_runtime runtime WHERE runtime.task_id = ANY($1::uuid[])
            ORDER BY runtime.task_id = $2 DESC`,
          [[picked, later], picked],
        );
        expect(states.rows).toEqual([
          { task_id: picked, state: "active", claims: 1 },
          { task_id: later, state: "ready", claims: 0 },
        ]);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        holder.release();
        claimer.release();
      }
    },
  );
});
