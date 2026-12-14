import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Admin, Queue, Worker } from "../../core/src/index.js";
import { databaseName, localDatabaseUrl } from "../../core/src/local-database.js";
import {
  PROTOCOL_VERSION,
  WORKHORSE_SCHEMA_VERSION,
} from "../../core/src/queue/sql-catalogue.generated.js";
import { createDatabaseTestHarness } from "../../core/test/support/db.js";
import { createTaskInspector, type InspectionProfile } from "../src/index.js";
import { pageCandidates } from "../src/page.js";

const cluster = new Pool({ connectionString: localDatabaseUrl("test"), max: 1 });
const { rows } = await cluster.query<{ allowed: boolean; rolsuper: boolean; maintain: boolean }>(
  `SELECT rolsuper OR rolcreaterole AS allowed, rolsuper,
          current_setting('server_version_num')::int >= 170000 AS maintain
     FROM pg_roles WHERE rolname = current_user`,
);
const canCreateRoles = rows[0]?.allowed;
if (!canCreateRoles && process.env.CI) throw new Error("DevTools tests require CREATEROLE in CI");
afterAll(() => cluster.end());

describe.skipIf(!canCreateRoles)("local DevTools task inspection", () => {
  const harness = createDatabaseTestHarness(import.meta.url);
  const { pool } = harness;
  const database = databaseName(harness.databaseUrl);
  const queue = new Queue(pool);
  const user = `devtools_${randomBytes(8).toString("hex")}`;
  const password = randomUUID();
  const developmentId = randomUUID();
  const scope = { workspace: "local", application: "shop", queues: ["orders", "receipts"] };
  const other = { ...scope, application: "billing", queues: ["charges"] };
  const inspectors: ReturnType<typeof createTaskInspector>[] = [];
  let profile: InspectionProfile;

  function open(overrides: Partial<InspectionProfile> = {}) {
    const inspector = createTaskInspector({ ...profile, ...overrides });
    inspectors.push(inspector);
    return inspector;
  }

  async function owners(scopes: (typeof scope)[]) {
    await pool.query(
      `ALTER DATABASE "${database}" SET workhorse.devtools_owners = '${JSON.stringify(scopes)}'`,
    );
  }

  beforeAll(async () => {
    await harness.setup();
    const result = await pool.query<{ oid: number; address: string; server_port: number }>(
      "SELECT oid, host(inet_server_addr()) AS address, inet_server_port() AS server_port FROM pg_database WHERE datname = current_database()",
    );
    const { oid, address, server_port } = result.rows[0]!;
    const port = Number(new URL(harness.databaseUrl).port || 5432);
    profile = {
      ...scope,
      database,
      user,
      password,
      developmentId,
      oid,
      container:
        address === "127.0.0.1" || address === "::1" ? undefined : { address, port: server_port },
      host: "127.0.0.1",
      port,
    };
    await pool.query(`CREATE ROLE ${user} LOGIN PASSWORD '${password}'`);
    await pool.query(`GRANT USAGE ON SCHEMA workhorse TO ${user}`);
    await pool.query(`GRANT SELECT ON ALL TABLES IN SCHEMA workhorse TO ${user}`);
  });

  beforeEach(async () => {
    await harness.reset();
    await pool.query(`ALTER DATABASE "${database}" SET workhorse.devtools_id = '${developmentId}'`);
    await owners([scope, other]);
  });

  afterEach(async () => {
    await Promise.all(inspectors.splice(0).map((inspector) => inspector.close()));
  });

  afterAll(async () => {
    await harness.teardown();
    await cluster.query(`DROP ROLE IF EXISTS ${user}`);
  });

  it("can seek the queue index before it merges pages", async () => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SET LOCAL enable_seqscan = off");
      await client.query("SET LOCAL enable_bitmapscan = off");
      const plan = await client.query<{ "QUERY PLAN": string }>(
        `EXPLAIN (COSTS OFF) ${pageCandidates}`,
        [scope.queues, null, null, 201],
      );
      const lines = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
      expect(lines).toContain("task_query_queue_created_idx");
      expect(lines).toMatch(/Index Cond: .*queue_name/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });

  it("applies the queue scope before pagination and direct reads", async () => {
    const first = await queue.enqueue("order", {}, { queue: "orders" });
    const second = await queue.enqueue("receipt", {}, { queue: "receipts" });
    const hidden = await queue.enqueue("charge", {}, { queue: "charges" });
    const queues = [...scope.queues];
    const reader = open({ queues });
    queues.push("charges");
    const page = await reader.page(undefined, 1);
    expect(page.tasks.map((task) => task.id)).toEqual([second]);
    expect(page.next).toEqual({ id: second, createdAt: page.tasks[0]!.createdAt });
    const older = await reader.page(page.next!, 1);
    expect(older.tasks.map((task) => task.id)).toEqual([first]);
    expect(older.next).toBeNull();
    await expect(reader.task(hidden)).resolves.toBeNull();
    await expect(reader.task(randomUUID())).resolves.toBeNull();
    await expect(open(other).task(first)).resolves.toBeNull();
    await expect(open({ queues: ["charges"] }).page()).rejects.toThrow("cannot read");
  });

  it("only projects metadata for a task with sensitive stored values", async () => {
    const secret = randomUUID();
    const id = await queue.enqueue(
      "order",
      { secret },
      { queue: "orders", tags: [secret], idempotency: { key: secret } },
    );
    const worker = new Worker(queue, { queues: ["orders"] }).handle(
      "order",
      async (_payload, context) => {
        await context.checkpoint("save", () => ({ secret }));
        await context.setProgress({ secret });
        return { secret };
      },
    );
    expect(await worker.runOnce()).toBe(true);
    const reader = open();
    const task = await reader.task(id);
    expect(task).toEqual({
      id,
      queue: "orders",
      type: "order",
      state: "succeeded",
      attempt: 1,
      queueTier: "full",
      recordAttempts: false,
      recordClaims: false,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      finishedAt: expect.any(String),
    });
    await expect(reader.page()).resolves.toEqual({ tasks: [task], next: null });
    expect(JSON.stringify(task)).not.toContain(secret);
  });

  it("reports the current fast queue settings without inferring history", async () => {
    await new Admin(pool).setQueueTier("orders", "fast", {
      actor: "test",
      reason: "fast",
      requestId: randomUUID(),
    });
    const id = await queue.enqueue("order", {}, { queue: "orders" });
    await expect(open().task(id)).resolves.toMatchObject({
      id,
      queueTier: "fast",
      recordClaims: false,
      recordAttempts: false,
    });
  });

  it("rechecks database settings, not cached or role settings", async () => {
    const reader = open();
    await expect(reader.page()).resolves.toEqual({ tasks: [], next: null });
    await pool.query(`ALTER DATABASE "${database}" RESET workhorse.devtools_id`);
    await expect(reader.page()).rejects.toThrow("cannot read");
    await pool.query(`ALTER ROLE ${user} SET workhorse.devtools_id = '${developmentId}'`);
    await expect(open().page()).rejects.toThrow("cannot read");
    await pool.query(`ALTER DATABASE "${database}" SET workhorse.devtools_id = '${randomUUID()}'`);
    await expect(reader.task(randomUUID())).rejects.toThrow("cannot read");
  });

  it("rejects a different database OID and missing or ambiguous queue ownership", async () => {
    await expect(open({ oid: profile.oid + 1 }).page()).rejects.toThrow("cannot read");
    await expect(
      open({ container: { address: "192.168.255.254", port: 1 } }).page(),
    ).rejects.toThrow("cannot read");
    const reader = open();
    await expect(reader.page()).resolves.toMatchObject({ tasks: [] });
    await owners([scope, { ...other, queues: ["orders"] }]);
    await expect(reader.page()).rejects.toThrow("cannot read");
    await owners([other]);
    await expect(reader.page()).rejects.toThrow("cannot read");
  });

  it.skipIf(!rows[0]?.rolsuper)("recovers after PostgreSQL drops an idle connection", async () => {
    const reader = open();
    await reader.page();
    const ended = await pool.query(
      `SELECT pg_terminate_backend(pid, 3000) AS ended FROM pg_stat_activity
        WHERE datname = current_database() AND usename = $1 AND state = 'idle'
          AND application_name = 'workhorse-devtools'`,
      [user],
    );
    expect(ended.rows).toEqual([{ ended: true }]);
    await vi.waitFor(async () => {
      await expect(reader.page()).resolves.toEqual({ tasks: [], next: null });
    });
  });

  it("rejects new table and column write grants on an open reader", async () => {
    const reader = open();
    const privileges = ["DELETE", "UPDATE (payload)"];
    if (rows[0]?.maintain) privileges.push("MAINTAIN");
    for (const privilege of privileges) {
      await expect(reader.page()).resolves.toMatchObject({ tasks: [] });
      await pool.query(`GRANT ${privilege} ON workhorse.task TO ${user}`);
      try {
        await expect(reader.page()).rejects.toThrow("cannot read");
      } finally {
        await pool.query(`REVOKE ${privilege} ON workhorse.task FROM ${user}`);
      }
    }
  });

  it("rejects unsupported or ambiguous schema versions and missing protocol support", async () => {
    const reader = open();
    await pool.query("INSERT INTO workhorse.schema_version(version) VALUES (999)");
    try {
      await expect(reader.page()).rejects.toThrow("cannot read");
    } finally {
      await pool.query("DELETE FROM workhorse.schema_version WHERE version = 999");
    }
    for (const table of ["schema_version", "protocol_version"]) {
      await pool.query(`UPDATE workhorse.${table} SET version = 999`);
      try {
        await expect(reader.page()).rejects.toThrow("cannot read");
      } finally {
        await pool.query(`UPDATE workhorse.${table} SET version = $1`, [
          table === "schema_version" ? WORKHORSE_SCHEMA_VERSION : PROTOCOL_VERSION,
        ]);
      }
    }
  });
});
