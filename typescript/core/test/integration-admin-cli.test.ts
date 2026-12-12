import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { createIntegrationTestContext } from "./support/integration.js";
import { runCliScript } from "./support/cli-process.js";

const repository = path.resolve(import.meta.dirname, "../../..");
const cli = path.join(repository, "typescript/core/src/cli/workhorse.ts");
const { createFailedTask, databaseUrl, pool, queue, admin } = createIntegrationTestContext(
  import.meta.url,
);
const databaseName = new URL(databaseUrl).pathname.slice(1);

function runCli(args: readonly string[]) {
  return runCliScript(cli, args, { cwd: repository, env: process.env });
}

function runAdmin(args: readonly string[]) {
  return runCli(["admin", ...args, "--database-url", databaseUrl]);
}

describe("admin CLI process", () => {
  // A reset that outlives its hook keeps its TRUNCATE transaction open in this process. Before
  // SM-1679, the CLI run stopped the event loop, so the transaction never ended, the CLI waited for
  // its locks, and the test waited for the CLI without a limit.
  it("lets this process end its transaction while the CLI waits for the locks", async () => {
    const taskId = await queue.enqueue("email.send", { to: "operator@example.com" });
    const holder = await pool.connect();
    try {
      const { rows } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await holder.query("BEGIN");
      await holder.query(
        "LOCK TABLE workhorse.task, workhorse.task_runtime IN ACCESS EXCLUSIVE MODE",
      );
      const run = runAdmin(["task", taskId, "--json"]);

      const deadline = Date.now() + 10_000;
      for (;;) {
        const waiting = await pool.query(
          `SELECT 1 FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> $1 AND wait_event_type = 'Lock'`,
          [rows[0]!.pid],
        );
        if (waiting.rowCount !== 0) break;
        if (Date.now() >= deadline) throw new Error("The CLI did not wait for the table locks");
        await sleep(20);
      }
      await holder.query("COMMIT");

      const result = await run;
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({ id: taskId, state: "ready" });
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
  });
});

describe("admin CLI inspection", () => {
  it("lists tasks with lifecycle filters as JSON", async () => {
    const taskId = await queue.enqueue("report.build", { day: "2026-08-18" });
    const result = await runAdmin(["tasks", "--json", "--state", "ready", "--queue", "default"]);
    expect(result.code).toBe(0);
    const page = JSON.parse(result.stdout) as {
      items: Array<{ id: string; state: string; type: string }>;
    };
    expect(page.items.map((item) => item.id)).toContain(taskId);
    expect((await runAdmin(["tasks", "--json", "--state", "succeeded"])).stdout).not.toContain(
      taskId,
    );
  });

  it("shows one task snapshot and its timeline", async () => {
    const taskId = await queue.enqueue("email.send", { to: "operator@example.com" });
    const detail = await runAdmin(["task", taskId, "--json"]);
    expect(detail.code).toBe(0);
    expect(JSON.parse(detail.stdout)).toMatchObject({
      id: taskId,
      state: "ready",
      type: "email.send",
    });
    const human = await runAdmin(["task", taskId]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("email.send");

    const timeline = await runAdmin(["timeline", taskId, "--json"]);
    expect(timeline.code).toBe(0);
    expect(
      (JSON.parse(timeline.stdout) as { items: Array<{ kind: string }> }).items.length,
    ).toBeGreaterThan(0);
  });

  it("exits 1 for a missing task", async () => {
    const result = await runAdmin(["task", "00000000-0000-0000-0000-000000000000"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("not found");
  });

  it("lists dead letters, queues, schedules, workers, and maintenance state", async () => {
    const failedId = await createFailedTask({ type: "import.run", errorName: "ImportError" });
    await queue.syncSchedules("reports", [
      {
        name: "nightly",
        schedule: "0 3 * * *",
        task: { type: "report.build", payload: {} },
      },
    ]);
    await queue.registerWorker({
      workerId: "worker-1",
      instanceId: "5b160e29-4dd8-4c31-a25c-40be727a4bb9",
      hostname: "host-a",
      pid: 4242,
      concurrency: 4,
      activeSlots: 1,
      draining: false,
    });

    const failures = await runAdmin(["failures", "--json"]);
    expect(failures.code).toBe(0);
    expect(JSON.parse(failures.stdout).items[0]).toMatchObject({
      taskId: failedId,
      type: "import.run",
    });

    const queues = await runAdmin(["queues", "--json"]);
    expect(queues.code).toBe(0);
    expect(JSON.parse(queues.stdout)).toEqual(
      expect.arrayContaining([expect.objectContaining({ queue: "default", paused: false })]),
    );

    const schedules = await runAdmin(["schedules", "--json"]);
    expect(schedules.code).toBe(0);
    expect(JSON.parse(schedules.stdout)).toEqual([
      expect.objectContaining({ namespace: "reports", name: "nightly", schedule: "0 3 * * *" }),
    ]);

    const workers = await runAdmin(["workers"]);
    expect(workers.code).toBe(0);
    expect(workers.stdout).toContain("worker-1");
    expect(workers.stdout).toContain("host-a");

    const maintenance = await runAdmin(["maintenance", "--json"]);
    expect(maintenance.code).toBe(0);
    expect(JSON.parse(maintenance.stdout)).toMatchObject({
      maintenancePolicy: { timezone: "UTC" },
      retentionPolicy: { taskIdentityRetentionDays: 14 },
    });
  });
});

describe("admin CLI durable-handler reads", () => {
  it("lists one task's checkpoints, and one of them by name", async () => {
    const taskId = await queue.enqueue("checkpointed.import", {});
    const task = await queue.claim("cli-checkpoint-worker");
    await queue.saveCheckpoint(task!, "cli-checkpoint-worker", "extracted", { rows: 120 });
    await queue.saveCheckpoint(task!, "cli-checkpoint-worker", "transformed", { rows: 118 });

    const list = await runAdmin(["checkpoints", taskId, "--json"]);
    expect(list.code).toBe(0);
    expect(JSON.parse(list.stdout)).toEqual([
      expect.objectContaining({ taskId, name: "extracted", value: { rows: 120 } }),
      expect.objectContaining({ taskId, name: "transformed", value: { rows: 118 } }),
    ]);

    const one = await runAdmin(["checkpoints", taskId, "--name", "transformed", "--json"]);
    expect(one.code).toBe(0);
    expect(JSON.parse(one.stdout)).toMatchObject({
      taskId,
      name: "transformed",
      value: { rows: 118 },
      attempt: 1,
      workerId: "cli-checkpoint-worker",
    });

    const table = await runAdmin(["checkpoints", taskId]);
    expect(table.code).toBe(0);
    expect(table.stdout).toContain("extracted");
    expect(table.stdout).toContain("transformed");
  });

  it("lists one task's durable timer waits, and one of them by name", async () => {
    const taskId = await queue.enqueue("cooling.off", {});
    const task = await queue.claim("cli-wait-worker", { leaseMs: 10_000 });
    await queue.scheduleWait(task!, "cli-wait-worker", "provider-cooldown", { durationMs: 5_000 });

    const list = await runAdmin(["waits", taskId, "--json"]);
    expect(list.code).toBe(0);
    expect(JSON.parse(list.stdout)).toEqual([
      expect.objectContaining({ taskId, name: "provider-cooldown", mode: "relative" }),
    ]);

    const one = await runAdmin(["waits", taskId, "--name", "provider-cooldown", "--json"]);
    expect(one.code).toBe(0);
    expect(JSON.parse(one.stdout)).toMatchObject({
      taskId,
      name: "provider-cooldown",
      durationMs: 5_000,
      workerId: "cli-wait-worker",
    });

    const table = await runAdmin(["waits", taskId]);
    expect(table.code).toBe(0);
    expect(table.stdout).toContain("provider-cooldown");
  });

  it("exits 1 for a checkpoint or wait name the task never recorded", async () => {
    const taskId = await queue.enqueue("nothing.saved", {});
    const checkpoint = await runAdmin(["checkpoints", taskId, "--name", "missing"]);
    expect(checkpoint.code).toBe(1);
    expect(checkpoint.stderr).toBe("The task has no checkpoint with this name.\n");

    const wait = await runAdmin(["waits", taskId, "--name", "missing"]);
    expect(wait.code).toBe(1);
    expect(wait.stderr).toBe("The task has no wait with this name.\n");
  });

  it("lists pending human decisions and signal waits across the fleet", async () => {
    const humanId = await queue.enqueue("account.review", {});
    const humanTask = await queue.claim("cli-human-worker", { leaseMs: 10_000 });
    await queue.waitForHuman(humanTask!, "cli-human-worker", "approval", {
      prompt: "Approve this account?",
    });
    const signalId = await queue.enqueue("webhook.await", {});
    const signalTask = await queue.claim("cli-signal-worker", { leaseMs: 10_000 });
    await queue.waitForSignal(signalTask!, "cli-signal-worker", "provider-callback");

    const result = await runAdmin(["external-waits", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      human: {
        items: [
          expect.objectContaining({
            taskId: humanId,
            name: "approval",
            taskType: "account.review",
            context: { prompt: "Approve this account?" },
          }),
        ],
        nextCursor: null,
      },
      signal: {
        items: [
          expect.objectContaining({
            taskId: signalId,
            name: "provider-callback",
            taskType: "webhook.await",
          }),
        ],
        nextCursor: null,
      },
    });

    const table = await runAdmin(["external-waits"]);
    expect(table.code).toBe(0);
    expect(table.stdout).toContain("human");
    expect(table.stdout).toContain("approval");
    expect(table.stdout).toContain("signal");
    expect(table.stdout).toContain("provider-callback");
  });

  it("pages external waits with the cursor the dashboard uses", async () => {
    const first = await queue.enqueue("account.review", { order: 1 });
    const firstTask = await queue.claim("cli-page-worker-1", { leaseMs: 10_000 });
    await queue.waitForHuman(firstTask!, "cli-page-worker-1", "approval", { order: 1 });
    const second = await queue.enqueue("account.review", { order: 2 });
    const secondTask = await queue.claim("cli-page-worker-2", { leaseMs: 10_000 });
    await queue.waitForHuman(secondTask!, "cli-page-worker-2", "approval", { order: 2 });

    const page = await runAdmin(["external-waits", "--limit", "1", "--json"]);
    expect(page.code).toBe(0);
    const parsed = JSON.parse(page.stdout) as {
      human: { items: Array<{ taskId: string }>; nextCursor: Record<string, string> };
    };
    expect(parsed.human.items.map((item) => item.taskId)).toEqual([first]);
    expect(parsed.human.nextCursor).toMatchObject({ taskId: first, name: "approval" });

    const next = await runAdmin([
      "external-waits",
      "--limit",
      "1",
      "--human-cursor",
      JSON.stringify(parsed.human.nextCursor),
      "--json",
    ]);
    expect(next.code).toBe(0);
    const following = JSON.parse(next.stdout) as { human: { items: Array<{ taskId: string }> } };
    expect(following.human.items.map((item) => item.taskId)).toEqual([second]);
  });

  it("rejects a cursor that is not the printed continuation object", async () => {
    const result = await runAdmin(["external-waits", "--human-cursor", '{"taskId":"only"}']);
    expect(result.code).toBe(64);
    expect(result.stderr).toContain("--human-cursor must be a JSON");
  });
});

describe("admin CLI guarded operations", () => {
  it("requires an explicit --env for every mutation", async () => {
    const taskId = await queue.enqueue("cancel.me", {});
    const result = await runAdmin(["cancel", taskId, "--yes"]);
    expect(result.code).toBe(64);
    expect(result.stderr).toContain("requires --env");
    expect((await admin.getTask(taskId))?.state).toBe("ready");
  });

  it("refuses an --env that does not name the connected database", async () => {
    const taskId = await queue.enqueue("cancel.me", {});
    const result = await runAdmin(["cancel", taskId, "--env", "workhorse_production", "--yes"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`does not match the connected database "${databaseName}"`);
    expect((await admin.getTask(taskId))?.state).toBe("ready");
  });

  it("requires --yes when no interactive confirmation is possible", async () => {
    const taskId = await queue.enqueue("cancel.me", {});
    const result = await runAdmin(["cancel", taskId, "--env", databaseName]);
    expect(result.code).toBe(64);
    expect(result.stderr).toContain("requires --yes");
    expect((await admin.getTask(taskId))?.state).toBe("ready");
  });

  it("cancels a task with attribution once confirmed", async () => {
    const taskId = await queue.enqueue("cancel.me", {});
    const result = await runAdmin([
      "cancel",
      taskId,
      "--env",
      databaseName,
      "--yes",
      "--actor",
      "oncall",
      "--reason",
      "bad payload",
      "--json",
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "canceled",
      taskId,
      requestedBy: "oncall",
      reason: "bad payload",
    });
    expect((await admin.getTask(taskId))?.state).toBe("canceled");
  });

  it("redrives a terminal failure into a new task", async () => {
    const failedId = await createFailedTask({ type: "import.run" });
    const result = await runAdmin([
      "redrive",
      failedId,
      "--env",
      databaseName,
      "--yes",
      "--reason",
      "upstream fixed",
      "--json",
    ]);
    expect(result.code).toBe(0);
    const redrive = JSON.parse(result.stdout) as { status: string; targetTaskId: string };
    expect(redrive.status).toBe("redriven");
    expect((await admin.getTask(redrive.targetTaskId))?.state).toBe("ready");
  });

  it("exits 1 when redriving a task that is not a terminal failure", async () => {
    const taskId = await queue.enqueue("still.ready", {});
    const result = await runAdmin([
      "redrive",
      taskId,
      "--env",
      databaseName,
      "--yes",
      "--reason",
      "mistake",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("not a terminal failure");
  });

  it("pauses and resumes a queue durably", async () => {
    const paused = await runAdmin([
      "pause",
      "default",
      "--env",
      databaseName,
      "--reason",
      "incident response",
      "--yes",
    ]);
    expect(paused).toMatchObject({ code: 0 });
    expect(paused.stdout).toContain("Paused the queue.");
    expect(JSON.parse((await runAdmin(["queues", "--json"])).stdout)).toEqual(
      expect.arrayContaining([expect.objectContaining({ queue: "default", paused: true })]),
    );

    const resumed = await runAdmin([
      "resume",
      "default",
      "--env",
      databaseName,
      "--reason",
      "incident resolved",
      "--yes",
    ]);
    expect(resumed.code).toBe(0);
    expect(JSON.parse((await runAdmin(["queues", "--json"])).stdout)).toEqual(
      expect.arrayContaining([expect.objectContaining({ queue: "default", paused: false })]),
    );
  });

  it("purges a queue and reports the deleted count", async () => {
    const queueName = "cli-purge";
    const first = await queue.enqueue("purge.me", {}, { queue: queueName });
    const second = await queue.enqueue("purge.me", {}, { queue: queueName });
    const result = await runAdmin([
      "purge",
      queueName,
      "--env",
      databaseName,
      "--reason",
      "drain the poisoned backlog",
      "--request-id",
      "cli-purge-request",
      "--yes",
      "--json",
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ queue: queueName, deletedCount: 2 });
    expect(await admin.getTask(first)).toBeNull();
    expect(await admin.getTask(second)).toBeNull();
  });

  it("refuses a purge that reuses a request identity with a different reason", async () => {
    const queueName = "cli-purge-conflict";
    await queue.enqueue("purge.me", {}, { queue: queueName });
    const purge = (reason: string) =>
      runAdmin([
        "purge",
        queueName,
        "--env",
        databaseName,
        "--reason",
        reason,
        "--request-id",
        "cli-purge-conflict-request",
        "--yes",
      ]);
    expect(await purge("first destructive request")).toMatchObject({ code: 0 });

    const conflict = await purge("a different destructive request");
    expect(conflict.code).toBe(1);
    expect(conflict.stderr).toContain(
      "Refused: An earlier purge of the queue used this request id with different fields: ",
    );
    // The CLI does not repeat a value that the operator gave.
    expect(conflict.stderr).not.toContain(queueName);
    expect(conflict.stderr).not.toContain("cli-purge-conflict-request");
  });

  it("requires --reason and confirmation before purging", async () => {
    const queueName = "cli-purge-guarded";
    const taskId = await queue.enqueue("purge.me", {}, { queue: queueName });

    const noReason = await runAdmin(["purge", queueName, "--env", databaseName, "--yes"]);
    expect(noReason.code).toBe(64);
    expect(noReason.stderr).toContain("requires --reason");

    const noConfirmation = await runAdmin([
      "purge",
      queueName,
      "--env",
      databaseName,
      "--reason",
      "drain the poisoned backlog",
    ]);
    expect(noConfirmation.code).toBe(64);
    expect(noConfirmation.stderr).toContain("requires --yes");
    expect((await admin.getTask(taskId))?.state).toBe("ready");
  });

  it("previews dependency drift without writes, then repairs it with attribution", async () => {
    const prerequisiteId = await queue.enqueue("drift.parent", {}, { queue: "cli-drift" });
    const [recountedId, releasedId] = await Promise.all(
      ["drift.recounted", "drift.released"].map((type) =>
        queue.enqueue(type, {}, { queue: "cli-drift", prerequisiteTaskId: prerequisiteId }),
      ),
    );
    await pool.query(
      `UPDATE workhorse.task_runtime SET pending_prerequisites = 4 WHERE task_id = $1`,
      [recountedId],
    );
    // Resolve one edge without the resolver, as a lost counter update would leave it.
    await pool.query(
      `UPDATE workhorse.task_dependency
          SET released_at = clock_timestamp(), resolution = 'release'
        WHERE dependent_task_id = $1`,
      [releasedId],
    );
    const expected = [
      { taskId: recountedId!, recorded: 4, pendingEdges: 1, action: "recounted" },
      { taskId: releasedId!, recorded: 1, pendingEdges: 0, action: "released" },
    ].toSorted((left, right) => (left.taskId < right.taskId ? -1 : 1));

    const preview = await runAdmin(["repair-dependencies", "--dry-run", "--json"]);
    expect(preview.code).toBe(0);
    expect(JSON.parse(preview.stdout)).toEqual(
      expected.map(({ taskId, recorded, pendingEdges, action }) => ({
        taskId,
        queueName: "cli-drift",
        pendingPrerequisites: recorded,
        pendingEdges,
        dependencyRejected: false,
        rejectedEdges: false,
        action,
      })),
    );
    const table = await runAdmin(["repair-dependencies", "--dry-run", "--limit", "1"]);
    expect(table.code).toBe(0);
    expect(table.stdout).toContain(expected[0]!.taskId);
    expect(table.stdout).not.toContain(expected[1]!.taskId);
    expect((await admin.getTask(releasedId!))?.state).toBe("blocked");

    const noReason = await runAdmin(["repair-dependencies", "--env", databaseName, "--yes"]);
    expect(noReason.code).toBe(64);
    expect(noReason.stderr).toContain("requires --reason");
    const noEnvironment = await runAdmin(["repair-dependencies", "--reason", "recount", "--yes"]);
    expect(noEnvironment.code).toBe(64);
    expect(noEnvironment.stderr).toContain("requires --env");
    const noConfirmation = await runAdmin([
      "repair-dependencies",
      "--env",
      databaseName,
      "--reason",
      "recount",
    ]);
    expect(noConfirmation.code).toBe(64);
    expect(noConfirmation.stderr).toContain("requires --yes");
    const tooMany = await runAdmin(["repair-dependencies", "--dry-run", "--limit", "100001"]);
    expect(tooMany.code).toBe(64);
    expect(tooMany.stderr).toContain("--limit must be at most 100000");
    expect((await admin.getTask(releasedId!))?.state).toBe("blocked");

    const repair = await runAdmin([
      "repair-dependencies",
      "--env",
      databaseName,
      "--yes",
      "--actor",
      "operator@example.test",
      "--reason",
      "recount drifted dependents",
      "--request-id",
      "cli-drift-repair",
      "--json",
    ]);
    expect(repair.code).toBe(0);
    expect(JSON.parse(repair.stdout)).toEqual(
      expected.map(({ taskId, recorded, pendingEdges, action }) => ({
        taskId,
        recordedPendingPrerequisites: recorded,
        pendingEdges,
        action,
      })),
    );
    expect((await admin.getTask(releasedId!))?.state).toBe("ready");
    expect((await admin.getTask(recountedId!))?.state).toBe("blocked");
    const events = await pool.query<{ details: Record<string, unknown> }>(
      `SELECT details FROM workhorse.task_event
        WHERE task_id = $1 AND event_type = 'dependency_counter_repaired'`,
      [releasedId],
    );
    expect(events.rows).toEqual([
      {
        details: expect.objectContaining({
          requested_by: "operator@example.test",
          request_reason: "recount drifted dependents",
        }),
      },
    ]);

    const rerun = await runAdmin(["repair-dependencies", "--dry-run", "--json"]);
    expect(JSON.parse(rerun.stdout)).toEqual([]);
    expect((await runAdmin(["cancel", recountedId!, "--dry-run"])).stderr).toContain(
      "does not support --dry-run",
    );
  });

  it("moves an empty queue between tiers and lists the tier", async () => {
    const queueName = "cli-tier";
    const setTier = (tier: string) =>
      runAdmin([
        "set-tier",
        queueName,
        "--tier",
        tier,
        "--env",
        databaseName,
        "--reason",
        `move to ${tier}`,
        "--yes",
        "--json",
      ]);
    const fast = await setTier("fast");
    expect(fast.code).toBe(0);
    expect(JSON.parse(fast.stdout)).toEqual({ queue: queueName, tier: "fast" });
    // An idle fast-tier queue has no live tasks, so its control row alone keeps it listed.
    expect(JSON.parse((await runAdmin(["queues", "--json"])).stdout)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          queue: queueName,
          paused: false,
          tier: "fast",
          recordAttempts: false,
          recordClaims: false,
        }),
      ]),
    );
    expect((await runAdmin(["queues"])).stdout).toMatch(/cli-tier\s+no\s+fast\s+none/);

    const full = await setTier("full");
    expect(full.code).toBe(0);
    expect(JSON.parse(full.stdout)).toEqual({ queue: queueName, tier: "full" });
  });

  it("refuses a tier change the database guards against", async () => {
    const queueName = "cli-tier-live";
    await queue.enqueue("live", {}, { queue: queueName });
    const refused = await runAdmin([
      "set-tier",
      queueName,
      "--tier",
      "fast",
      "--env",
      databaseName,
      "--reason",
      "queue still holds work",
      "--yes",
    ]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      "Refused: The queue has live tasks, so its tier cannot change.",
    );
    expect(refused.stderr).not.toContain(queueName);
    expect(refused.stderr).not.toContain("Fast-tier queue");
    expect(JSON.parse((await runAdmin(["queues", "--json"])).stdout)).toEqual(
      expect.arrayContaining([expect.objectContaining({ queue: queueName, tier: "full" })]),
    );
  });

  it("requires --tier, --reason, and confirmation before a tier change", async () => {
    const base = ["set-tier", "cli-tier-guarded", "--env", databaseName];
    const noTier = await runAdmin([...base, "--reason", "no tier", "--yes"]);
    expect(noTier.code).toBe(64);
    expect(noTier.stderr).toContain("requires --tier <fast|full>");

    const badTier = await runAdmin([...base, "--tier", "medium", "--reason", "bad tier", "--yes"]);
    expect(badTier.code).toBe(64);
    expect(badTier.stderr).toContain("--tier must be fast or full");

    const noReason = await runAdmin([...base, "--tier", "fast", "--yes"]);
    expect(noReason.code).toBe(64);
    expect(noReason.stderr).toContain("requires --reason");

    const noConfirmation = await runAdmin([...base, "--tier", "fast", "--reason", "unconfirmed"]);
    expect(noConfirmation.code).toBe(64);
    expect(noConfirmation.stderr).toContain("requires --yes");

    const noEnvironment = await runAdmin([
      "set-tier",
      "cli-tier-guarded",
      "--tier",
      "fast",
      "--reason",
      "no target",
      "--yes",
    ]);
    expect(noEnvironment.code).toBe(64);
    expect(noEnvironment.stderr).toContain("requires --env");
  });

  it("changes one history setting at a time and keeps the other", async () => {
    const queueName = "cli-history";
    const fast = await runAdmin([
      "set-tier",
      queueName,
      "--tier",
      "fast",
      "--env",
      databaseName,
      "--reason",
      "history test",
      "--yes",
    ]);
    expect(fast.code).toBe(0);
    const setHistory = (...flags: string[]) =>
      runAdmin(["set-history", queueName, ...flags, "--env", databaseName, "--yes", "--json"]);

    const claims = await setHistory("--record-claims", "on");
    expect(claims.code).toBe(0);
    expect(JSON.parse(claims.stdout)).toEqual({
      queue: queueName,
      tier: "fast",
      recordAttempts: false,
      recordClaims: true,
    });
    // A known fast-tier queue needs neither the full-tier note nor the unknown-queue warning.
    expect(claims.stderr).toBe("");

    const attempts = await setHistory("--record-attempts", "on");
    expect(JSON.parse(attempts.stdout)).toEqual({
      queue: queueName,
      tier: "fast",
      recordAttempts: true,
      recordClaims: true,
    });
    expect(JSON.parse((await runAdmin(["queues", "--json"])).stdout)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ queue: queueName, recordAttempts: true, recordClaims: true }),
      ]),
    );

    const off = await runAdmin([
      "set-history",
      queueName,
      "--record-attempts",
      "off",
      "--record-claims",
      "off",
      "--env",
      databaseName,
      "--yes",
    ]);
    expect(off.code).toBe(0);
    expect(off.stdout).toContain("The queue records attempts off, claims off.");
  });

  it("notes that a full-tier queue records all history", async () => {
    const queueName = "cli-history-full";
    await queue.enqueue("live", {}, { queue: queueName });
    const result = await runAdmin([
      "set-history",
      queueName,
      "--record-claims",
      "on",
      "--env",
      databaseName,
      "--yes",
    ]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("The queue records attempts off, claims on.");
    expect(result.stderr).toContain(
      "Note: the queue is on the full tier, which records all history.",
    );
    // The live task makes the queue known, so no misspelling warning follows.
    expect(result.stderr).not.toContain("Warning:");
  });

  it("warns when the history change names an unknown queue", async () => {
    const queueName = "cli-history-typo";
    const result = await runAdmin([
      "set-history",
      queueName,
      "--record-attempts",
      "on",
      "--env",
      databaseName,
      "--yes",
      "--json",
    ]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ queue: queueName, tier: "full" });
    expect(result.stderr).toContain(
      "Warning: the queue had no control row and no live tasks; check the name.",
    );
  });

  it("refuses history flags it cannot apply or record", async () => {
    const base = ["set-history", "cli-history-guarded", "--env", databaseName, "--yes"];
    const nothing = await runAdmin(base);
    expect(nothing.code).toBe(64);
    expect(nothing.stderr).toContain("requires --record-attempts <on|off> or --record-claims");

    const malformed = await runAdmin([...base, "--record-claims", "yes"]);
    expect(malformed.code).toBe(64);
    expect(malformed.stderr).toContain("--record-claims must be on or off");

    const reason = await runAdmin([...base, "--record-claims", "on", "--reason", "not recorded"]);
    expect(reason.code).toBe(64);
    expect(reason.stderr).toContain("does not support --reason");

    const noConfirmation = await runAdmin([
      "set-history",
      "cli-history-guarded",
      "--record-claims",
      "on",
      "--env",
      databaseName,
    ]);
    expect(noConfirmation.code).toBe(64);
    expect(noConfirmation.stderr).toContain("requires --yes");
  });

  it("pauses and resumes one registered worker through the durable registry", async () => {
    const workerId = "cli-pause-worker";
    const instanceId = "0f4c2b18-3f57-4a52-9f0d-2b0b7f2f1a11";
    const register = () =>
      queue.registerWorker({
        workerId,
        instanceId,
        hostname: "host-cli",
        pid: 5150,
        concurrency: 2,
        activeSlots: 0,
        draining: false,
      });
    await register();

    const paused = await runAdmin([
      "pause-worker",
      workerId,
      "--env",
      databaseName,
      "--reason",
      "worker is thrashing",
      "--yes",
      "--json",
    ]);
    expect(paused.code).toBe(0);
    expect(JSON.parse(paused.stdout)).toMatchObject({
      workerId,
      paused: true,
      pausedBy: "workhorse-admin",
      reason: "worker is thrashing",
    });

    // The pause is a registry row, not a signal to a connected process: the same worker learns
    // about it on its next registration heartbeat, and the fleet view reports it meanwhile.
    expect(await register()).toEqual({ paused: true });
    const listed = JSON.parse((await runAdmin(["workers", "--json"])).stdout) as Array<{
      workerId: string;
      paused: boolean;
    }>;
    expect(listed).toEqual(
      expect.arrayContaining([expect.objectContaining({ workerId, paused: true })]),
    );

    const resumed = await runAdmin([
      "resume-worker",
      workerId,
      "--env",
      databaseName,
      "--reason",
      "worker settled",
      "--yes",
    ]);
    expect(resumed.code).toBe(0);
    expect(resumed.stdout).toContain("Resumed the worker.");
    expect(resumed.stdout).not.toContain(workerId);
    expect(await register()).toEqual({ paused: false });
  });

  it("exits 1 when pausing a worker that is not registered", async () => {
    const result = await runAdmin([
      "pause-worker",
      "worker-that-aged-out",
      "--env",
      databaseName,
      "--reason",
      "wrong worker id",
      "--yes",
    ]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("is not registered");
  });

  it("requires --reason, --env, and confirmation before pausing a worker", async () => {
    const workerId = "cli-guarded-worker";
    const instanceId = "6a1de0c4-9b25-4f18-8c74-b6a0d5f31c27";
    const registration = {
      workerId,
      instanceId,
      hostname: "host-cli",
      pid: 5151,
      concurrency: 1,
      activeSlots: 0,
      draining: false,
    };
    await queue.registerWorker(registration);

    const noReason = await runAdmin(["pause-worker", workerId, "--env", databaseName, "--yes"]);
    expect(noReason.code).toBe(64);
    expect(noReason.stderr).toContain("requires --reason");

    const noEnvironment = await runAdmin([
      "pause-worker",
      workerId,
      "--reason",
      "no target",
      "--yes",
    ]);
    expect(noEnvironment.code).toBe(64);
    expect(noEnvironment.stderr).toContain("requires --env");

    const noConfirmation = await runAdmin([
      "pause-worker",
      workerId,
      "--env",
      databaseName,
      "--reason",
      "no confirmation",
    ]);
    expect(noConfirmation.code).toBe(64);
    expect(noConfirmation.stderr).toContain("requires --yes");

    expect(await queue.registerWorker(registration)).toEqual({ paused: false });
  });
});

