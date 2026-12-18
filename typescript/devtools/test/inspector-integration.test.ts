import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Admin, migrateSchema, Queue, Worker } from "../../core/src/index.js";
import { databaseName, localDatabaseUrl } from "../../core/src/local-database.js";
import {
  PROTOCOL_VERSION,
  WORKHORSE_SCHEMA_VERSION,
} from "../../core/src/queue/sql-catalogue.generated.js";
import { createDatabaseTestHarness } from "../../core/test/support/db.js";
import { createRequestAdapter } from "../src/adapter.js";
import {
  createTaskInspector,
  startDevTools,
  type InspectionProfile,
  type Pairing,
} from "../src/index.js";
import { pageCandidates } from "../src/page.js";
import {
  client as httpsClient,
  events,
  extensionOrigin,
  installation,
  localTLS,
  tabOrigin,
} from "./client.js";

const unavailable = (requestId: string) => ({ requestId, state: "unavailable", matches: [] });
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

  describe("Workhorse 1.4.2", () => {
    const release = createDatabaseTestHarness(`${import.meta.url}#139`);
    const name = databaseName(release.databaseUrl);
    const owner = release.pool;

    beforeAll(async () => {
      await release.setup();
      await owner.query("DROP SCHEMA workhorse CASCADE");
      await owner.query(
        await readFile(new URL("../../../sql/releases/0139.sql", import.meta.url), "utf8"),
      );
      await owner.query(`GRANT USAGE ON SCHEMA workhorse TO ${user}`);
      await owner.query(`GRANT SELECT ON ALL TABLES IN SCHEMA workhorse TO ${user}`);
      await owner.query(`ALTER DATABASE "${name}" SET workhorse.devtools_id = '${developmentId}'`);
      await owner.query(
        `ALTER DATABASE "${name}" SET workhorse.devtools_owners = '${JSON.stringify([scope, other])}'`,
      );
    });
    afterAll(release.teardown);

    it("reads scoped tasks and retained history before and after migration", async () => {
      const {
        rows: [identity],
      } = await owner.query<{ oid: number }>(
        "SELECT oid FROM pg_database WHERE datname = current_database()",
      );
      const reader = open({ database: name, oid: identity!.oid });
      await owner.query("SELECT workhorse.set_queue_tier_v1('receipts', 'fast', 'test', 'test')");
      await owner.query("SELECT workhorse.set_queue_history_v1('receipts', true, true)");
      const {
        rows: [tasks],
      } = await owner.query<{ full: string; fast: string; hidden: string }>(`
        SELECT workhorse.enqueue_v1('orders', 'order', '{"private":true}') AS full,
               workhorse.enqueue_v1('receipts', 'receipt', '{}') AS fast,
               workhorse.enqueue_v1('charges', 'charge', '{}') AS hidden`);
      const { full, fast, hidden } = tasks!;
      await owner.query(`SELECT workhorse.fail_v1(task_id, 'private', fence_token, '{"private":true}', 0)
                           FROM workhorse.claim_one_v1('orders', 'private', 30000, false)`);
      await owner.query(`SELECT workhorse.complete_v1(task_id, 'private', fence_token, '{"private":true}')
                           FROM workhorse.claim_one_v1('receipts', 'private', 30000, false)`);
      async function checkReads() {
        const page = await reader.page();
        expect(page.tasks.map(({ id }) => id).toSorted()).toEqual([full, fast].toSorted());
        expect(JSON.stringify(page)).not.toContain("private");
        await expect(reader.task(full)).resolves.toMatchObject({
          queueTier: "full",
          state: "ready",
          attempt: 2,
        });
        await expect(reader.task(fast)).resolves.toMatchObject({
          queueTier: "fast",
          state: "succeeded",
          recordAttempts: true,
          recordClaims: true,
        });
        const attempts = await reader.attempts(full);
        expect(attempts).toMatchObject({
          attempts: [{ attempt: 1, outcome: "retry" }],
        });
        await expect(reader.attempts(fast)).resolves.toMatchObject({
          attempts: [{ attempt: 1, outcome: "succeeded" }],
        });
        const history = await reader.events(full);
        expect(history?.events[0]).toMatchObject({
          type: "retry_scheduled",
          retry: { delayMs: 0, source: "override" },
        });
        await expect(reader.events(fast)).resolves.toMatchObject({ events: [{ type: "claimed" }] });
        expect(JSON.stringify({ attempts, history })).not.toContain("private");
        await expect(reader.task(hidden)).resolves.toBeNull();
        await expect(reader.attempts(hidden)).resolves.toBeNull();
        await expect(reader.events(hidden)).resolves.toBeNull();
      }
      await checkReads();
      async function setProtocol(versions: number[]) {
        await owner.query("DELETE FROM workhorse.protocol_version");
        await owner.query(
          "INSERT INTO workhorse.protocol_version(version) SELECT unnest($1::int[])",
          [versions],
        );
      }
      for (const versions of [[], [4], [6], [5, 6]]) {
        await setProtocol(versions);
        await expect(reader.page()).rejects.toThrow("DevTools cannot read this local database");
      }
      await setProtocol([5]);
      expect((await migrateSchema(owner)).finishedVersion).toBe(WORKHORSE_SCHEMA_VERSION);
      await checkReads();
    });
  });

  it("serves scoped metadata over HTTPS and revokes access if enrollment changes", async () => {
    const visible = await queue.enqueue("order", { hidden: "prohibited" }, { queue: "orders" });
    const hidden = await queue.enqueue("charge", {}, { queue: "charges" });
    const tls = localTLS();
    let code: string | undefined;
    const confirm = vi.fn<(pairing: Pairing) => Promise<boolean>>(
      async (pairing) => pairing.code === code,
    );
    const origins = [tabOrigin, "http://127.0.0.1:3000"];
    const server = await startDevTools({
      ...tls,
      profile,
      extensionOrigin,
      origins,
      port: 0,
      confirm,
    });
    try {
      const post = httpsClient(server.endpoint, tls.certificate);
      const { instance } = server;
      const capabilities = await post("capabilities");
      expect(JSON.parse(capabilities.text)).toEqual({
        ...scope,
        instance,
        origins,
        extensionOrigin,
        disclosure: "metadata",
        streaming: true,
      });
      const denied = { status: 403, text: "" };
      const adapter = httpsClient(server.endpoint, tls.certificate, null);
      expect(
        await adapter(
          "evidence",
          {},
          { authorization: `Workhorse-Adapter ${randomBytes(32).toString("base64url")}` },
        ),
      ).toEqual(denied);
      expect(await post("capabilities", {}, { host: "127.0.0.1:1" })).toEqual(denied);
      expect(await post("capabilities", {}, { origin: tabOrigin })).toEqual(denied);
      expect(await post("capabilities", "a".repeat(4096))).toEqual(denied);
      expect(await post("snapshot", { tabOrigin })).toEqual(denied);
      const key = await installation(instance);
      const challenge = await post("challenge", key.challenge);
      const prompt = JSON.parse(challenge.text);
      code = prompt.code;
      const proof = await key.sign(prompt.nonce);
      const session = await post("session", proof);
      expect(session.status).toBe(200);
      expect(confirm).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ ...scope, instance, origins, extensionOrigin, tabOrigin }),
      );
      expect(await post("session", proof)).toEqual(denied);
      const { token, grantId } = JSON.parse(session.text);
      const headers = { authorization: `Bearer ${token}` };
      expect(
        (await post("requests", { tabOrigin, requestOrigin: tabOrigin }, headers)).status,
      ).toBe(404);
      const snapshot = await post("snapshot", { tabOrigin }, headers);
      expect(JSON.parse(snapshot.text)).toEqual(await open().page());
      expect(snapshot.text).not.toContain("prohibited");
      const task = await post(`tasks/${visible}`, { tabOrigin }, headers);
      expect(JSON.parse(task.text)).toEqual(await open().task(visible));
      const attempts = `tasks/${visible}/attempts`;
      const lifecycle = `tasks/${visible}/events`;
      expect(await post(lifecycle, { tabOrigin })).toEqual(denied);
      expect(await post(lifecycle, { tabOrigin, limit: 100 }, headers)).toEqual(denied);
      expect(JSON.parse((await post(lifecycle, { tabOrigin }, headers)).text)).toEqual({
        taskId: visible,
        readAt: expect.stringMatching(/\.\d{6}Z$/),
        events: [
          {
            type: "enqueued",
            attempt: null,
            occurredAt: expect.stringMatching(/\.\d{6}Z$/),
            retry: null,
          },
        ],
        truncated: false,
      });
      await pool.query(
        `INSERT INTO workhorse.task_event(task_id, event_type, details)
         VALUES ($1, 'retry_scheduled', '{"retry_delay_ms":"private","retry_delay_source":"override"}')`,
        [visible],
      );
      const malformed = await post(lifecycle, { tabOrigin }, headers);
      expect(malformed.status).toBe(200);
      expect(JSON.parse(malformed.text).events[0].retry).toBeNull();
      expect(malformed.text).not.toContain("private");
      expect(await post(attempts, { tabOrigin })).toEqual(denied);
      expect(await post(attempts, { tabOrigin }, { ...headers, origin: tabOrigin })).toEqual(
        denied,
      );
      expect(await post(attempts, { tabOrigin, limit: 100 }, headers)).toEqual(denied);
      expect(JSON.parse((await post(attempts, { tabOrigin }, headers)).text)).toEqual({
        taskId: visible,
        readAt: expect.stringMatching(/\.\d{6}Z$/),
        attempts: [],
        truncated: false,
      });
      for (const id of [hidden, randomUUID()]) {
        expect(await post(`tasks/${id}`, { tabOrigin }, headers)).toEqual({
          status: 404,
          text: "",
        });
        expect(await post(`tasks/${id}/attempts`, { tabOrigin }, headers)).toEqual({
          status: 404,
          text: "",
        });
        expect(await post(`tasks/${id}/events`, { tabOrigin }, headers)).toEqual({
          status: 404,
          text: "",
        });
      }
      const renewal = await post("challenge", { ...key.challenge, grantId });
      const renewed = await post(
        "session",
        await key.sign(JSON.parse(renewal.text).nonce, grantId),
      );
      expect(renewed.status).toBe(200);
      expect(confirm).toHaveBeenCalledOnce();
      expect(await post("snapshot", { tabOrigin }, headers)).toEqual(denied);
      expect(await post(lifecycle, { tabOrigin }, headers)).toEqual(denied);
      const fresh = { authorization: `Bearer ${JSON.parse(renewed.text).token}` };
      expect((await post("snapshot", { tabOrigin }, fresh)).status).toBe(200);
      await owners([other]);
      expect(await post(attempts, { tabOrigin }, fresh)).toEqual(denied);
      await owners([scope, other]);
      expect(await post("snapshot", { tabOrigin }, fresh)).toEqual(denied);
    } finally {
      await server.close();
    }
  });

  it("links reverse commits and drops rolled back requests including replays", async () => {
    const tls = localTLS();
    const adapterKey = randomBytes(32).toString("base64url");
    const server = await startDevTools({
      ...tls,
      profile,
      extensionOrigin,
      adapterKey,
      origins: [tabOrigin],
      port: 0,
      confirm: async () => true,
    });
    try {
      const adapter = createRequestAdapter({
        endpoint: server.endpoint,
        certificate: tls.certificate,
        adapterKey,
        instance: server.instance,
        requestOrigin: tabOrigin,
        application: scope.application,
        workspace: scope.workspace,
      });
      const post = httpsClient(server.endpoint, tls.certificate);
      const key = await installation(server.instance);
      const challenge = JSON.parse((await post("challenge", key.challenge)).text);
      const session = JSON.parse((await post("session", await key.sign(challenge.nonce))).text);
      const headers = { authorization: `Bearer ${session.token}` };
      const requestIds: string[] = [];
      async function begin() {
        const response = await post("requests", { tabOrigin, requestOrigin: tabOrigin }, headers);
        const { requestId } = JSON.parse(response.text);
        requestIds.push(requestId);
        return adapter.forRequest({ headersDistinct: { "x-workhorse-request-id": [requestId] } });
      }
      async function read() {
        const response = await post("links", { tabOrigin, requestIds }, headers);
        return JSON.parse(response.text).requests;
      }
      const first = await begin();
      const second = await begin();
      const options = { queue: "orders", idempotency: { key: randomUUID() } };
      const transaction = await pool.connect();
      try {
        await transaction.query("BEGIN");
        const order = await queue.enqueueWithResult("order", {}, options, transaction);
        const receipt = await queue.enqueueWithResult("receipt", {}, { queue: "receipts" });
        const hidden = await queue.enqueueWithResult("charge", {}, { queue: "charges" });
        expect(await second.committed([receipt, hidden])).toBe(true);
        const pending = { state: "pending", matches: [] };
        const received = { state: "reported", matches: [receipt] };
        expect(await read()).toMatchObject([pending, received]);
        await transaction.query("COMMIT");
        expect(await first.committed([order])).toBe(true);

        const cancelled = await begin();
        await transaction.query("BEGIN");
        const replay = await queue.enqueueWithResult("order", {}, options, transaction);
        const discarded = await queue.enqueueWithResult(
          "discard",
          {},
          { queue: "orders" },
          transaction,
        );
        await transaction.query("ROLLBACK");
        cancelled.discard();
        expect(replay.outcome).toBe("replayed");
        expect(await cancelled.committed([replay, discarded])).toBe(false);
        const retry = await begin();
        const committed = await queue.enqueueWithResult("order", {}, options);
        expect(await retry.committed([committed])).toBe(true);
        expect(await read()).toMatchObject([
          { state: "reported", matches: [order] },
          received,
          pending,
          { state: "reported", matches: [{ taskId: order.taskId, outcome: "replayed" }] },
        ]);
      } finally {
        transaction.release(true);
      }
    } finally {
      await server.close();
    }
  });

  it("links only independently visible enqueue results through the write-only adapter", async () => {
    const tls = localTLS();
    const requestOrigin = "https://api.localhost";
    const adapterKey = randomBytes(32).toString("base64url");
    const server = await startDevTools({
      ...tls,
      profile,
      extensionOrigin,
      adapterKey,
      origins: [tabOrigin, requestOrigin],
      port: 0,
      confirm: async (pairing) => pairing.requestLinks === true,
    });
    const post = httpsClient(server.endpoint, tls.certificate);
    const adapter = httpsClient(server.endpoint, tls.certificate, null);
    const credentials = { authorization: `Workhorse-Adapter ${adapterKey}` };
    const { instance } = server;
    const deny = { status: 403, text: "" };
    const accepted = { status: 204, text: "" };
    async function pair(key: Awaited<ReturnType<typeof installation>>, grantId?: string) {
      const prompt = JSON.parse((await post("challenge", { ...key.challenge, grantId })).text);
      const session = JSON.parse(
        (await post("session", await key.sign(prompt.nonce, grantId))).text,
      );
      return {
        headers: { authorization: `Bearer ${session.token}` },
        grantId: session.grantId as string,
      };
    }
    try {
      expect(JSON.parse((await post("capabilities")).text)).toEqual({
        ...scope,
        instance,
        extensionOrigin,
        origins: [tabOrigin, requestOrigin],
        disclosure: "metadata",
        streaming: true,
        requestLinks: true,
      });
      const key = await installation(instance);
      const initial = await pair(key);
      let headers = initial.headers;
      const issue = async () => {
        const response = await post("requests", { tabOrigin, requestOrigin }, headers);
        expect(response.status).toBe(200);
        return JSON.parse(response.text).requestId as string;
      };
      const links = async (requestIds: string[], auth = headers) => {
        const response = await post("links", { tabOrigin, requestIds }, auth);
        expect(response.status).toBe(200);
        return JSON.parse(response.text).requests;
      };
      const report = (requestId: string, ...results: { taskId: string; outcome: string }[]) => ({
        instance,
        workspace: scope.workspace,
        application: scope.application,
        requestId,
        requestOrigin,
        committed: true,
        limited: false,
        results: results.map(({ taskId, outcome }, ordinal) => ({ taskId, outcome, ordinal })),
      });

      const first = await issue();
      const second = await issue();
      const rolledBack = await issue();
      const replay = await issue();
      const ids = [first, second, rolledBack, replay];
      const options = { queue: "orders", idempotency: { key: randomUUID() } };
      const order = { hidden: "prohibited" };
      const transaction = await pool.connect();
      try {
        await transaction.query("BEGIN");
        const pending = await queue.enqueueWithResult("order", order, options, transaction);
        const visible = await queue.enqueueWithResult("receipt", {}, { queue: "receipts" });
        const hidden = await queue.enqueueWithResult("charge", {}, { queue: "charges" });
        const data = report(second.toUpperCase(), visible, hidden);
        expect(await post("evidence", data, credentials)).toEqual(deny);
        expect(await adapter("evidence", data, headers)).toEqual(deny);
        expect(await adapter("evidence", data)).toEqual(deny);
        expect(await adapter("evidence", data, { ...credentials, host: "127.0.0.1:1" })).toEqual(
          deny,
        );
        expect(await adapter("snapshot", { tabOrigin }, credentials)).toEqual(deny);
        expect(await post("links", { tabOrigin, requestIds: ids }, credentials)).toEqual(deny);
        expect(
          await post("requests", { tabOrigin, requestOrigin: "https://other.localhost" }, headers),
        ).toEqual(deny);
        for (const change of [
          { instance: randomUUID() },
          { workspace: "other" },
          { application: "other" },
          { payload: order },
          { results: [{ ...visible, ordinal: 0, key: "prohibited" }] },
          { results: [{ ...visible, ordinal: 0, outcome: "unknown" }] },
          { results: Array.from({ length: 17 }, (_, ordinal) => ({ ...visible, ordinal })) },
        ])
          expect(await adapter("evidence", { ...data, ...change }, credentials)).toEqual(deny);
        expect(await adapter("evidence", data, credentials)).toEqual(accepted);
        expect(await adapter("evidence", report(first, pending), credentials)).toEqual(accepted);
        const receipt = {
          requestId: second,
          state: "reported",
          matches: [{ taskId: visible.taskId, outcome: "accepted" }],
        };
        expect(await links([first, second.toUpperCase(), second])).toEqual([
          { requestId: first, state: "reported", matches: [] },
          receipt,
        ]);
        expect(await links(ids, (await pair(await installation(instance))).headers)).toEqual(
          ids.map(unavailable),
        );
        await transaction.query("COMMIT");
        const created = {
          requestId: first,
          state: "reported",
          matches: [{ taskId: pending.taskId, outcome: "accepted" }],
        };
        expect(await links([first, second])).toEqual([created, receipt]);

        await transaction.query("BEGIN");
        const discarded = await queue.enqueueWithResult(
          "discard",
          {},
          { queue: "orders" },
          transaction,
        );
        const existing = await queue.enqueueWithResult("order", order, options, transaction);
        await transaction.query("ROLLBACK");
        expect(existing.outcome).toBe("replayed");
        expect(await adapter("evidence", report(rolledBack, discarded), credentials)).toEqual(
          accepted,
        );
        expect(
          await adapter("evidence", { ...report(replay, existing), committed: false }, credentials),
        ).toEqual(deny);
        const absent = { requestId: rolledBack, state: "reported", matches: [] };
        expect(await links([rolledBack, replay])).toEqual([
          absent,
          { requestId: replay, state: "pending", matches: [] },
        ]);
        const committed = await queue.enqueueWithResult("order", order, options);
        expect(await adapter("evidence", report(replay, committed), credentials)).toEqual(accepted);
        expect(await links(ids)).toEqual([
          created,
          receipt,
          absent,
          {
            requestId: replay,
            state: "reported",
            matches: [{ taskId: pending.taskId, outcome: "replayed" }],
          },
        ]);
        expect(await post("forget", { tabOrigin }, headers)).toEqual(accepted);
        expect(await adapter("evidence", data, credentials)).toEqual(accepted);
        expect(await links(ids)).toEqual(ids.map(unavailable));
        const fresh = await issue();
        expect(await adapter("evidence", report(fresh, visible), credentials)).toEqual(accepted);
        expect(await links([fresh])).toEqual([{ ...receipt, requestId: fresh }]);
        headers = (await pair(key, initial.grantId)).headers;
        expect(await links([fresh])).toEqual([unavailable(fresh)]);
        expect(await post("links", { tabOrigin, requestIds: [fresh] }, initial.headers)).toEqual(
          deny,
        );
        for (let index = 0; index < 64; index++) await issue();
        expect(await post("requests", { tabOrigin, requestOrigin }, headers)).toEqual({
          status: 429,
          text: "",
        });
        await owners([other]);
        expect(await post("links", { tabOrigin, requestIds: [fresh] }, headers)).toEqual(deny);
        await owners([scope, other]);
        expect(await post("links", { tabOrigin, requestIds: [fresh] }, headers)).toEqual(deny);
      } finally {
        transaction.release(true);
      }
    } finally {
      await server.close();
    }
  });

  it.each(["disconnect", "revoke", "database"] as const)(
    "streams scoped metadata and stops on %s",
    async (action) => {
      const tls = localTLS();
      const server = await startDevTools({
        ...tls,
        profile,
        extensionOrigin,
        origins: [tabOrigin],
        port: 0,
        confirm: async () => true,
      });
      try {
        const post = httpsClient(server.endpoint, tls.certificate);
        expect((await post("events", { tabOrigin })).status).toBe(403);
        const key = await installation(server.instance);
        const prompt = JSON.parse((await post("challenge", key.challenge)).text);
        const { token, grantId } = JSON.parse(
          (await post("session", await key.sign(prompt.nonce))).text,
        );
        const headers = { authorization: `Bearer ${token}` };
        const hidden = await queue.enqueue("charge", {}, { queue: "charges" });
        const live = await events(server.endpoint, tls.certificate, token);
        expect(live.response.statusCode).toBe(200);
        expect(live.response.headers["content-type"]).toBe("text/event-stream");
        await vi.waitFor(() => expect(live.frames).toHaveLength(2));
        const epoch = live.frames[0]!.epoch;
        expect(live.frames).toMatchObject([
          { kind: "ready", coverage: "sampled", mode: "snapshot", sequence: 0 },
          { kind: "snapshot", tasks: [], epoch, sequence: 0 },
        ]);
        expect((await post("events", { tabOrigin }, headers)).status).toBe(409);
        const secret = randomUUID();
        const id = await queue.enqueue("order", { secret }, { queue: "orders" });
        await vi.waitFor(
          () =>
            expect(live.frames[2]).toMatchObject({
              kind: "upsert",
              epoch,
              sequence: 1,
              task: { id },
            }),
          { timeout: 6000 },
        );
        expect(JSON.stringify(live.frames)).not.toContain(secret);
        expect(JSON.stringify(live.frames)).not.toContain(hidden);
        const stop = {
          database: async () => {
            await owners([other]);
            return true;
          },
          revoke: () => server.revoke(grantId),
          disconnect: async () => (await post("disconnect", { tabOrigin }, headers)).status === 204,
        };
        expect(await stop[action]()).toBe(true);
        await vi.waitFor(() => expect(live.response.destroyed).toBe(true), { timeout: 6000 });
        await owners([scope, other]);
        expect((await post("events", { tabOrigin }, headers)).status).toBe(403);
        expect(live.frames).toHaveLength(3);
      } finally {
        await server.close();
      }
    },
  );

  it("replays a fast task outcome only to the session that requested the cursor", async () => {
    await new Admin(pool).setQueueTier("orders", "fast", {
      actor: "test",
      reason: "sampled state",
      requestId: randomUUID(),
    });
    const tls = localTLS();
    const server = await startDevTools({
      ...tls,
      profile,
      extensionOrigin,
      origins: [tabOrigin],
      port: 0,
      confirm: async () => true,
    });
    const post = httpsClient(server.endpoint, tls.certificate);
    async function connect() {
      const key = await installation(server.instance);
      const prompt = JSON.parse((await post("challenge", key.challenge)).text);
      const session = await post("session", await key.sign(prompt.nonce));
      const { token } = JSON.parse(session.text);
      const live = await events(server.endpoint, tls.certificate, token);
      await vi.waitFor(() => expect(live.frames[1]?.kind).toBe("snapshot"));
      return { ...live, token };
    }
    try {
      const observer = await connect();
      const first = await connect();
      const epoch = String(first.frames[1]!.epoch);
      first.response.destroy();
      const secret = randomUUID();
      const id = await queue.enqueue("order", { secret }, { queue: "orders" });
      const worker = new Worker(queue, { queue: "orders" }).handle("order", () => ({ secret }));
      expect(await worker.runOnce()).toBe(true);
      const task = { id, state: "succeeded", queueTier: "fast", recordAttempts: false };
      await vi.waitFor(
        () => expect(observer.frames.at(-1)).toMatchObject({ kind: "upsert", task }),
        { timeout: 6000 },
      );
      const resumed = await events(server.endpoint, tls.certificate, first.token, {
        epoch,
        sequence: 0,
      });
      await vi.waitFor(
        () => expect(resumed.frames.at(-1)).toMatchObject({ kind: "upsert", epoch, task }),
        { timeout: 6000 },
      );
      expect(resumed.frames[0]).toMatchObject({
        kind: "ready",
        mode: "resume",
        epoch,
        sequence: 0,
      });
      expect(resumed.frames.map((frame) => frame.sequence)).toEqual(
        resumed.frames.map((_, index) => index),
      );
      expect(JSON.stringify(resumed.frames)).not.toContain(secret);
      server.revokeAll();
      await vi.waitFor(() =>
        expect([observer.response.destroyed, resumed.response.destroyed]).toEqual([true, true]),
      );
    } finally {
      await server.close();
    }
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
    const worker = new Worker(queue, { queue: "orders" }).handle("order", () => ({}));
    expect(await worker.runOnce()).toBe(true);
    const reader = open();
    const admin = new Admin(pool);
    await admin.setQueueHistory("orders", { recordAttempts: true, recordClaims: true });
    await expect(reader.attempts(id)).resolves.toMatchObject({ attempts: [], truncated: false });
    await expect(reader.events(id)).resolves.toMatchObject({ events: [], truncated: false });
    const recorded = await queue.enqueue("order", {}, { queue: "orders" });
    expect(await worker.runOnce()).toBe(true);
    await admin.setQueueHistory("orders", { recordAttempts: false, recordClaims: false });
    await expect(reader.events(recorded)).resolves.toMatchObject({
      events: [{ type: "claimed", attempt: 1 }],
    });
    await expect(reader.attempts(recorded)).resolves.toMatchObject({
      attempts: [{ attempt: 1, outcome: "succeeded" }],
      truncated: false,
    });
  });

  it("shows the selected delay, not the stored policy, after a failure or expired lease", async () => {
    const options = {
      maxAttempts: 2,
      retryPolicy: { type: "fixed" as const, delayMs: 31_536_000_000 },
    };
    const id = await queue.enqueue("order", {}, { ...options, queue: "orders" });
    const task = await queue.claim("private", { queue: "orders" });
    expect(await queue.fail(task!, "private", new Error("private"), 0)).toBe("ready");
    const reader = open();
    const time = expect.stringMatching(/\.\d{6}Z$/);
    await expect(reader.events(id)).resolves.toEqual({
      taskId: id,
      readAt: time,
      truncated: false,
      events: [
        {
          type: "retry_scheduled",
          attempt: 1,
          occurredAt: time,
          retry: { delayMs: 0, source: "override" },
        },
        { type: "claimed", attempt: 1, occurredAt: time, retry: null },
        { type: "enqueued", attempt: null, occurredAt: time, retry: null },
      ],
    });
    const expired = await queue.enqueue("receipt", {}, { ...options, queue: "receipts" });
    await queue.claim("private", { queue: "receipts" });
    await pool.query(
      "UPDATE workhorse.task_runtime SET expires_at = now() - interval '1 second' WHERE task_id = $1",
      [expired],
    );
    await queue.tick();
    expect((await reader.events(expired))?.events[0]).toEqual({
      type: "lease_expired",
      attempt: 1,
      occurredAt: time,
      retry: { delayMs: 31_536_000_000, source: "policy:fixed" },
    });
  });

  it.each([1, 2])(
    "distinguishes a timeout from a retry with %i allowed attempts",
    async (maxAttempts) => {
      const id = await queue.enqueue(
        "order",
        {},
        { queue: "orders", maxAttempts, executionTimeoutMs: 60000 },
      );
      await queue.claim("private", { queue: "orders" });
      await pool.query(
        "UPDATE workhorse.task_runtime SET attempt_timeout_at = now() WHERE task_id = $1",
        [id],
      );
      await pool.query(
        "SELECT workhorse.timeout_owned_v1(task_id, worker_id, fence_token) FROM workhorse.task_runtime WHERE task_id = $1",
        [id],
      );
      const result = await open().events(id);
      expect(result?.events[0]).toEqual({
        type: "execution_timed_out",
        attempt: 1,
        occurredAt: expect.any(String),
        retry: maxAttempts === 1 ? null : { delayMs: 0, source: "execution-timeout-immediate" },
      });
    },
  );

  it("shows no retry delay for the final expired lease", async () => {
    const id = await queue.enqueue("order", {}, { queue: "orders", maxAttempts: 1 });
    await queue.claim("private", { queue: "orders" });
    await pool.query(
      "UPDATE workhorse.task_runtime SET expires_at = now() - interval '1 second' WHERE task_id = $1",
      [id],
    );
    await queue.tick();
    expect((await open().events(id))?.events[0]).toMatchObject({
      type: "lease_expired",
      attempt: 1,
      retry: null,
    });
  });

  it("excludes unknown event names, related IDs, invalid delays and terminal retries", async () => {
    const id = await queue.enqueue("order", {}, { queue: "orders" });
    const details = {
      retry_delay_ms: 3000,
      retry_delay_source: "policy:exponential",
      next_state: "scheduled",
      child_task_id: randomUUID(),
      error: "private",
    };
    const records = [
      ["execution_timed_out", details],
      ["lease_expired", { ...details, next_state: "failed" }],
      ["execution_timed_out", { ...details, next_state: "failed" }],
      ["retry_scheduled", { ...details, retry_delay_source: "private" }],
      ["retry_scheduled", { ...details, retry_delay_ms: "3000" }],
      ["retry_scheduled", { ...details, retry_delay_ms: -1 }],
      ["retry_scheduled", { ...details, retry_delay_ms: 31_536_000_001 }],
      [
        "retry_scheduled",
        { ...details, retry_delay_ms: 92_236_831_000, retry_delay_source: "legacy-handler" },
      ],
      [
        "retry_scheduled",
        { ...details, retry_delay_ms: 100_000_000_000, retry_delay_source: "legacy-handler" },
      ],
      ["child_created", details],
      ["private", details],
    ] as const;
    for (const [type, data] of records) {
      await pool.query(
        "INSERT INTO workhorse.task_event(task_id, event_type, details) VALUES ($1,$2,$3)",
        [id, type, data],
      );
    }
    const result = await open().events(id);
    expect(JSON.stringify(result)).not.toContain("private");
    expect(JSON.stringify(result)).not.toContain(details.child_task_id);
    expect(result?.events[0]?.type).toBe("other");
    expect(result?.events.filter((event) => event.retry)).toEqual([
      {
        type: "retry_scheduled",
        attempt: null,
        occurredAt: expect.any(String),
        retry: { delayMs: 92_236_831_000, source: "legacy-handler" },
      },
      {
        type: "execution_timed_out",
        attempt: null,
        occurredAt: expect.any(String),
        retry: { delayMs: 3000, source: "policy:exponential" },
      },
    ]);
  });

  it("orders tied events by ID and truncates after the newest 50", async () => {
    const id = await queue.enqueue("order", {}, { queue: "orders" });
    await pool.query(
      `INSERT INTO workhorse.task_event(task_id, event_id, attempt, event_type, occurred_at)
       SELECT $1, lpad(number::text, 32, '0')::uuid, number, 'progress_updated', now()
         FROM generate_series(1, 51) number`,
      [id],
    );
    const result = await open().events(id);
    expect(result?.truncated).toBe(true);
    expect(result?.events.map((event) => event.attempt)).toEqual(
      Array.from({ length: 50 }, (_, index) => 51 - index),
    );
  });

  it("limits retained attempts to the newest 50 and omits workers, fences and errors", async () => {
    const id = await queue.enqueue("order", {}, { queue: "orders" });
    await pool.query(
      `INSERT INTO workhorse.attempt_history
         (task_id, attempt, worker_id, fence_token, outcome, started_at, claimed_at, finished_at, occurred_at, error)
       SELECT $1, number, 'private', number, 'retry', stamp, stamp, stamp, stamp, '{"secret":"private"}'
         FROM generate_series(1, 51) number,
              LATERAL (SELECT now() - number * interval '1 second' AS stamp) times`,
      [id],
    );
    await expect(open(other).attempts(id)).resolves.toBeNull();
    const history = await open().attempts(id);
    const time = expect.stringMatching(/\.\d{6}Z$/);
    expect(history).toEqual({
      taskId: id,
      readAt: time,
      truncated: true,
      attempts: Array.from({ length: 50 }, (_, index) => ({
        attempt: index + 1,
        outcome: "retry",
        startedAt: time,
        claimedAt: time,
        finishedAt: time,
      })),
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
