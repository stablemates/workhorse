import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Admin, checkpointInputFingerprint, replayHandler, Worker } from "../src/index.js";
import { SQL_STATEMENTS } from "../src/queue/sql-catalogue.generated.js";
import type { ClaimedTask } from "../src/types.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { admin, pool, queue, waitForDatabaseCondition } = createIntegrationTestContext(
  import.meta.url,
  {
    schemaProvisioning: "install",
  },
);
const audit = {
  actor: "operator",
  reason: "repair receipt delivery",
  requestId: "private-request-key",
};
const input = { amount: 10 };
const inputFingerprint = checkpointInputFingerprint(input);
const checkpoint = "authorize";

const budget = "provider";
const configure = (burst: number) =>
  queue.syncBudgets("accounts", [
    { name: budget, rate: { limit: 1, intervalMs: 3_600_000, burst } },
  ]);
const buckets = async () => (await pool.query("SELECT * FROM workhorse.budget_bucket")).rows;

async function sourceTask(cost?: number) {
  const id = await queue.enqueue("receipt", input, {
    maxAttempts: 1,
    priority: -100,
    tags: ["payment"],
    ...(cost === undefined ? {} : { budget, budgetCost: cost }),
  });
  const task = (await queue.claim("first"))!;
  expect(task.id).toBe(id);
  const saved = await queue.saveCheckpoint(
    task,
    "first",
    checkpoint,
    { approved: true },
    { inputFingerprint },
  );
  await queue.updateProgress(task, "first", { sent: false });
  expect(await queue.fail(task, "first", new Error("offline"))).toBe("failed");
  return { id, saved };
}

async function confirm(id: string, operator = admin) {
  const preview = await operator.previewCheckpointFork(id, checkpoint);
  expect(preview).toMatchObject({ status: "eligible", inputFingerprint });
  if (preview.status !== "eligible") throw new Error(preview.status);
  return preview.confirmation;
}

async function createFork() {
  const { id, saved } = await sourceTask();
  const confirmation = await confirm(id);
  const result = await admin.forkFromCheckpoint(id, checkpoint, confirmation, audit);
  if (result.status !== "forked") throw new Error(result.status);
  return { id, saved, confirmation, target: result.targetTaskId };
}

async function evidence(id: string) {
  return (
    await pool.query(
      `SELECT to_jsonb(task) AS task, to_jsonb(outcome) AS outcome,
    (SELECT jsonb_agg(event ORDER BY event_id) FROM workhorse.task_event event WHERE task_id = task.id) AS events,
    (SELECT jsonb_agg(history) FROM workhorse.attempt_history history WHERE task_id = task.id) AS attempts,
    (SELECT jsonb_agg(saved) FROM workhorse.task_checkpoint saved WHERE task_id = task.id) AS saved
    FROM workhorse.task task JOIN workhorse.task_outcome outcome ON outcome.task_id = task.id WHERE task.id = $1`,
      [id],
    )
  ).rows;
}

async function prune(id: string) {
  await pool.query("DELETE FROM workhorse.task_event WHERE task_id = $1", [id]);
  await pool.query("DELETE FROM workhorse.attempt_history WHERE task_id = $1", [id]);
  await pool.query("UPDATE workhorse.task SET created_at = '2020-01-01' WHERE id = $1", [id]);
  await pool.query(
    "UPDATE workhorse.task_outcome SET finished_at = '2020-01-01', history_through_at = '2020-01-01' WHERE task_id = $1",
    [id],
  );
  const result = await pool.query(
    "SELECT workhorse.prune_terminal_tasks_v1('2021-01-01','2021-01-01','2021-01-01',100) AS removed",
  );
  expect(result.rows).toEqual([{ removed: 1 }]);
}

const claimParent = () =>
  queue.claim("owner", { queue: "parents", handlerVersions: { invoice: "blue" } });

const pending = async () =>
  (
    await pool.query(
      "SELECT child_task_id, requested_by, reason FROM workhorse.pending_child_cancellation",
    )
  ).rows;

async function refuse(id: string, status = "unsupported_history", operator = admin) {
  expect(await operator.previewCheckpointFork(id, checkpoint)).toEqual({ status });
  expect(await operator.forkFromCheckpoint(id, checkpoint, inputFingerprint, audit)).toEqual({
    status,
  });
  expect(await operator.getCheckpointForkLineage(id)).toBeNull();
}