describe("tui command", () => {
  it("refuses to start without an interactive terminal", async () => {
    const result = await runCli(["tui", "--database-url", databaseUrl]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("requires an interactive terminal");
  });
});

describe("admin CLI paged investigations", () => {
  it("walks tasks without skipping identities and rejects a cursor with changed filters", async () => {
    const ids = await queue.enqueueMany([
      { type: "page.me", payload: {} },
      { type: "page.me", payload: {} },
      { type: "page.me", payload: {} },
    ]);
    const args = ["tasks", "--type", "page.me", "--limit", "1", "--json"];
    const seen: string[] = [];
    let cursor: object | null = null;
    let firstCursor: object | null = null;
    do {
      const result = await runAdmin([
        ...args,
        ...(cursor ? ["--cursor", JSON.stringify(cursor)] : []),
      ]);
      expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
      const page = JSON.parse(result.stdout);
      seen.push(...page.items.map((item: { id: string }) => item.id));
      cursor = page.nextCursor;
      firstCursor ??= cursor;
      expect(seen.length).toBeLessThanOrEqual(ids.length);
    } while (cursor);
    const wrong = await runAdmin([
      "tasks",
      "--type",
      "different",
      "--cursor",
      JSON.stringify(firstCursor),
      "--json",
    ]);
    expect(wrong.code).toBe(1);
    expect(seen.toSorted()).toEqual(ids.toSorted());
    expect((await runAdmin(["tasks", "--limit", "1"])).stdout).toContain("Next cursor");
    const snapshot = await admin.getTask(ids[0]!);
    expect(
      JSON.parse(
        (await runAdmin(["tasks", "--created-before", snapshot!.createdAt.toISOString(), "--json"]))
          .stdout,
      ).items,
    ).toEqual([]);
  });

  it("continues a merged timeline to its final page", async () => {
    const taskId = await createFailedTask({ type: "timeline.page" });
    const expected = await admin.getTaskTimeline(taskId);
    const seen: object[] = [];
    let cursor: object | null = null;
    do {
      const result = await runAdmin([
        "timeline",
        taskId,
        "--limit",
        "1",
        "--json",
        ...(cursor ? ["--cursor", JSON.stringify(cursor)] : []),
      ]);
      expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
      const page = JSON.parse(result.stdout);
      seen.push(...page.items);
      cursor = page.nextCursor;
      expect(seen.length).toBeLessThanOrEqual(expected.items.length);
    } while (cursor);
    // Compare the CLI's JSON representation, including stringified fence tokens and timestamps.
    expect(seen).toEqual(
      JSON.parse(
        JSON.stringify(expected.items, (_key, value) =>
          typeof value === "bigint" ? String(value) : value,
        ),
      ),
    );
  });

  it("filters and pages failures with tags, error names, and finish-time bounds", async () => {
    const lower = new Date().toISOString();
    const first = await createFailedTask({
      type: "failed.page",
      tags: ["incident", "billing"],
      errorName: "ProviderError",
    });
    const second = await createFailedTask({
      type: "failed.page",
      tags: ["incident", "billing"],
      errorName: "ProviderError",
    });
    await createFailedTask({ type: "failed.page", tags: ["incident"], errorName: "ProviderError" });
    await createFailedTask({
      type: "failed.page",
      tags: ["incident", "billing"],
      errorName: "OtherError",
    });
    const args = [
      "failures",
      "--type",
      "failed.page",
      "--tag",
      "incident",
      "--tag",
      "billing",
      "--error-name",
      "ProviderError",
      "--finished-after",
      lower,
      "--finished-before",
      new Date(Date.now() + 1000).toISOString(),
      "--limit",
      "1",
      "--json",
    ];
    const firstResult = await runAdmin(args);
    expect({ code: firstResult.code, stderr: firstResult.stderr }).toEqual({ code: 0, stderr: "" });
    const page = JSON.parse(firstResult.stdout);
    expect(page.items.map((item: { taskId: string }) => item.taskId)).toEqual([second]);
    const next = await runAdmin([...args, "--cursor", JSON.stringify(page.nextCursor)]);
    expect({ code: next.code, stderr: next.stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(next.stdout)).toMatchObject({ items: [{ taskId: first }], nextCursor: null });
  });

  it.each([
    ["tasks", "--cursor", "null"],
    ["tasks", "--cursor", '{"createdAt":"date","taskId":"id"}'],
    ["failures", "--cursor", "[]"],
    ["tasks", "--created-after", "yesterday"],
    ["tasks", "--created-after", "2026-09-07T12:00:00"],
    [
      "failures",
      "--finished-after",
      "2026-09-08T00:00:00Z",
      "--finished-before",
      "2026-09-07T00:00:00Z",
    ],
    ["tasks", "--limit", "1001"],
    ["redrive", "unused", "--dry-run"],
    ["redrive-many", "--state", "failed"],
    ["tasks", "unexpected"],
  ])("rejects malformed or inapplicable options: %j", async (...args) => {
    expect((await runAdmin(args)).code).toBe(64);
  });

  // The SQL functions cast the cursor task id to uuid, and the cast error quotes the value.
  it.each([
    ["tasks", { createdAt: "2026-09-07 12:00:00+00", signature: "0123456789abcdef" }],
    ["failures", { finishedAt: "2026-09-07T12:00:00.000000Z" }],
  ])("refuses a %s cursor whose task id is not a UUID before the query", async (command, rest) => {
    const marker = "postgres://u:PW-MARKER-5120@marker-host/x";
    const result = await runAdmin([
      command,
      "--cursor",
      JSON.stringify({ ...rest, taskId: marker }),
    ]);
    expect(result.code).toBe(64);
    expect(result.stderr).toBe(
      'Error: --cursor must be the "nextCursor" object that an earlier page printed\n',
    );
  });
});

/** Run `workhorse admin` with the session setting `DateStyle=<dateStyle>`. */
function runAdminInDateStyle(dateStyle: string, args: readonly string[]) {
  const url = new URL(databaseUrl);
  url.searchParams.set("options", `-c DateStyle=${dateStyle} -c TimeZone=UTC`);
  return runCli(["admin", ...args, "--database-url", url.href]);
}

/**
 * Two failed tasks, two human waits, two signal waits, and a canceled task, so that each first
 * page has a cursor. Give back the id of the canceled task, for the timeline.
 *
 * The timeline of the canceled task holds two events and no attempt. The library cannot read an
 * attempt row under a DateStyle that is not ISO, because node-postgres reads only the ISO form.
 * This is also true on main, and it is not a fault of the cursor.
 */
async function createPages(): Promise<string> {
  await createFailedTask({ type: "datestyle.page" });
  await createFailedTask({ type: "datestyle.page" });
  for (const [mode, worker] of [
    ["human", "datestyle-human-1"],
    ["human", "datestyle-human-2"],
    ["signal", "datestyle-signal-1"],
    ["signal", "datestyle-signal-2"],
  ] as const) {
    await queue.enqueue(`datestyle.${mode}`, {});
    const task = await queue.claim(worker, { leaseMs: 10_000 });
    if (mode === "human") await queue.waitForHuman(task!, worker, "approval", {});
    else await queue.waitForSignal(task!, worker, "answer");
  }
  const canceled = await queue.enqueue("datestyle.timeline", {});
  await queue.cancel(canceled);
  return canceled;
}

/** Each command with a cursor: its arguments, its cursor option, and where the page has it. */
function cursorCommands(
  timelineTask: string,
): [string, string[], string, (page: never) => unknown][] {
  type Page = { nextCursor: unknown };
  type Waits = { human: Page; signal: Page };
  return [
    ["tasks", ["tasks", "--type", "datestyle.page"], "--cursor", (page: Page) => page.nextCursor],
    ["timeline", ["timeline", timelineTask], "--cursor", (page: Page) => page.nextCursor],
    [
      "failures",
      ["failures", "--type", "datestyle.page"],
      "--cursor",
      (page: Page) => page.nextCursor,
    ],
    [
      "redrive-many",
      ["redrive-many", "--dry-run", "--reason", "review", "--type", "datestyle.page"],
      "--cursor",
      (page: Page) => page.nextCursor,
    ],
    ["human", ["external-waits"], "--human-cursor", (page: Waits) => page.human.nextCursor],
    ["signal", ["external-waits"], "--signal-cursor", (page: Waits) => page.signal.nextCursor],
  ];
}

/**
 * PostgreSQL prints a time in the form of the `DateStyle` of the session, and a cursor holds that
 * form. The CLI does not check the form of a time field. Before the query of the command, the CLI
 * casts the time field in a separate query. If that cast fails, the CLI prints a fixed sentence
 * and not the server text, because the server text quotes the value.
 */
describe("admin CLI cursors under each DateStyle", () => {
  // The tasks and external wait cursors hold the time in the form of the DateStyle, for example
  // `07/12/2026 20:23:51.123456 UTC` for SQL. The dead-letter cursors use `to_char`.
  it.each([
    ["SQL,DMY", /^\d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}(?:\.\d+)? UTC$/],
    ["German,DMY", /^\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}:\d{2}(?:\.\d+)? UTC$/],
    ["Postgres,MDY", /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? \d{4} UTC$/],
    ["ISO,MDY", /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?\+00$/],
  ])("continues each cursor that the CLI printed under DateStyle %s", async (dateStyle, form) => {
    const timelineTask = await createPages();
    for (const [name, args, flag, cursorOf] of cursorCommands(timelineTask)) {
      const first = await runAdminInDateStyle(dateStyle, [...args, "--limit", "1", "--json"]);
      expect({ name, code: first.code, stderr: first.stderr }).toEqual({
        name,
        code: 0,
        stderr: "",
      });
      const cursor = cursorOf(JSON.parse(first.stdout) as never) as Record<string, string>;
      expect({ name, cursor }).toEqual({ name, cursor: expect.any(Object) });
      const next = await runAdminInDateStyle(dateStyle, [
        ...args,
        "--limit",
        "1",
        "--json",
        flag,
        JSON.stringify(cursor),
      ]);
      expect({ name, code: next.code, stderr: next.stderr }).toEqual({
        name,
        code: 0,
        stderr: "",
      });
    }
    const tasks = await runAdminInDateStyle(dateStyle, [
      "tasks",
      "--type",
      "datestyle.page",
      "--limit",
      "1",
      "--json",
    ]);
    expect(JSON.parse(tasks.stdout).nextCursor.createdAt).toMatch(form);
  });

  // A canceled task records the time of the cancel request in its error. If that text is not a
  // time, the query of the page fails. The error comes from a row, not from the cursor, so the CLI
  // gives the error of the row with exit code 1, as it does with no cursor check.
  it("gives the error of a data row, not the cursor sentence, for a valid cursor", async () => {
    const canceled = await queue.enqueue("cursor.row", {});
    await queue.cancel(canceled);
    await queue.enqueue("cursor.row", {});
    await queue.enqueue("cursor.row", {});
    const args = ["tasks", "--type", "cursor.row", "--limit", "1", "--json"];
    const first = await runAdmin(args);
    expect({ code: first.code, stderr: first.stderr }).toEqual({ code: 0, stderr: "" });
    const cursor = JSON.stringify(JSON.parse(first.stdout).nextCursor);
    await pool.query(
      `UPDATE workhorse.task_outcome
          SET error = jsonb_set(error, '{requested_at}', to_jsonb('ROW_DATA_MARKER'::text))
        WHERE task_id = $1`,
      [canceled],
    );
    const result = await runAdmin([...args, "--cursor", cursor]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(
      'invalid input syntax for type timestamp with time zone: "ROW_DATA_MARKER"',
    );
    expect(result.stderr).not.toContain("nextCursor");
  });

  // PostgreSQL refuses a connection with SQLSTATE 22023 when the URL sets a DateStyle that it does
  // not know. That error comes from the connection attempt, not from the cursor.
  it("gives the connection sentence for a class 22 refusal at startup with a valid cursor", async () => {
    await queue.enqueue("cursor.startup", {});
    await queue.enqueue("cursor.startup", {});
    const args = ["tasks", "--type", "cursor.startup", "--limit", "1", "--json"];
    const first = await runAdmin(args);
    expect({ code: first.code, stderr: first.stderr }).toEqual({ code: 0, stderr: "" });
    const cursor = JSON.stringify(JSON.parse(first.stdout).nextCursor);
    const url = new URL(databaseUrl);
    url.searchParams.set("options", "-c DateStyle=NOT_A_DATE_STYLE");
    for (const extra of [[], ["--cursor", cursor]]) {
      const result = await runCli(["admin", ...args, ...extra, "--database-url", url.href]);
      expect({ extra, result }).toEqual({
        extra,
        result: {
          code: 1,
          stdout: "",
          stderr:
            "Error: PostgreSQL refused the connection. The database URL came from the --database-url option.\n",
        },
      });
    }
  });

  it("gives the fixed sentence and no server text for a time field that is not a time", async () => {
    const marker = "postgres://u:PW-MARKER-5121@marker-host/x";
    const timelineTask = await createPages();
    for (const [name, args, flag, cursorOf] of cursorCommands(timelineTask)) {
      const first = await runAdmin([...args, "--limit", "1", "--json"]);
      expect({ name, code: first.code }).toEqual({ name, code: 0 });
      const cursor = cursorOf(JSON.parse(first.stdout) as never) as Record<string, string>;
      const field = Object.keys(cursor).find((key) => key.endsWith("At"))!;
      const result = await runAdmin([
        ...args,
        "--limit",
        "1",
        flag,
        JSON.stringify({ ...cursor, [field]: marker }),
      ]);
      expect({ name, result }).toEqual({
        name,
        result: {
          code: 64,
          stdout: "",
          stderr: `Error: ${flag} must be the "nextCursor" object that an earlier page printed\n`,
        },
      });
    }
  });
});

describe("admin CLI bulk recovery", () => {
  it("names the source of a task type refusal without a stack or database text", async () => {
    const source = await createFailedTask({ type: "legacy" });
    await pool.query(
      "UPDATE workhorse.task SET task_type = repeat('x', 254) || '界' WHERE id = $1",
      [source],
    );
    const result = await runAdmin(["redrive-many", "--dry-run", "--reason", "repair"]);
    expect(result.code).toBe(1);
    expect(result.stderr).toBe(
      `Refused: Cannot redrive task ${source}: its task type exceeds 256 UTF-8 bytes.\n`,
    );
    const next = await createFailedTask({ type: "valid" });
    const position = await pool.query<{ finishedAt: string; taskId: string }>(
      `SELECT cursor_finished_at AS "finishedAt", task_id AS "taskId"
         FROM workhorse.list_dead_letters_v1() WHERE task_id = $1`,
      [source],
    );
    const preview = await runAdmin([
      "redrive-many",
      "--dry-run",
      "--reason",
      "repair",
      "--json",
      "--cursor",
      JSON.stringify(position.rows[0]),
    ]);
    expect(preview.code).toBe(0);
    expect(JSON.parse(preview.stdout).results).toEqual([
      expect.objectContaining({ sourceTaskId: next, status: "eligible" }),
    ]);
  });

  it("previews without writes, executes oldest-first, replays, and continues", async () => {
    const first = await createFailedTask({
      type: "bulk.recover",
      tags: ["incident"],
      errorName: "ProviderError",
    });
    const second = await createFailedTask({
      type: "bulk.recover",
      tags: ["incident"],
      errorName: "ProviderError",
    });
    const excluded = await createFailedTask({ type: "bulk.recover", errorName: "OtherError" });
    const args = [
      "redrive-many",
      "--queue",
      "default",
      "--type",
      "bulk.recover",
      "--tag",
      "incident",
      "--error-name",
      "ProviderError",
      "--limit",
      "1",
      "--reason",
      "provider restored",
      "--request-id",
      "bulk-cli-recovery",
      "--json",
    ];
    const before = await admin.getTaskTimeline(first);
    const preview = await runAdmin([...args, "--dry-run"]);
    expect({ code: preview.code, stderr: preview.stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(preview.stdout)).toMatchObject({
      results: [{ sourceTaskId: first, targetTaskId: null, status: "eligible" }],
    });
    expect((await admin.getRedriveLineage(first)).records).toEqual([]);
    expect(await admin.getTaskTimeline(first)).toEqual(before);
    const execute = [...args, "--env", databaseName, "--yes"];
    const result = await runAdmin(execute);
    expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
    const page = JSON.parse(result.stdout);
    expect(page.results).toEqual([
      expect.objectContaining({ sourceTaskId: first, status: "redriven" }),
    ]);
    expect((await admin.getTask(page.results[0].targetTaskId))?.state).toBe("ready");
    const replay = await runAdmin(execute);
    expect({ code: replay.code, stderr: replay.stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(replay.stdout).results).toEqual([
      expect.objectContaining({ targetTaskId: page.results[0].targetTaskId, status: "replayed" }),
    ]);
    const next = await runAdmin([...execute, "--cursor", JSON.stringify(page.nextCursor)]);
    expect({ code: next.code, stderr: next.stderr }).toEqual({ code: 0, stderr: "" });
    expect(JSON.parse(next.stdout)).toMatchObject({
      results: [{ sourceTaskId: second, status: "redriven" }],
      nextCursor: null,
    });
    expect((await admin.getRedriveLineage(excluded)).records).toEqual([]);
    expect((await admin.getTask(first))?.state).toBe("failed");
    const changed = await runAdmin(
      execute.map((arg) => (arg === "provider restored" ? "changed reason" : arg)),
    );
    expect(changed.code).toBe(1);
    expect((await admin.getRedriveLineage(first)).records).toHaveLength(1);
  });

  it("requires a replay identity, environment, and confirmation before bulk writes", async () => {
    const taskId = await createFailedTask({ type: "guarded.bulk" });
    const args = ["redrive-many", "--reason", "recovery"];
    expect((await runAdmin([...args, "--env", databaseName, "--yes"])).code).toBe(64);
    expect((await runAdmin([...args, "--request-id", "bulk-guard", "--yes"])).code).toBe(64);
    expect(
      (await runAdmin([...args, "--request-id", "bulk-guard", "--env", databaseName])).code,
    ).toBe(64);
    expect(
      (await runAdmin([...args, "--request-id", "bulk-guard", "--env", "wrong-database", "--yes"]))
        .code,
    ).toBe(1);
    expect((await admin.getRedriveLineage(taskId)).records).toEqual([]);
  });
});

describe("admin CLI external-wait delivery", () => {
  it("completes a human decision from a JSON file", async () => {
    const taskId = await queue.enqueue("file.decision", {});
    const task = await queue.claim("file-worker", { leaseMs: 30_000 });
    await queue.waitForHuman(task!, "file-worker", "approval", {});
    const directory = await mkdtemp(path.join(tmpdir(), "workhorse-cli-decision-"));
    const file = path.join(directory, "answer.json");
    try {
      await writeFile(file, '{"approved":true,"comment":"reviewed"}');
      const result = await runAdmin([
        "complete-human",
        taskId,
        "--name",
        "approval",
        "--payload-file",
        file,
        "--request-id",
        "file-answer",
        "--env",
        databaseName,
        "--yes",
        "--json",
      ]);
      expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
      expect(JSON.parse(result.stdout)).toMatchObject({
        status: "completed",
        payload: { approved: true, comment: "reviewed" },
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it.each(["signal", "complete-human"] as const)(
    "delivers and replays %s with attribution",
    async (command) => {
      const taskId = await queue.enqueue("await.delivery", {});
      const task = await queue.claim("delivery-worker", { leaseMs: 30_000 });
      if (command === "signal") await queue.waitForSignal(task!, "delivery-worker", "answer");
      else await queue.waitForHuman(task!, "delivery-worker", "answer", { prompt: "Approve?" });
      const args = [
        command,
        taskId,
        "--name",
        "answer",
        "--payload-json",
        "false",
        "--request-id",
        "delivery-request",
        "--actor",
        "oncall",
        "--env",
        databaseName,
        "--yes",
        "--json",
      ];
      const result = await runAdmin(args);
      expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
      expect(JSON.parse(result.stdout)).toMatchObject({
        taskId,
        name: "answer",
        payload: false,
        status: command === "signal" ? "delivered" : "completed",
        [command === "signal" ? "deliveredBy" : "completedBy"]: "oncall",
      });
      const replay = await runAdmin(args);
      expect({ code: replay.code, stderr: replay.stderr }).toEqual({ code: 0, stderr: "" });
      expect(JSON.parse(replay.stdout)).toMatchObject({ status: "duplicate", payload: false });
      const conflict = await runAdmin(args.map((arg) => (arg === "false" ? "true" : arg)));
      expect(conflict.code).toBe(1);
      const different = await runAdmin(
        args.map((arg) => (arg === "delivery-request" ? "another-request" : arg)),
      );
      expect(different.code).toBe(1);
      const resumed = await queue.claim("resumed-worker");
      expect(resumed?.id).toBe(taskId);
      const answer =
        command === "signal"
          ? await queue.waitForSignal(resumed!, "resumed-worker", "answer")
          : await queue.waitForHuman(resumed!, "resumed-worker", "answer", { prompt: "Approve?" });
      expect(answer).toEqual({
        status: command === "signal" ? "delivered" : "completed",
        payload: false,
      });
    },
  );

  it.each(["signal", "complete-human"])(
    "refuses invalid %s delivery without changing the wait",
    async (command) => {
      const taskId = await queue.enqueue("guard.delivery", {});
      const task = await queue.claim("guard-worker", { leaseMs: 30_000 });
      if (command === "signal") await queue.waitForSignal(task!, "guard-worker", "answer");
      else await queue.waitForHuman(task!, "guard-worker", "answer", {});
      const base = [
        command,
        taskId,
        "--name",
        "answer",
        "--payload-json",
        "null",
        "--request-id",
        "guard-request",
      ];
      expect((await runAdmin([...base, "--yes"])).code).toBe(64);
      expect((await runAdmin([...base, "--env", "wrong", "--yes"])).code).toBe(1);
      expect((await runAdmin([...base, "--env", databaseName])).code).toBe(64);
      expect(
        (
          await runAdmin([
            ...base.map((arg) => (arg === "null" ? "invalid json" : arg)),
            "--env",
            databaseName,
            "--yes",
          ])
        ).code,
      ).toBe(64);
      expect(
        (await runAdmin([...base, "--payload-file", "unused", "--env", databaseName, "--yes"]))
          .code,
      ).toBe(64);
      const pending =
        command === "signal" ? await admin.listSignalWaits() : await admin.listHumanWaits();
      expect(pending.items.map((wait) => wait.taskId)).toEqual([taskId]);
      const missing = await runAdmin([
        ...base.map((arg) => (arg === taskId ? "00000000-0000-0000-0000-000000000000" : arg)),
        "--env",
        databaseName,
        "--yes",
        "--json",
      ]);
      expect(missing.code).toBe(1);
      expect(JSON.parse(missing.stdout).status).toBe("not_found");
    },
  );
});

const groupMember = (payload: number) => ({
  type: "cli.group.member",
  payload,
  options: { queue: "cli-group-members", maxAttempts: 1 },
});
const groupCallbacks = {
  onFinish: {
    type: "cli.group.finished",
    payload: {},
    options: { queue: "cli-group-callbacks" },
  },
  onFailure: { type: "cli.group.failed", payload: {}, options: { queue: "cli-group-callbacks" } },
};

describe("admin CLI task groups", () => {
  it("lists task groups newest first, in one state, one page at a time", async () => {
    const finished = (await queue.taskGroup({}, () => {})).group;
    const sealed = (
      await queue.taskGroup({}, (group) => group.add([groupMember(1), groupMember(2)]))
    ).group;
    const open = await queue.createTaskGroup();
    await queue.addToTaskGroup(open.id, [groupMember(3)]);

    const all = await runAdmin(["task-groups", "--json"]);
    expect(all.code).toBe(0);
    const page = JSON.parse(all.stdout) as {
      state: string;
      hasMore: boolean;
      groups: Array<{ id: string; state: string; counts: { total: number; pending: number } }>;
    };
    expect(page).toMatchObject({ state: "all", page: 1, pageSize: 50, hasMore: false });
    expect(page.groups.map((group) => group.id)).toEqual([open.id, sealed.id, finished.id]);
    expect(page.groups[1]).toMatchObject({ state: "sealed", counts: { total: 2, pending: 2 } });

    const openOnly = JSON.parse(
      (await runAdmin(["task-groups", "--state", "open", "--json"])).stdout,
    );
    expect(openOnly.groups.map((group: { id: string }) => group.id)).toEqual([open.id]);

    const first = JSON.parse((await runAdmin(["task-groups", "--limit", "2", "--json"])).stdout);
    expect(first).toMatchObject({ pageSize: 2, hasMore: true });
    const second = JSON.parse(
      (await runAdmin(["task-groups", "--limit", "2", "--page", "2", "--json"])).stdout,
    );
    expect(second).toMatchObject({ page: 2, hasMore: false });
    expect(second.groups.map((group: { id: string }) => group.id)).toEqual([finished.id]);

    const human = await runAdmin(["task-groups", "--limit", "2"]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("DONE");
    expect(human.stdout).toMatch(new RegExp(`${sealed.id}\\s+-\\s+sealed`));
    expect(human.stdout).toContain("Next page: pass --page 2");
  });

  it("searches task groups by name or ID and shows the name", async () => {
    const nightly = await queue.createTaskGroup({ name: "Nightly import" });
    const other = await queue.createTaskGroup({ name: "Weekly report" });

    const found = JSON.parse(
      (await runAdmin(["task-groups", "--search", " NIGHTLY* ", "--json"])).stdout,
    );
    expect(found).toMatchObject({ search: "NIGHTLY*" });
    expect(found.groups).toEqual([
      expect.objectContaining({ id: nightly.id, name: "Nightly import" }),
    ]);
    const byId = JSON.parse(
      (await runAdmin(["task-groups", "--search", other.id.slice(-12), "--json"])).stdout,
    );
    expect(byId.groups.map((group: { id: string }) => group.id)).toEqual([other.id]);

    const human = await runAdmin(["task-groups", "--search", "weekly"]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("NAME");
    expect(human.stdout).toMatch(new RegExp(`${other.id}\\s+Weekly report\\s+open`));
    const detail = await runAdmin(["task-group", other.id]);
    expect(detail.stdout).toMatch(/name\s+Weekly report/);
  });

  // Each CLI start loads TypeScript in a new process and can take seconds on a loaded host, so each
  // rejected option starts the CLI in its own test.
  it.each([
    ["--state", "open,sealed"],
    ["--state", "ready"],
    ["--page", "0"],
    ["--page", "1001"],
    ["--limit", "101"],
    ["--after", "1"],
    ["--search", "x".repeat(201)],
  ])("rejects a task-groups option: %s %s", async (...args) => {
    expect((await runAdmin(["task-groups", ...args])).code).toBe(64);
  });

  it("shows one task group with its counts, member tasks, and newest events", async () => {
    const { group } = await queue.taskGroup(groupCallbacks, (builder) =>
      builder.add([groupMember(1), groupMember(2), groupMember(3)]),
    );
    const [claimed] = await queue.claimMany("cli-group-worker", 1, { queue: "cli-group-members" });
    expect(await queue.complete(claimed!, "cli-group-worker", null)).toBe(true);

    const detail = await runAdmin(["task-group", group.id, "--limit", "2", "--json"]);
    expect(detail.code).toBe(0);
    const parsed = JSON.parse(detail.stdout) as {
      group: { id: string; state: string; counts: Record<string, number> };
      members: Array<{ position: number; outcome: string | null }>;
      nextAfter: number | null;
      events: Array<{ type: string }>;
      eventsTruncated: boolean;
    };
    expect(parsed.group).toMatchObject({
      id: group.id,
      state: "sealed",
      counts: { total: 3, succeeded: 1, failed: 0, canceled: 0, pending: 2 },
    });
    expect(parsed.members.map((entry) => entry.position)).toEqual([1, 2]);
    expect(parsed.nextAfter).toBe(2);
    expect(parsed.events.map((event) => event.type)).toEqual(["sealed", "created"]);
    expect(parsed.eventsTruncated).toBe(false);

    const next = JSON.parse(
      (await runAdmin(["task-group", group.id, "--after", "2", "--json"])).stdout,
    );
    expect(next.members.map((entry: { position: number }) => entry.position)).toEqual([3]);
    expect(next.nextAfter).toBeNull();
    const exact = JSON.parse(
      (await runAdmin(["task-group", group.id, "--limit", "3", "--json"])).stdout,
    );
    expect(exact.members).toHaveLength(3);
    expect(exact.nextAfter).toBeNull();

    const human = await runAdmin(["task-group", group.id, "--limit", "2"]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("total 3, succeeded 1, failed 0, canceled 0, pending 2");
    expect(human.stdout).toContain("POSITION");
    expect(human.stdout).toContain("Next member page: pass --after 2");

    const missing = await runAdmin(["task-group", "00000000-0000-0000-0000-000000000000"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("not found");
  });

  it("rejects a task-group identity that is not a UUID", async () => {
    expect((await runAdmin(["task-group", "not-a-group"])).code).toBe(64);
  });

  it.each([
    ["--after", "-1"],
    ["--after", "2147483648"],
    ["--limit", "1001"],
    ["--page", "2"],
  ])("rejects a task-group option: %s %s", async (...args) => {
    const { group } = await queue.taskGroup(groupCallbacks, (builder) =>
      builder.add([groupMember(1)]),
    );
    expect((await runAdmin(["task-group", group.id, ...args])).code).toBe(64);
  });

  it("cancels a task group with an actor and a required reason", async () => {
    const { group } = await queue.taskGroup(groupCallbacks, (builder) =>
      builder.add([groupMember(1), groupMember(2)]),
    );
    const guarded = ["cancel-task-group", group.id];
    expect((await runAdmin([...guarded, "--env", databaseName, "--yes"])).code).toBe(64);
    expect((await runAdmin([...guarded, "--reason", "stuck import", "--yes"])).code).toBe(64);
    expect(
      (await runAdmin([...guarded, "--reason", "stuck import", "--env", databaseName])).code,
    ).toBe(64);
    expect(
      (
        await runAdmin([
          ...guarded,
          "--reason",
          "stuck import",
          "--env",
          "workhorse_production",
          "--yes",
        ])
      ).code,
    ).toBe(1);
    await expect(admin.getTaskGroup(group.id)).resolves.toMatchObject({ canceledAt: null });

    const canceled = await runAdmin([
      ...guarded,
      "--actor",
      "oncall@example.com",
      "--reason",
      "stuck import",
      "--env",
      databaseName,
      "--yes",
      "--json",
    ]);
    expect(canceled.code).toBe(0);
    const result = JSON.parse(canceled.stdout) as {
      status: string;
      group: { state: string; result: string; callbacks: Array<{ taskId: string | null }> };
    };
    expect(result).toMatchObject({
      status: "canceled",
      group: {
        state: "finished",
        result: "failed",
        counts: { total: 2, canceled: 2, pending: 0 },
        canceledBy: "oncall@example.com",
        cancelReason: "stuck import",
      },
    });
    expect(result.group.callbacks.every((callback) => callback.taskId !== null)).toBe(true);
    const events = await admin.listTaskGroupEvents(group.id);
    expect(events.find((event) => event.type === "canceled")?.details).toMatchObject({
      requested_by: "oncall@example.com",
      request_reason: "stuck import",
      members: 2,
    });

    const again = await runAdmin([
      ...guarded,
      "--reason",
      "stuck import",
      "--env",
      databaseName,
      "--yes",
      "--json",
    ]);
    expect(again.code).toBe(1);
    expect(JSON.parse(again.stdout)).toMatchObject({ status: "already_finished" });

    const missing = await runAdmin([
      "cancel-task-group",
      "00000000-0000-0000-0000-000000000000",
      "--reason",
      "stuck import",
      "--env",
      databaseName,
      "--yes",
    ]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("not found");
  });

  it("leaves a canceled group sealed until its active member task stops", async () => {
    const { group } = await queue.taskGroup(groupCallbacks, (builder) =>
      builder.add([groupMember(1), groupMember(2)]),
    );
    const [active] = await queue.claimMany("cli-group-worker", 1, { queue: "cli-group-members" });
    const cancel = ["cancel-task-group", group.id, "--reason", "stuck import"];
    const guarded = [...cancel, "--env", databaseName, "--yes"];
    const result = await runAdmin(guarded);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("1 active member task(s) must stop before it finishes");
    await expect(admin.getTaskGroup(group.id)).resolves.toMatchObject({
      state: "sealed",
      counts: { canceled: 1, pending: 1 },
    });

    // A cancel of a sealed group that an earlier cancel canceled runs again and writes its event.
    const again = await runAdmin([...guarded, "--json"]);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({ status: "canceled" });

    // After the active member stops, the group is finished and has a cancel time. A cancel then
    // changes nothing, so the snapshot cancel time does not make it a success.
    expect(await queue.acknowledgeCancel(active!, "cli-group-worker")).toBe(true);
    await expect(admin.getTaskGroup(group.id)).resolves.toMatchObject({ state: "finished" });
    const finished = await runAdmin([...guarded, "--json"]);
    expect(finished.code).toBe(1);
    expect(JSON.parse(finished.stdout)).toMatchObject({
      status: "already_finished",
      group: { state: "finished", canceledBy: "workhorse-admin" },
    });
  });
});
