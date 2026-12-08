import { setTimeout as sleep } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import type { RetryPolicy } from "../src/index.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { pool, queue, admin, adminAudit } = createIntegrationTestContext(import.meta.url);

/** The default policy of the queue tests. */
const exponential: RetryPolicy = {
  type: "exponential",
  initialDelayMs: 20_000,
  multiplier: 2,
  maxDelayMs: 600_000,
};

/** The message of normalize_retry_policy_v1 for an exponential policy with another key set. */
const exponentialShape =
  /exponential retryPolicy requires exactly type, initialDelayMs, multiplier, and maxDelayMs$/;

async function normalize(policy: unknown): Promise<unknown> {
  const result = await pool.query<{ policy: unknown }>(
    "SELECT workhorse.normalize_retry_policy_v1($1::jsonb) AS policy",
    [JSON.stringify(policy)],
  );
  return result.rows[0]!.policy;
}

async function storedPolicy(taskId: string): Promise<unknown> {
  const result = await pool.query<{ retry_policy: unknown }>(
    "SELECT retry_policy FROM workhorse.task WHERE id = $1",
    [taskId],
  );
  return result.rows[0]?.retry_policy;
}

/** Ends the attempt of `taskId` through timeout_owned_v1 after its execution timeout. */
async function timeOut(taskId: string, workerId: string): Promise<Record<string, unknown>> {
  const claim = await pool.query<{ fence_token: string }>(
    "SELECT fence_token::text FROM workhorse.task_runtime WHERE task_id = $1",
    [taskId],
  );
  await sleep(5);
  const timedOut = await pool.query<{ timed_out: boolean }>(
    "SELECT workhorse.timeout_owned_v1($1, $2, $3::bigint) AS timed_out",
    [taskId, workerId, claim.rows[0]!.fence_token],
  );
  expect(timedOut.rows[0]!.timed_out).toBe(true);
  const event = await pool.query<{ details: Record<string, unknown> }>(
    `SELECT details FROM workhorse.task_event
      WHERE task_id = $1 AND event_type = 'execution_timed_out'`,
    [taskId],
  );
  return event.rows[0]!.details;
}

describe("policy changes that wait for 2.0.0", () => {
  // Exponential jitter and a new policy type each change the RetryPolicy result type that a caller
  // of 1.x holds, so both wait for 2.0.0 (ADR 0130).
  it("rejects jitter on an exponential policy and a new policy type", async () => {
    const plain = { type: "exponential", initialDelayMs: 1_000, multiplier: 2, maxDelayMs: 8_000 };
    await expect(normalize(plain)).resolves.toEqual(plain);
    for (const jitter of [true, false, "true", null]) {
      await expect(normalize({ ...plain, jitter })).rejects.toThrow(exponentialShape);
    }
    await expect(normalize({ type: "quartic" })).rejects.toThrow(
      /retryPolicy type must be fixed, exponential, or decorrelated-jitter$/,
    );
    const withJitter = { ...exponential, jitter: true } as RetryPolicy;
    await expect(
      queue.enqueue("invoice", {}, { queue: "billing", retryPolicy: withJitter }),
    ).rejects.toThrow(exponentialShape);
    await expect(
      admin.setQueueRetryPolicy("billing", withJitter, adminAudit("jitter")),
    ).rejects.toThrow(exponentialShape);
    await expect(admin.getQueueRetryPolicy("billing")).resolves.toBeNull();
  });

  it("keeps a key that an earlier release does not know out of a stored queue default", async () => {
    await admin.setQueueRetryPolicy("billing", exponential, adminAudit("default"));
    // A direct write cannot store jitter either: the check constraint holds the column to the
    // output of normalize_retry_policy_v1.
    await expect(
      pool.query(
        `UPDATE workhorse.queue_control
            SET default_retry_policy = default_retry_policy || '{"jitter": true}'::jsonb
          WHERE queue_name = 'billing'`,
      ),
    ).rejects.toMatchObject({ code: expect.stringMatching(/^(23514|P0001)$/) });
    await expect(admin.getQueueRetryPolicy("billing")).resolves.toEqual(exponential);
  });
});