async function refuseWithoutBarrier(id: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    expect(
      (await client.query("DELETE FROM workhorse.task_fork_barrier WHERE task_id = $1", [id]))
        .rowCount,
    ).toBe(1);
    await refuse(id, "unsupported_history", new Admin(client));
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

const claimReceipt = () => queue.claim("owner", { handlerVersions: { receipt: "blue" } });

async function activeReceipt() {
  const id = await queue.enqueue("receipt", input, { handlerVersion: "blue", maxAttempts: 1 });
  const task = (await claimReceipt())!;
  expect(task.id).toBe(id);
  await queue.saveCheckpoint(task, "owner", checkpoint, true, { inputFingerprint });
  return task;
}

const sendReview = (id: string, sender = queue) =>
  sender.sendInboxSignal(
    id,
    "review",
    42,
    { requestedBy: "operator", idempotencyKey: "one" },
    "blue",
  );

const inbox = async () => (await pool.query("SELECT * FROM workhorse.task_signal_inbox")).rows;

async function checkInboxRefusal(task: ClaimedTask, receiveId: string | null) {
  const { id } = task;
  expect(await queue.fail(task, "owner", new Error("offline"))).toBe("failed");
  const delivery = await inbox();
  expect(delivery).toMatchObject([{ task_id: id, receive_id: receiveId }]);
  await pool.query("DELETE FROM workhorse.task_event WHERE task_id=$1", [id]);
  const before = await evidence(id);
  await refuse(id);
  expect(await evidence(id)).toEqual(before);
  expect((await pool.query("SELECT id FROM workhorse.task")).rows).toEqual([{ id }]);
  const target = (await admin.redrive(id, audit)).targetTaskId!;
  await refuse(id);
  expect(await inbox()).toEqual(delivery);
  const copy = (await claimReceipt())!;
  expect(copy.id).toBe(target);
  expect(await queue.complete(copy, "owner", null)).toBe(true);
  await prune(target);
  await refuse(id);
  await prune(id);
  await refuse(id, "not_found");
  expect(await inbox()).toEqual([]);
}

const readReview = (task: ClaimedTask) => queue.receiveSignal(task, "owner", "review", "first");

async function raceInbox(first: "send" | "failure") {
  const task = await activeReceipt();
  const client = await pool.connect();
  const contender = await pool.connect();
  try {
    const { pid } = (await contender.query("SELECT pg_backend_pid() AS pid")).rows[0];
    const other = queue.forDatabase(contender);
    await client.query("BEGIN");
    const transaction = queue.forDatabase(client);
    const fail = (writer: typeof other) => writer.fail(task, "owner", new Error("offline"));
    const initial =
      first === "send" ? await sendReview(task.id, transaction) : await fail(transaction);
    const blocked = first === "send" ? fail(other) : sendReview(task.id, other);
    await waitForDatabaseCondition(
      async () =>
        (await client.query("SELECT 1 WHERE pg_backend_pid()=ANY(pg_blocking_pids($1))", [pid]))
          .rows.length > 0,
    );
    await client.query("COMMIT");
    return { id: task.id, initial, second: await blocked };
  } finally {
    await client.query("ROLLBACK");
    contender.release();
    client.release();
  }
}

async function failedSuccessor() {
  const root = await activeReceipt();
  const retry = () => queue.continueAsNew(root, "owner", 1);
  const successor = await retry();
  expect(await retry()).toBe(successor);
  const task = (await claimReceipt())!;
  expect(task.id).toBe(successor);
  await queue.saveCheckpoint(task, "owner", checkpoint, true, { inputFingerprint });
  expect(await queue.fail(task, "owner", new Error("offline"))).toBe("failed");
  const lineage = async () =>
    (await pool.query(SQL_STATEMENTS.continuation_lineage_v1, [root.id])).rows;
  const before = await lineage();
  expect(before).toMatchObject([{ task_id: root.id }, { task_id: successor }]);
  await refuse(root.id, "not_full_failed");
  await refuse(successor);
  expect(await lineage()).toEqual(before);
  expect((await pool.query("SELECT id FROM workhorse.task")).rowCount).toBe(2);
  return { root, successor, retry, lineage, before };
}

describe("checkpoint fork", () => {
  it("refuses a pending reservation and its later delivery", async () => {
    const task = await activeReceipt();
    expect(await readReview(task)).toMatchObject({ status: "waiting" });
    await refuse(task.id, "not_full_failed");
    expect(await inbox()).toMatchObject([{ receive_id: "first", sent_at: null }]);
    expect(await sendReview(task.id)).toBe("accepted");
    expect(await sendReview(task.id)).toBe("duplicate");
    const resumed = (await claimReceipt())!;
    expect(resumed.id).toBe(task.id);
    expect(await readReview(resumed)).toEqual({ status: "delivered", payload: 42 });
    await checkInboxRefusal(resumed, "first");
  });

  it("refuses an unread inbox signal even after event pruning and redrive", async () => {
    const task = await activeReceipt();
    expect(await sendReview(task.id)).toBe("accepted");
    expect(await sendReview(task.id)).toBe("duplicate");
    await checkInboxRefusal(task, null);
  });

  it("refuses a consumed inbox signal even after event pruning and redrive", async () => {
    const task = await activeReceipt();
    expect(await sendReview(task.id)).toBe("accepted");
    expect(await readReview(task)).toEqual({ status: "delivered", payload: 42 });
    expect(await readReview(task)).toEqual({ status: "delivered", payload: 42 });
    await checkInboxRefusal(task, "first");
  });

  it("refuses a fork when the inbox send commits before failure", async () => {
    const result = await raceInbox("send");
    expect(result).toMatchObject({ initial: "accepted", second: "failed" });
    await refuse(result.id);
    expect(await inbox()).toMatchObject([{ task_id: result.id }]);
  });

  it("permits a fork when failure commits before the inbox send", async () => {
    const result = await raceInbox("failure");
    expect(result).toMatchObject({ initial: "failed", second: "stale" });
    const fork = await admin.forkFromCheckpoint(
      result.id,
      checkpoint,
      await confirm(result.id),
      audit,
    );
    expect(fork.status).toBe("forked");
    expect(await inbox()).toEqual([]);
  });

  it("refuses a continuation successor after pruning the source", async () => {
    const { root, successor, lineage, before } = await failedSuccessor();
    await prune(root.id);
    await refuse(root.id, "not_found");
    await refuse(successor);
    expect(await lineage()).toEqual([before[1]]);
    const target = (await admin.redrive(successor, audit)).targetTaskId!;
    expect((await pool.query(SQL_STATEMENTS.continuation_lineage_v1, [target])).rows).toEqual([]);
    await refuse(successor);
  });

  it("keeps the continuation receipt after pruning the failed successor", async () => {
    const { root, successor, retry, lineage, before } = await failedSuccessor();
    await prune(successor);
    await refuse(successor, "not_found");
    await refuse(root.id, "not_full_failed");
    expect(await retry()).toBe(successor);
    expect(await lineage()).toEqual([before[0]]);
    expect(await claimReceipt()).toBeNull();
  });

  it("keeps cancellation on the continuation chain and creates no fork", async () => {
    const root = await activeReceipt();
    const id = await queue.continueAsNew(root, "owner", 1);
    expect(
      (await pool.query(SQL_STATEMENTS.cancel_continuation_v1, [root.id, "operator", "stop"])).rows,
    ).toMatchObject([{ task_id: id, status: "canceled" }]);
    await refuse(root.id, "not_full_failed");
    await refuse(id, "not_full_failed");
    expect(await queue.continueAsNew(root, "owner", 1)).toBe(id);
    expect(await claimReceipt()).toBeNull();
  });

  it("keeps the exact route and charges only a matching worker for the copied task", async () => {
    const version = "Blue-界";
    await configure(6);
    const id = await queue.enqueue("receipt", input, {
      handlerVersion: version,
      budget,
      budgetCost: 3,
      maxAttempts: 1,
      priority: -100,
    });
    let operations = 0;
    const operation = () => ++operations;
    const writer = new Worker(queue).handleVersioned("receipt", version, async (_, context) => {
      await context.checkpoint(checkpoint, operation, { input });
      throw new Error("offline");
    });
    expect(await writer.runOnce()).toBe(true);
    const original = await evidence(id);
    const before = await buckets();
    const confirmation = await confirm(id);
    const override = { ...audit, handlerVersion: "green" };
    await expect(admin.forkFromCheckpoint(id, checkpoint, confirmation, override)).rejects.toThrow(
      TypeError,
    );
    expect(await admin.getCheckpointForkLineage(id)).toBeNull();
    const result = await admin.forkFromCheckpoint(id, checkpoint, confirmation, audit);
    if (result.status !== "forked") throw new Error(result.status);
    const target = result.targetTaskId;
    expect(
      (
        await pool.query(
          `SELECT handler_version, handler_route, claimed_handler_version,
      runtime.budget_cost FROM workhorse.task task JOIN workhorse.task_runtime runtime
      ON runtime.task_id = task.id WHERE task.id = $1`,
          [target],
        )
      ).rows,
    ).toEqual([
      {
        handler_version: version,
        handler_route: ["receipt", version],
        claimed_handler_version: null,
        budget_cost: 3,
      },
    ]);
    expect(
      (await pool.query("SELECT task_id FROM workhorse.claim_v1('default','legacy',30000)")).rows,
    ).toEqual([]);
    expect(await new Worker(queue).handle("receipt", operation).runOnce()).toBe(false);
    const other = new Worker(queue).handleVersioned("receipt", "blue-界", () => null);
    expect(await other.runOnce()).toBe(false);
    const later = await queue.enqueue("receipt", input, { handlerVersion: "blue-界" });
    expect(await other.runOnce()).toBe(true);
    expect(await admin.getTask(later)).toMatchObject({ state: "succeeded" });
    expect(await buckets()).toEqual(before);
    const reader = new Worker(queue).handleVersioned("receipt", version, (_, context) =>
      context.checkpoint(checkpoint, operation, { input }),
    );
    expect(await reader.runOnce()).toBe(true);
    expect(await admin.getTask(target)).toMatchObject({ state: "succeeded", result: 1 });
    expect(operations).toBe(1);
    expect(await admin.getCheckpoint(target, checkpoint)).toMatchObject({
      workerId: writer.id,
      inputFingerprint,
    });
    expect(
      (
        await pool.query(
          `SELECT details->'claim_budget' AS charge FROM workhorse.task_event
      WHERE task_id = $1 AND event_type = 'claimed'`,
          [target],
        )
      ).rows,
    ).toMatchObject([{ charge: { name: budget, cost: 3 } }]);
    expect(
      (await pool.query("SELECT tokens < 1 AS spent FROM workhorse.budget_bucket")).rows,
    ).toEqual([{ spent: true }]);
    expect(await evidence(id)).toEqual(original);
  });

  it("does not turn an unpinned task into a pin from the writer or the string null", async () => {
    const id = await queue.enqueue("receipt", input, { maxAttempts: 1 });
    const writer = new Worker(queue).handleVersioned("receipt", "null", async (_, context) => {
      await context.checkpoint(checkpoint, () => "saved", { input });
      throw new Error("offline");
    });
    expect(await writer.runOnce()).toBe(true);
    const confirmation = await confirm(id);
    const wrong = await pool.query(
      `SELECT workhorse.sha256_hex_v1(jsonb_build_array(task.id,
      saved.checkpoint_name, saved.input_fingerprint, saved.attempt, saved.fence_token,
      saved.worker_id, task.budget_name, task.budget_cost, task.queue_name, task.task_type, 'null'::text)::text) AS digest
      FROM workhorse.task task JOIN workhorse.task_checkpoint saved ON saved.task_id = task.id WHERE task.id = $1`,
      [id],
    );
    expect(await admin.forkFromCheckpoint(id, checkpoint, wrong.rows[0].digest, audit)).toEqual({
      status: "confirmation_mismatch",
    });
    const result = await admin.forkFromCheckpoint(id, checkpoint, confirmation, audit);
    if (result.status !== "forked") throw new Error(result.status);
    expect(
      (
        await pool.query(
          `SELECT handler_version, handler_route FROM workhorse.task task
      JOIN workhorse.task_runtime runtime ON runtime.task_id = task.id WHERE task.id = $1`,
          [result.targetTaskId],
        )
      ).rows,
    ).toEqual([{ handler_version: null, handler_route: null }]);
    const pinned = await queue.enqueue("receipt", input, { handlerVersion: "green" });
    const other = await queue.enqueue("receipt", input, { handlerVersion: "blue" });
    const claimed = await queue.claimMany("green-worker", 3, {
      handlerVersions: { receipt: "green" },
    });
    expect(claimed.map((task) => task.id)).toEqual([result.targetTaskId, pinned]);
    expect(await queue.claim("legacy")).toBeNull();
    expect(
      await queue.claim("blue-worker", { handlerVersions: { receipt: "blue" } }),
    ).toMatchObject({ id: other });
  });

  it.each(["queue_name", "task_type"])(
    "rejects a preview after the source %s changes",
    async (field) => {
      const { id } = await sourceTask();
      const confirmation = await confirm(id);
      await pool.query(`UPDATE workhorse.task SET ${field} = 'changed' WHERE id = $1`, [id]);
      expect(await admin.forkFromCheckpoint(id, checkpoint, confirmation, audit)).toEqual({
        status: "confirmation_mismatch",
      });
      expect(await admin.getCheckpointForkLineage(id)).toBeNull();
      expect((await pool.query("SELECT id FROM workhorse.task")).rows).toEqual([{ id }]);
    },
  );

  it("forks and replays with only the documented operator grants", async () => {
    await configure(5);
    const { id } = await sourceTask(3);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { superuser } = (
        await client.query<{ superuser: boolean }>(
          "SELECT rolsuper AS superuser FROM pg_roles WHERE rolname = current_user",
        )
      ).rows[0]!;
      const role = superuser ? `fork_operator_${randomUUID().replaceAll("-", "")}` : "CURRENT_USER";
      if (superuser) {
        await client.query(`CREATE ROLE ${role} NOLOGIN`);
        await client.query(`GRANT USAGE ON SCHEMA workhorse TO ${role}`);
      } else {
        await client.query("REVOKE ALL ON ALL TABLES IN SCHEMA workhorse FROM CURRENT_USER");
        await client.query("REVOKE ALL ON ALL SEQUENCES IN SCHEMA workhorse FROM CURRENT_USER");
      }
      await client.query(`
        GRANT SELECT ON workhorse.task, workhorse.task_outcome, workhorse.task_checkpoint_fork,
          workhorse.task_checkpoint, workhorse.task_fork_barrier, workhorse.task_wait,
          workhorse.task_runtime, workhorse.task_signal_wait, workhorse.task_human_wait,
          workhorse.task_child, workhorse.pending_child_cancellation, workhorse.task_signal_inbox,
          workhorse.task_continuation, workhorse.task_permit_suspension, workhorse.queue_control,
          workhorse.schema_version, workhorse.protocol_version, workhorse.budget,
          workhorse.attempt_history TO ${role};
        GRANT UPDATE (id) ON workhorse.task TO ${role};
        GRANT UPDATE (task_id) ON workhorse.task_outcome TO ${role};
        GRANT INSERT ON workhorse.task_checkpoint_fork, workhorse.task, workhorse.task_runtime,
          workhorse.task_checkpoint, workhorse.task_event TO ${role};
        GRANT USAGE ON SEQUENCE workhorse.ready_sequence_seq TO ${role};
        GRANT INSERT, UPDATE, SELECT (task_id, queue_name, task_type) ON workhorse.task_query TO ${role}`);
      if (superuser) await client.query(`SET LOCAL ROLE ${role}`);
      const operator = new Admin(client);
      const confirmation = await confirm(id, operator);
      const fork = () => operator.forkFromCheckpoint(id, checkpoint, confirmation, audit);
      for (const privilege of [
        "SELECT (queue_name, task_type)",
        "SELECT (task_id)",
        "SELECT (queue_name)",
        "SELECT (task_type)",
        "INSERT",
        "UPDATE",
      ]) {
        await client.query("SAVEPOINT missing_grant");
        if (superuser) await client.query("RESET ROLE");
        await client.query(`REVOKE ${privilege} ON workhorse.task_query FROM ${role}`);
        if (superuser) await client.query(`SET LOCAL ROLE ${role}`);
        expect(await confirm(id, operator)).toBe(confirmation);
        await expect(fork()).rejects.toMatchObject({
          code: "42501",
          message: expect.stringMatching(/\btask_query\b/),
          where: expect.stringContaining("project_task_query_v1"),
        });
        await client.query("ROLLBACK TO missing_grant");
        expect((await client.query("SELECT id FROM workhorse.task")).rows).toEqual([{ id }]);
        expect(await operator.getCheckpointForkLineage(id)).toBeNull();
      }
      const { rows } = await client.query(`SELECT has_column_privilege(
        'workhorse.task_query', 'created_at', 'SELECT') AS can_read`);
      expect(rows).toEqual([{ can_read: false }]);
      const result = await fork();
      if (result.status !== "forked") throw new Error(result.status);
      expect(await fork()).toEqual({ ...result, status: "replayed" });
      const lineage = await operator.getCheckpointForkLineage(id);
      expect(lineage).toMatchObject({ sourceTaskId: id, targetTaskId: result.targetTaskId });
      expect(await operator.getCheckpointForkLineage(result.targetTaskId)).toEqual(lineage);
    } finally {
      try {
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    }
  });

  it("previews in a read-only transaction and preserves source evidence and attribution", async () => {
    const { id, saved } = await sourceTask();
    const before = await evidence(id);
    const client = await pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      const preview = await new Admin(client).previewCheckpointFork(id, checkpoint);
      expect(preview).toEqual({
        status: "eligible",
        inputFingerprint,
        confirmation: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(await admin.getCheckpointForkLineage(id)).toBeNull();
    const confirmation = await confirm(id);
    expect(await admin.forkFromCheckpoint(id, checkpoint, "0".repeat(64), audit)).toEqual({
      status: "confirmation_mismatch",
    });
    const result = await admin.forkFromCheckpoint(id, checkpoint, confirmation, audit);
    if (result.status !== "forked") throw new Error(result.status);
    const target = result.targetTaskId;
    expect(target).not.toBe(id);
    expect(await evidence(id)).toEqual(before);
    expect(await admin.getTask(target)).toMatchObject({
      state: "ready",
      currentAttempt: 1,
      priority: -100,
      tags: ["payment"],
      payload: input,
    });
    expect(await admin.getCheckpoint(target, checkpoint)).toEqual({ ...saved, taskId: target });
    expect(await admin.getProgress(target)).toBeNull();
    const lineage = await admin.getCheckpointForkLineage(id);
    expect(lineage).toMatchObject({
      sourceTaskId: id,
      targetTaskId: target,
      checkpointName: checkpoint,
      inputFingerprint,
      actor: audit.actor,
      reason: audit.reason,
      sourceFenceToken: saved.fenceToken.toString(),
      requestIdDigest: expect.stringMatching(/^[0-9a-f]{12}$/),
    });
    expect(await admin.getCheckpointForkLineage(target)).toEqual(lineage);
    const events = await pool.query(
      "SELECT event_type, details FROM workhorse.task_event WHERE task_id = $1",
      [target],
    );
    expect(events.rows).toMatchObject([
      {
        event_type: "checkpoint_fork_created",
        details: {
          source_task_id: id,
          source_attempt: 1,
          source_fence_token: saved.fenceToken.toString(),
        },
      },
    ]);
    expect(JSON.stringify([lineage, events.rows])).not.toContain(audit.requestId);
    expect((await admin.getRedriveLineage(id)).records).toEqual([]);
    const redrive = await admin.redrive(id, audit);
    expect(redrive.status).toBe("redriven");
    await expect(admin.getTask(redrive.targetTaskId!)).resolves.toMatchObject({ priority: -100 });
    expect(await admin.getCheckpoint(redrive.targetTaskId!, checkpoint)).toBeNull();
  });

  it("replays the copied checkpoint offline without invoking the operation", async () => {
    const { target, saved } = await createFork();
    const copied = await admin.getCheckpoint(target, checkpoint);
    if (!copied?.inputFingerprint) throw new Error("Missing copied fingerprint");
    expect(copied).toEqual({ ...saved, taskId: target });
    let calls = 0;
    const report = await replayHandler(
      async (payload, context) => context.checkpoint(checkpoint, () => ++calls, { input: payload }),
      input,
      {
        checkpoints: {
          [checkpoint]: { value: copied.value, inputFingerprint: copied.inputFingerprint },
        },
      },
    );
    expect(report.outcome).toEqual({ status: "completed", result: saved.value });
    expect(report.replayed).toEqual([{ kind: "checkpoint", name: checkpoint }]);
    expect(calls).toBe(0);
  });

  it.each([true, false])(
    "restarts the handler and checks the copied fingerprint (same input: %s)",
    async (same) => {
      const { target } = await createFork();
      let operations = 0;
      const worker = new Worker(queue, { workerName: "second" }).handle(
        "receipt",
        async (_payload, context) => {
          return context.checkpoint(
            checkpoint,
            () => {
              operations++;
              return { approved: false };
            },
            { input: same ? input : { amount: 11 } },
          );
        },
      );
      expect(await worker.runOnce()).toBe(true);
      expect(operations).toBe(0);
      expect(await admin.getTask(target)).toMatchObject(
        same
          ? { state: "succeeded", result: { approved: true } }
          : { state: "failed", error: { name: "CheckpointInputConflictError" } },
      );
      expect(await admin.previewCheckpointFork(target, checkpoint)).toEqual({
        status: same ? "not_full_failed" : "already_forked",
      });
    },
  );

  it("keeps the original writer ID and replays a copied result without a permit charge", async () => {
    await configure(3);
    const id = await queue.enqueue("receipt", input, { maxAttempts: 1 });
    const writer = new Worker(queue, { workerName: "shared" }).handle(
      "receipt",
      async (_, context) => {
        await context.checkpoint(checkpoint, () => "accepted", { input });
        throw new Error("offline");
      },
    );
    await writer.runOnce();
    const saved = await admin.getCheckpoint(id, checkpoint);
    expect(saved?.workerId).toBe(writer.id);
    const before = await buckets();
    const result = await admin.forkFromCheckpoint(id, checkpoint, await confirm(id), audit);
    if (result.status !== "forked") throw new Error(result.status);
    const target = result.targetTaskId;
    let calls = 0;
    const reader = new Worker(queue, { workerName: "shared" }).handle(
      "receipt",
      async (_, context) =>
        context.checkpoint(
          checkpoint,
          () => {
            calls++;
            return "unexpected";
          },
          { input, permit: { budget, cost: 3 } },
        ),
    );
    expect(reader.id).not.toBe(writer.id);
    await reader.runOnce();
    expect(await admin.getTask(target)).toMatchObject({ state: "succeeded", result: "accepted" });
    expect(await admin.getCheckpoint(target, checkpoint)).toEqual({ ...saved, taskId: target });
    expect(
      (
        await pool.query(
          `SELECT details->>'source_worker_id' AS writer FROM workhorse.task_event
      WHERE task_id = $1 AND event_type = 'checkpoint_fork_created'`,
          [target],
        )
      ).rows,
    ).toEqual([{ writer: writer.id }]);
    expect(
      (
        await pool.query("SELECT worker_id FROM workhorse.attempt_history WHERE task_id = $1", [
          target,
        ])
      ).rows,
    ).toEqual([{ worker_id: reader.id }]);
    expect(calls).toBe(0);
    expect(await buckets()).toEqual(before);
    expect((await pool.query("SELECT * FROM workhorse.task_fork_barrier")).rows).toEqual([]);
    expect((await pool.query("SELECT * FROM workhorse.task_permit_suspension")).rows).toEqual([]);
    await prune(id);
    expect(await admin.getCheckpointForkLineage(target)).toMatchObject({
      sourceWorkerId: writer.id,
    });
  });

  it.each([checkpoint, "other"])(
    "refuses a grant for %s even with only one saved result",
    async (name) => {
      await configure(3);
      const id = await queue.enqueue("receipt", input, { maxAttempts: 1 });
      const task = (await queue.claim("first"))!;
      const grant = await pool.query(SQL_STATEMENTS.checkpoint_permit_v1, [
        id,
        "first",
        task.fenceToken.toString(),
        name,
        inputFingerprint,
        budget,
        3,
        false,
      ]);
      expect(grant.rows).toMatchObject([{ status: "granted" }]);
      expect((await pool.query("SELECT task_id FROM workhorse.task_fork_barrier")).rows).toEqual([
        { task_id: id },
      ]);
      await queue.saveCheckpoint(task, "first", checkpoint, null, { inputFingerprint });
      await queue.fail(task, "first", new Error("offline"));
      await pool.query("DELETE FROM workhorse.task_event WHERE task_id = $1", [id]);
      const before = await evidence(id);
      const balance = await buckets();
      expect(balance).toMatchObject([{ tokens: "0" }]);
      expect(await admin.previewCheckpointFork(id, checkpoint)).toEqual({
        status: "unsupported_history",
      });
      expect(await admin.forkFromCheckpoint(id, checkpoint, inputFingerprint, audit)).toEqual({
        status: "unsupported_history",
      });
      expect(await evidence(id)).toEqual(before);
      expect(await buckets()).toEqual(balance);
      expect(await admin.getCheckpointForkLineage(id)).toBeNull();
      expect((await pool.query("SELECT * FROM workhorse.task_runtime")).rows).toEqual([]);
      await prune(id);
      expect((await pool.query("SELECT * FROM workhorse.task_fork_barrier")).rows).toEqual([]);
    },
  );

  it("refuses a permit suspension after promotion and failure", async () => {
    await configure(3);
    const id = await queue.enqueue("receipt", input, { maxAttempts: 1 });
    const task = (await queue.claim("first"))!;
    const owner = [id, "first", task.fenceToken.toString()];
    await pool.query(SQL_STATEMENTS.cooldown_v1, [...owner, budget, 60_000]);
    const decision = await pool.query(SQL_STATEMENTS.checkpoint_permit_v1, [
      ...owner,
      "other",
      inputFingerprint,
      budget,
      3,
      true,
    ]);
    expect(decision.rows).toMatchObject([{ status: "scheduled" }]);
    await pool.query(
      "UPDATE workhorse.task_runtime SET run_at = clock_timestamp() WHERE task_id = $1",
      [id],
    );
    await pool.query(SQL_STATEMENTS.promote_v1, [1]);
    const next = (await queue.claim("second"))!;
    await queue.saveCheckpoint(next, "second", checkpoint, null, { inputFingerprint });
    expect(await queue.fail(next, "second", new Error("offline"))).toBe("failed");
    expect((await pool.query("SELECT task_id FROM workhorse.task_permit_suspension")).rows).toEqual(
      [{ task_id: id }],
    );
    expect(await admin.previewCheckpointFork(id, checkpoint)).toEqual({
      status: "unsupported_history",
    });
    expect(await admin.forkFromCheckpoint(id, checkpoint, inputFingerprint, audit)).toEqual({
      status: "unsupported_history",
    });
  });

  it("preserves the full cost, checks the current burst and charges only on claim", async () => {
    await configure(5);
    const { id } = await sourceTask(3);
    const before = await buckets();
    const confirmation = await confirm(id);
    const fork = () => admin.forkFromCheckpoint(id, checkpoint, confirmation, audit);
    const result = await fork();
    if (result.status !== "forked") throw new Error(result.status);
    expect(await buckets()).toEqual(before);
    expect(await admin.getTask(result.targetTaskId)).toMatchObject({ budget, budgetCost: 3 });
    expect(await queue.claim("second")).toBeNull();
    await configure(2);
    expect(await fork()).toEqual({ ...result, status: "replayed" });
    expect(
      await admin.forkFromCheckpoint(id, checkpoint, confirmation, { ...audit, actor: "other" }),
    ).toEqual({ status: "request_conflict" });
    expect(
      await admin.forkFromCheckpoint(id, checkpoint, confirmation, {
        ...audit,
        requestId: "other",
      }),
    ).toEqual({ status: "already_forked" });
    expect(await queue.claim("second")).toBeNull();
    await configure(5);
    await pool.query(
      "UPDATE workhorse.budget_bucket SET tokens = 3, refilled_at = clock_timestamp() + interval '1 minute'",
    );
    expect(await queue.claim("second")).toMatchObject({ id: result.targetTaskId });
    expect(
      (await pool.query("SELECT tokens = 0 AS empty FROM workhorse.budget_bucket")).rows,
    ).toEqual([{ empty: true }]);
  });

  it("rechecks a lower burst without creating a target or a receipt", async () => {
    await configure(5);
    const { id } = await sourceTask(3);
    const confirmation = await confirm(id);
    await configure(2);
    const before = await buckets();
    const overBurst = {
      code: "P0001",
      message: expect.stringContaining("exceeds the configured budget burst"),
    };
    await expect(admin.previewCheckpointFork(id, checkpoint)).rejects.toMatchObject(overBurst);
    await expect(
      admin.forkFromCheckpoint(id, checkpoint, confirmation, audit),
    ).rejects.toMatchObject(overBurst);
    expect(await admin.getCheckpointForkLineage(id)).toBeNull();
    expect((await pool.query("SELECT id FROM workhorse.task")).rows).toEqual([{ id }]);
    expect(await buckets()).toEqual(before);
  });

  it("rejects an oversized task type before checking the burst", async () => {
    await configure(5);
    const { id } = await sourceTask(3);
    const confirmation = await confirm(id);
    await configure(2);
    await pool.query(
      "UPDATE workhorse.task SET task_type = repeat('x', 254) || '界' WHERE id = $1",
      [id],
    );
    expect(await admin.previewCheckpointFork(id, checkpoint)).toEqual({
      status: "unsupported_history",
    });
    expect(await admin.forkFromCheckpoint(id, checkpoint, confirmation, audit)).toEqual({
      status: "unsupported_history",
    });
    await expect(admin.redrive(id, audit)).rejects.toMatchObject({
      name: "NameSizeLimitError",
      sourceTaskId: id,
      actualBytes: 257,
    });
  });

  it("scopes the same request ID and confirmation to each failed source", async () => {
    const first = await sourceTask();
    const second = await sourceTask();
    const original = await confirm(first.id);
    const other = await confirm(second.id);
    expect(await admin.forkFromCheckpoint(second.id, checkpoint, original, audit)).toEqual({
      status: "confirmation_mismatch",
    });
    const targets = new Set<string>();
    for (const [id, confirmation] of [
      [first.id, original],
      [second.id, other],
    ] as const) {
      const result = await admin.forkFromCheckpoint(id, checkpoint, confirmation, audit);
      if (result.status !== "forked") throw new Error(result.status);
      targets.add(result.targetTaskId);
      expect(await admin.forkFromCheckpoint(id, checkpoint, confirmation, audit)).toEqual({
        ...result,
        status: "replayed",
      });
    }
    expect(targets.size).toBe(2);
  });

  it("serializes concurrent requests, rejects changed fields and never creates a second fork", async () => {
    const { id } = await sourceTask();
    const confirmation = await confirm(id);
    const fork = () => admin.forkFromCheckpoint(id, checkpoint, confirmation, audit);
    const results = await Promise.all([fork(), fork(), fork()]);
    expect(results.map((result) => result.status).toSorted()).toEqual([
      "forked",
      "replayed",
      "replayed",
    ]);
    expect(
      new Set(results.map((result) => "targetTaskId" in result && result.targetTaskId)).size,
    ).toBe(1);
    for (const change of [{ actor: "other" }, { reason: "other" }]) {
      expect(
        await admin.forkFromCheckpoint(id, checkpoint, confirmation, { ...audit, ...change }),
      ).toEqual({ status: "request_conflict" });
    }
    expect(await admin.forkFromCheckpoint(id, "other", confirmation, audit)).toEqual({
      status: "request_conflict",
    });
    expect(await admin.forkFromCheckpoint(id, checkpoint, "a".repeat(64), audit)).toEqual({
      status: "request_conflict",
    });
    expect(
      await admin.forkFromCheckpoint(id, checkpoint, confirmation, {
        ...audit,
        requestId: randomUUID(),
      }),
    ).toEqual({ status: "already_forked" });
    expect((await pool.query("SELECT id FROM workhorse.task")).rowCount).toBe(2);
  });

  it("rolls back the target and receipt together before competing requests", async () => {
    const { id } = await sourceTask();
    const confirmation = await confirm(id);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await new Admin(client).forkFromCheckpoint(
        id,
        checkpoint,
        confirmation,
        audit,
      );
      expect(result.status).toBe("forked");
      await expect(
        pool.query("SELECT id FROM workhorse.task WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [id]),
      ).rejects.toMatchObject({ code: "55P03" });
      expect(await admin.getCheckpointForkLineage(id)).toBeNull();
      expect(await queue.claim("outside")).toBeNull();
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    const results = await Promise.all(
      [audit, { ...audit, requestId: randomUUID() }].map((request) =>
        admin.forkFromCheckpoint(id, checkpoint, confirmation, request),
      ),
    );
    expect(results.map((result) => result.status).toSorted()).toEqual(["already_forked", "forked"]);
    expect((await pool.query("SELECT id FROM workhorse.task")).rowCount).toBe(2);
  });

  it("refuses later attempts even when the only checkpoint belongs to the final attempt", async () => {
    const id = await queue.enqueue("receipt", input, { maxAttempts: 2 });
    const first = (await queue.claim("first"))!;
    expect(await queue.fail(first, "first", new Error("offline"), 0)).toBe("ready");
    const last = (await queue.claim("second"))!;
    await queue.saveCheckpoint(last, "second", checkpoint, null, { inputFingerprint });
    expect(await queue.fail(last, "second", new Error("offline"))).toBe("failed");
    expect(await admin.previewCheckpointFork(id, checkpoint)).toEqual({
      status: "unsupported_history",
    });
  });

  it.each([
    ["expires_at", "lease_expired"],
    ["attempt_timeout_at", "timeout"],
    ["deadline_at", "deadline_exceeded"],
  ])("refuses a failed first attempt after %s passes", async (column, outcome) => {
    const id = await queue.enqueue("receipt", input, { maxAttempts: 1 });
    const task = (await queue.claim("first"))!;
    await queue.saveCheckpoint(task, "first", checkpoint, null, { inputFingerprint });
    await pool.query(
      `UPDATE workhorse.task_runtime SET ${column} = clock_timestamp() - interval '1 second' WHERE task_id = $1`,
      [id],
    );
    await queue.tick();
    expect(await admin.getTask(id)).toMatchObject({ state: "failed", currentAttempt: 1 });
    const history = await pool.query(
      "SELECT outcome FROM workhorse.attempt_history WHERE task_id = $1",
      [id],
    );
    expect(history.rows).toEqual([{ outcome }]);
    expect(await admin.previewCheckpointFork(id, checkpoint)).toEqual({
      status: "unverified_checkpoint",
    });
    expect(await admin.forkFromCheckpoint(id, checkpoint, inputFingerprint, audit)).toEqual({
      status: "unverified_checkpoint",
    });
  });

  it("keeps only the dependent's barrier after dependency cleanup", async () => {
    const prerequisite = await queue.enqueue("prepare", null, { maxAttempts: 1 });
    const id = await queue.enqueue("receipt", input, {
      maxAttempts: 1,
      dependencies: {
        prerequisiteTaskIds: [prerequisite],
        onSuccess: "release",
        onFailure: "release",
        onCancellation: "cancel",
      },
    });
    const first = (await queue.claim("first"))!;
    await queue.saveCheckpoint(first, "first", checkpoint, null, { inputFingerprint });
    await queue.fail(first, "first", new Error("offline"));
    await confirm(prerequisite);
    const task = (await queue.claim("second"))!;
    await queue.saveCheckpoint(task, "second", checkpoint, null, { inputFingerprint });
    await queue.fail(task, "second", new Error("offline"));
    await pool.query("SELECT workhorse.prune_released_dependencies_v1(1)");
    expect((await admin.getDependencyLineage(id)).records).toEqual([]);
    await confirm(prerequisite);
    expect(await admin.previewCheckpointFork(id, checkpoint)).toEqual({
      status: "unsupported_history",
    });
  });

  it("keeps the member and callback barriers after group deletion", async () => {
    const request = { type: "receipt", payload: input, options: { maxAttempts: 1 } };
    const { group } = await queue.taskGroup({ onFinish: request }, (builder) => {
      builder.add([request]);
    });
    const ids = [];
    for (const worker of ["member", "callback"]) {
      const task = (await queue.claim(worker))!;
      ids.push(task.id);
      await queue.saveCheckpoint(task, worker, checkpoint, null, { inputFingerprint });
      expect(await queue.fail(task, worker, new Error("offline"))).toBe("failed");
    }
    await pool.query("DELETE FROM workhorse.task_group WHERE id = $1", [group.id]);
    for (const id of ids) {
      expect(await admin.previewCheckpointFork(id, checkpoint)).toEqual({
        status: "unsupported_history",
      });
    }
  });

  it("rejects multiple concurrent saves without choosing an order", async () => {
    const id = await queue.enqueue("receipt", input, { maxAttempts: 1 });
    const task = (await queue.claim("first"))!;
    await Promise.all(
      ["z", "a"].map((name) =>
        queue.saveCheckpoint(task, "first", name, null, { inputFingerprint }),
      ),
    );
    await queue.fail(task, "first", new Error("offline"));
    for (const name of ["a", "z"]) {
      expect(await admin.previewCheckpointFork(id, name)).toEqual({
        status: "unsupported_history",
      });
      expect(await admin.forkFromCheckpoint(id, name, inputFingerprint, audit)).toEqual({
        status: "unsupported_history",
      });
    }
  });

  it.each(["timer", "signal", "human"])("refuses a completed %s wait", async (kind) => {
    const id = await queue.enqueue("receipt", input, { maxAttempts: 1 });
    let task = (await queue.claim("first"))!;
    const delivery = { requestedBy: "operator", idempotencyKey: "delivery" };
    if (kind === "timer") {
      await queue.scheduleWait(task, "first", "wait", { wakeAt: new Date(0) });
    } else {
      if (kind === "signal") {
        await queue.waitForSignal(task, "first", "wait");
        await queue.sendSignal(id, "wait", null, delivery);
      } else {
        await queue.waitForHuman(task, "first", "wait", {});
        await queue.completeHumanWait(id, "wait", true, delivery);
      }
      task = (await queue.claim("first"))!;
    }
    await queue.saveCheckpoint(task, "first", checkpoint, null, { inputFingerprint });
    await queue.fail(task, "first", new Error("offline"));
    expect(await admin.previewCheckpointFork(id, checkpoint)).toEqual({
      status: "unsupported_history",
    });
  });

  it("refuses missing, live, successful and unverified sources", async () => {
    expect(await admin.previewCheckpointFork(randomUUID(), checkpoint)).toEqual({
      status: "not_found",
    });
    const live = await queue.enqueue("receipt", input);
    const active = (await queue.claim("first"))!;
    expect(await admin.previewCheckpointFork(live, checkpoint)).toEqual({
      status: "not_full_failed",
    });
    await queue.complete(active, "first", null);
    expect(await admin.previewCheckpointFork(live, checkpoint)).toEqual({
      status: "not_full_failed",
    });
    const id = await queue.enqueue("receipt", input, { maxAttempts: 1 });
    const task = (await queue.claim("first"))!;
    await queue.saveCheckpoint(task, "first", checkpoint, null);
    await queue.fail(task, "first", new Error("offline"));
    expect(await admin.previewCheckpointFork(id, checkpoint)).toEqual({
      status: "unverified_checkpoint",
    });
    const source = await sourceTask();
    expect(await admin.previewCheckpointFork(source.id, "wrong")).toEqual({
      status: "unverified_checkpoint",
    });
    await pool.query(
      "UPDATE workhorse.task_checkpoint SET fence_token = fence_token + 1 WHERE task_id = $1",
      [source.id],
    );
    expect(await admin.previewCheckpointFork(source.id, checkpoint)).toEqual({
      status: "unverified_checkpoint",
    });
  });

  it("refuses a new owner even at the same logical attempt", async () => {
    const id = await queue.enqueue("receipt", input, { maxAttempts: 1 });
    const first = (await queue.claim("first"))!;
    expect(await queue.releaseOwned(first, "first")).toBe("released");
    const second = (await queue.claim("second"))!;
    await queue.saveCheckpoint(second, "second", checkpoint, null, { inputFingerprint });
    await queue.fail(second, "second", new Error("offline"));
    expect(await admin.previewCheckpointFork(id, checkpoint)).toEqual({
      status: "unsupported_history",
    });
  });

  describe.each(["named", "legacy"])("%s child join", (shape) => {
    const children = [
      {
        name: "charge",
        type: "receipt",
        payload: input,
        options: { queue: "children", maxAttempts: 1, cancelWithParent: true },
      },
    ];
    const join = (parent: ClaimedTask) =>
      shape === "named"
        ? queue.createChildrenIn(parent, "owner", "estimate", children)
        : queue.createChildren(parent, "owner", children);
    async function startJoin() {
      await queue.enqueue("invoice", input, {
        queue: "parents",
        handlerVersion: "blue",
        maxAttempts: 1,
      });
      const parent = (await claimParent())!;
      const created = await join(parent);
      expect(created.status).toBe("created");
      const child = (await queue.claim("writer", { queue: "children" }))!;
      expect(child.id).toBe(created.children[0]!.childTaskId);
      await queue.saveCheckpoint(
        child,
        "writer",
        checkpoint,
        { approved: true },
        { inputFingerprint },
      );
      return { parent, child };
    }

    it("refuses both failed tasks without changing the joined edge", async () => {
      const { parent, child } = await startJoin();
      expect(await queue.fail(child, "writer", new Error("offline"))).toBe("failed");
      const resumed = (await claimParent())!;
      expect(resumed.id).toBe(parent.id);
      expect((await join(resumed)).status).toBe("completed");
      await queue.saveCheckpoint(resumed, "owner", checkpoint, null, { inputFingerprint });
      expect(await queue.fail(resumed, "owner", new Error("offline"))).toBe("failed");
      const lineage = await admin.getChildLineage(parent.id);
      expect(lineage.records).toMatchObject([{ joinedAt: expect.anything() }]);
      const name = lineage.records[0]!.name;
      const parts = shape === "named" ? JSON.parse(name) : [name];
      expect(parts).toEqual(shape === "named" ? ["estimate", "charge"] : ["charge"]);
      for (const id of [parent.id, child.id]) {
        const before = await evidence(id);
        await refuse(id);
        await refuseWithoutBarrier(id);
        expect(await evidence(id)).toEqual(before);
      }
      expect(await admin.getChildLineage(parent.id)).toEqual(lineage);
    });

    it("refuses a failed child while purge cancellation is pending and after the tick", async () => {
      const { parent, child } = await startJoin();
      expect(await admin.purgeQueue("parents", audit)).toBe(1);
      expect(await admin.getTask(parent.id)).toBeNull();
      expect((await admin.getChildLineage(child.id)).records).toEqual([]);
      expect(await queue.fail(child, "writer", new Error("offline"))).toBe("failed");
      const before = await evidence(child.id);
      const request = [{ child_task_id: child.id, requested_by: null, reason: "queue purge" }];
      expect(await pending()).toEqual(request);
      await refuse(child.id);
      await refuseWithoutBarrier(child.id);
      expect(await pending()).toEqual(request);
      await queue.tick();
      expect(await pending()).toEqual([]);
      await refuse(child.id);
      expect(await evidence(child.id)).toEqual(before);
      expect((await pool.query("SELECT id FROM workhorse.task")).rows).toEqual([{ id: child.id }]);
      await createFork();
    });

    it("refuses a canceled parent and its child after delivery", async () => {
      const { parent, child } = await startJoin();
      await queue.cancel(parent.id, { requestedBy: "operator", reason: "withdrawn" });
      expect(await pending()).toEqual([
        { child_task_id: child.id, requested_by: "operator", reason: "withdrawn" },
      ]);
      await refuse(parent.id, "not_full_failed");
      await queue.tick();
      expect(await queue.heartbeatStatus(child, "writer", 5000)).toBe("cancel_requested");
      expect(await queue.acknowledgeCancel(child, "writer")).toBe(true);
      expect(await pending()).toEqual([]);
      await refuse(child.id, "not_full_failed");
    });
  });

  it("refuses a failed child after the parent and the child edge disappear", async () => {
    const parentId = await queue.enqueue("parent", null);
    const parent = (await queue.claim("parent"))!;
    await queue.createChild(parent, "parent", "prepare", "receipt", input, { maxAttempts: 1 });
    const child = (await queue.claim("child"))!;
    await queue.saveCheckpoint(child, "child", checkpoint, null, { inputFingerprint });
    await queue.fail(child, "child", new Error("offline"));
    expect(await admin.previewCheckpointFork(parentId, checkpoint)).toEqual({
      status: "unsupported_history",
    });
    await pool.query("DELETE FROM workhorse.task WHERE id = $1", [parentId]);
    expect(await admin.previewCheckpointFork(child.id, checkpoint)).toEqual({
      status: "unsupported_history",
    });
  });

  it.each([
    "UPDATE workhorse.schema_version SET version = version + 1",
    "UPDATE workhorse.schema_version SET version = 135",
    "DELETE FROM workhorse.schema_version",
    "INSERT INTO workhorse.schema_version(version) VALUES (136)",
  ])("refuses an unreviewed or ambiguous schema after an eligible preview: %s", async (change) => {
    const { id } = await sourceTask();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const changed = new Admin(client);
      const confirmation = await confirm(id, changed);
      await client.query(change);
      expect(await changed.previewCheckpointFork(id, checkpoint)).toEqual({
        status: "unsupported_schema",
      });
      expect(await changed.forkFromCheckpoint(id, checkpoint, confirmation, audit)).toEqual({
        status: "unsupported_schema",
      });
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("rechecks the tier and refuses a checkpoint without the retained attempt", async () => {
    const { id } = await sourceTask();
    const confirmation = await confirm(id);
    await admin.setQueueTier("default", "fast", audit);
    expect(await admin.forkFromCheckpoint(id, checkpoint, confirmation, audit)).toEqual({
      status: "fast_queue",
    });
    await admin.setQueueTier("default", "full", { ...audit, requestId: randomUUID() });
    await pool.query("DELETE FROM workhorse.attempt_history WHERE task_id = $1", [id]);
    expect(await admin.forkFromCheckpoint(id, checkpoint, confirmation, audit)).toEqual({
      status: "unverified_checkpoint",
    });
  });

  it("keeps the target audit and checkpoint when terminal retention removes the source", async () => {
    const { id, saved, target, confirmation } = await createFork();
    await prune(id);
    expect(await admin.getCheckpointForkLineage(id)).toBeNull();
    expect(await admin.getCheckpointForkLineage(target)).toMatchObject({ sourceTaskId: id });
    expect(await admin.getCheckpoint(target, checkpoint)).toEqual({ ...saved, taskId: target });
    expect(await admin.forkFromCheckpoint(id, checkpoint, confirmation, audit)).toEqual({
      status: "not_found",
    });
  });

  it("keeps the request receipt when retention removes the target first", async () => {
    const { id, target, confirmation } = await createFork();
    await queue.cancel(target);
    await prune(target);
    expect(await admin.getCheckpointForkLineage(target)).toBeNull();
    expect(await admin.forkFromCheckpoint(id, checkpoint, confirmation, audit)).toEqual({
      status: "replayed",
      targetTaskId: target,
    });
    await prune(id);
    expect((await pool.query("SELECT * FROM workhorse.task_checkpoint_fork")).rows).toEqual([]);
  });
});