describe("queue default retry policy", () => {
  it("copies the queue default into a task that has no policy when it is enqueued", async () => {
    await expect(admin.getQueueRetryPolicy("billing")).resolves.toBeNull();
    await expect(
      admin.setQueueRetryPolicy("billing", exponential, adminAudit("billing default")),
    ).resolves.toEqual(exponential);
    await expect(admin.getQueueRetryPolicy("billing")).resolves.toEqual(exponential);

    const defaulted = await queue.enqueue("invoice", {}, { queue: "billing" });
    const explicitPolicy: RetryPolicy = { type: "fixed", delayMs: 2_000 };
    const explicit = await queue.enqueue(
      "invoice",
      {},
      { queue: "billing", retryPolicy: explicitPolicy },
    );
    const otherQueue = await queue.enqueue("invoice", {}, { queue: "shipping" });
    await expect(storedPolicy(defaulted)).resolves.toEqual(exponential);
    await expect(storedPolicy(explicit)).resolves.toEqual(explicitPolicy);
    await expect(storedPolicy(otherQueue)).resolves.toBeNull();
    await expect(admin.getTask(defaulted)).resolves.toMatchObject({ retryPolicy: exponential });

    // A later change of the default does not change a task that Workhorse already accepted.
    const later: RetryPolicy = {
      type: "decorrelated-jitter",
      baseDelayMs: 1_000,
      maxDelayMs: 60_000,
    };
    await expect(
      admin.setQueueRetryPolicy("billing", later, adminAudit("new default")),
    ).resolves.toEqual(later);
    await expect(storedPolicy(defaulted)).resolves.toEqual(exponential);

    await expect(
      admin.setQueueRetryPolicy("billing", null, adminAudit("clear the default")),
    ).resolves.toBeNull();
    await expect(admin.getQueueRetryPolicy("billing")).resolves.toBeNull();
    await expect(
      storedPolicy(await queue.enqueue("invoice", {}, { queue: "billing" })),
    ).resolves.toBeNull();
    await expect(admin.getQueueRetryPolicy("")).rejects.toThrow(
      new RangeError("queue must be a non-empty string"),
    );
    await expect(admin.setQueueRetryPolicy("", null, adminAudit("empty"))).rejects.toThrow(
      new RangeError("queue must be a non-empty string"),
    );
  });

  it("refuses a policy that PostgreSQL does not accept", async () => {
    await expect(
      admin.setQueueRetryPolicy(
        "billing",
        { type: "fixed", delayMs: -1 } as RetryPolicy,
        adminAudit("bad"),
      ),
    ).rejects.toThrow(/delayMs/);
    await expect(admin.getQueueRetryPolicy("billing")).resolves.toBeNull();
  });

  it.each([
    { name: "a pause and then a default", pauseFirst: true },
    { name: "a default and then a pause", pauseFirst: false },
  ])("keeps the attribution of each change apart after $name", async ({ pauseFirst }) => {
    const queueName = pauseFirst ? "audit-pause-first" : "audit-policy-first";
    const pause = {
      actor: "pause-operator",
      reason: "stop the queue",
      requestId: "pause-request-1",
    };
    const policy = { actor: "policy-operator", reason: "slow the retries", requestId: "policy-1" };
    if (pauseFirst) {
      await admin.pauseQueue(queueName, pause);
      await admin.setQueueRetryPolicy(queueName, exponential, policy);
    } else {
      await admin.setQueueRetryPolicy(queueName, exponential, policy);
      await admin.pauseQueue(queueName, pause);
    }
    const result = await pool.query<Record<string, unknown>>(
      `SELECT paused, updated_by, reason, request_id_preview, request_id_length,
              default_retry_policy_updated_by, default_retry_policy_reason,
              default_retry_policy_updated_at IS NOT NULL AS policy_time_set
         FROM workhorse.queue_control WHERE queue_name = $1`,
      [queueName],
    );
    expect(result.rows).toEqual([
      {
        paused: true,
        updated_by: "pause-operator",
        reason: "stop the queue",
        request_id_preview: "pause-re…st-1",
        request_id_length: 15,
        default_retry_policy_updated_by: "policy-operator",
        default_retry_policy_reason: "slow the retries",
        policy_time_set: true,
      },
    ]);
  });

  it("keeps an idempotent replay and fingerprints the request, not the default", async () => {
    const idempotency = { key: "invoice-7" };
    const first = await queue.enqueue("invoice", {}, { queue: "billing", idempotency });
    await admin.setQueueRetryPolicy("billing", exponential, adminAudit("default"));
    const replay = await queue.enqueue("invoice", {}, { queue: "billing", idempotency });
    expect(replay).toBe(first);
    await expect(storedPolicy(first)).resolves.toBeNull();
  });

  it("applies the default to batch, debounce, schedule, and fast-tier enqueues", async () => {
    const policy: RetryPolicy = { type: "fixed", delayMs: 3_000 };
    await admin.setQueueRetryPolicy("billing", policy, adminAudit("default"));

    const [batched] = await queue.enqueueMany([
      { type: "invoice", payload: {}, options: { queue: "billing" } },
    ]);
    await expect(storedPolicy(batched!)).resolves.toEqual(policy);

    const debounce = { key: "invoice-debounce", windowMs: 60_000, schedule: "reset" as const };
    const debounced = await queue.enqueue(
      "invoice",
      { version: 1 },
      { queue: "billing", debounce, retryPolicy: exponential },
    );
    await expect(storedPolicy(debounced)).resolves.toEqual(exponential);
    const replaced = await queue.enqueue("invoice", { version: 2 }, { queue: "billing", debounce });
    expect(replaced).toBe(debounced);
    await expect(storedPolicy(debounced)).resolves.toEqual(policy);

    await queue.syncSchedules("retry-defaults", [
      {
        name: "nightly",
        schedule: "0 * * * *",
        task: { type: "invoice", queue: "billing", payload: {} },
      },
    ]);
    const definition = await pool.query<{ revision: string; retry_policy: unknown }>(
      `SELECT revision::text, retry_policy FROM workhorse.schedule_definition
        WHERE namespace = 'retry-defaults' AND schedule_name = 'nightly'`,
    );
    expect(definition.rows[0]!.retry_policy).toBeNull();
    const fired = await queue.fireSchedule(
      "retry-defaults",
      "nightly",
      BigInt(definition.rows[0]!.revision),
      new Date("2026-12-01T01:00:00Z"),
    );
    await expect(storedPolicy(fired!)).resolves.toEqual(policy);

    await admin.setQueueTier("billing-fast", "fast", adminAudit("fast"));
    await admin.setQueueRetryPolicy("billing-fast", policy, adminAudit("default"));
    const fast = await queue.enqueue("invoice", {}, { queue: "billing-fast" });
    await expect(storedPolicy(fast)).resolves.toEqual(policy);
    const fastRuntime = await pool.query<{ retry_policy: unknown }>(
      "SELECT retry_policy FROM workhorse.fast_task_runtime WHERE task_id = $1",
      [fast],
    );
    expect(fastRuntime.rows[0]!.retry_policy).toEqual(policy);
  });
});

describe("retry after an execution timeout", () => {
  it("retries at once when the task stores no policy, as before", async () => {
    const id = await queue.enqueue(
      "report",
      {},
      { queue: "reports", maxAttempts: 2, executionTimeoutMs: 1 },
    );
    await queue.claim("report-worker", { queue: "reports" });
    const details = await timeOut(id, "report-worker");
    expect(details).toMatchObject({
      next_state: "ready",
      retry_delay_ms: 0,
      retry_delay_source: "execution-timeout-immediate",
    });
  });

  it("waits for the queue default after a timeout", async () => {
    await admin.setQueueRetryPolicy("reports", exponential, adminAudit("default"));
    const id = await queue.enqueue(
      "report",
      {},
      { queue: "reports", maxAttempts: 2, executionTimeoutMs: 1 },
    );
    await queue.claim("report-worker", { queue: "reports" });
    const details = await timeOut(id, "report-worker");
    expect(details).toMatchObject({
      next_state: "scheduled",
      retry_delay_source: "policy:exponential",
    });
    expect(details["retry_delay_ms"]).toBe(20_000);
  });
});
