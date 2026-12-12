import { PROTOCOL_VERSION, WORKHORSE_SCHEMA_VERSION, type Queryable } from "@stablemates/workhorse";
import { expect, it, vi } from "vitest";
import { createDashboardHost, type DashboardHostOptions } from "../src/server/host.js";
import {
  DASHBOARD_BROWSER_MODULES_PLACEHOLDER,
  DASHBOARD_RUNTIME_CONFIG_PLACEHOLDER,
} from "../src/server/html.js";
import { dashboardRouter } from "../src/server/router.js";

const database = {
  query: async () => ({
    rows: [
      { kind: "protocol", version: PROTOCOL_VERSION },
      { kind: "schema", version: WORKHORSE_SCHEMA_VERSION },
    ],
  }),
} as unknown as Queryable;

function request(
  name: string,
  path = "/workhorse",
  body = JSON.stringify({
    json: {
      kind: "success",
      audit: { actor: "admin", requestId: "browser", reason: "test" },
      requestedBy: "admin",
      role: "admin",
    },
  }),
) {
  return new Request(`https://dashboard.test${path}/rpc/dashboard/${name}?role=admin`, {
    method: "POST",
    headers: {
      origin: "https://dashboard.test",
      "content-type": "application/json",
      "x-role": "admin",
      "x-worker-id": "conformance-worker",
      "x-worker-name": "Mail delivery",
    },
    body,
  });
}

function harness(
  authorize: NonNullable<DashboardHostOptions["authorize"]>,
  adminActors: string[],
  readOnly = false,
) {
  const enqueueTest = vi.fn<() => Promise<{ taskId: string }>>(async () => ({ taskId: "task" }));
  const host = createDashboardHost({
    database,
    authorize,
    adminActors,
    auditActor: "admin",
    dev: {
      readTemplate: async () =>
        `<script>${DASHBOARD_RUNTIME_CONFIG_PLACEHOLDER}</script>${DASHBOARD_BROWSER_MODULES_PLACEHOLDER}`,
      transformHtml: async (_url, html) => html,
    },
    operator: { mode: readOnly ? "read-only" : "writable", enqueueTest },
  });
  return { host, enqueueTest };
}

it("takes access from the verified actor on each request, not from audit or request fields", async () => {
  const actors = ["Admin", "admin", "reader"];
  const admins = ["admin"];
  const { host, enqueueTest } = harness(() => ({ actor: actors.shift()! }), admins);
  admins.push("reader");
  const responses = await Promise.all([...actors].map(() => host.handle(request("enqueueTest"))));
  expect(responses.map((response) => response?.status)).toEqual([403, 200, 403]);
  expect(enqueueTest).toHaveBeenCalledTimes(1);
});

it.each([true, { actor: "" }, { actor: " " }, { actor: " admin " }] as const)(
  "does not grant admin access to %j",
  async (identity) => {
    const { host, enqueueTest } = harness(() => identity, ["admin"]);
    const response = await host.handle(request("enqueueTest"));
    expect(response?.status).toBe(403);
    expect(await response?.json()).toMatchObject({
      json: { code: "FORBIDDEN", message: "This dashboard is read-only" },
    });
    expect(enqueueTest).not.toHaveBeenCalled();
  },
);

it("does not use the worker ID or name as the operator identity", async () => {
  const { host } = harness(() => ({ actor: "reader" }), ["conformance-worker", "Mail delivery"]);
  const body = JSON.stringify({
    json: { workerId: "conformance-worker", workerName: "Mail delivery" },
  });
  const response = await host.handle(request("setWorkerPaused", "/workhorse", body));
  expect(response?.status).toBe(403);
});

it("refuses a non-string principal actor before serving a page", async () => {
  const { host } = harness(() => ({ actor: 42 as unknown as string }), ["42"]);
  const response = await host.handle(new Request("https://dashboard.test/workhorse/tasks"));
  expect(response?.status).toBe(403);
});

it("checks every procedure before reading the body", async () => {
  const { host, enqueueTest } = harness(() => ({ actor: "admin" }), []);
  for (const [name, procedure] of Object.entries(dashboardRouter.dashboard)) {
    const mutation = procedure["~orpc"].meta.mutation;
    expect(typeof mutation).toBe("boolean");
    const response = await host.handle(request(name, "/workhorse", "{"));
    expect({ name, status: response?.status }).toEqual({ name, status: mutation ? 403 : 400 });
  }
  expect(enqueueTest).not.toHaveBeenCalled();
});

it("rejects invalid admin lists and single-admin credentials with roles", () => {
  for (const actors of [[""], ["\t "], [42], "admin"]) {
    expect(() => harness(() => true, actors as string[])).toThrow(/adminActors/);
  }
  expect(() =>
    createDashboardHost({
      database,
      adminActors: [],
      singleAdmin: { username: "admin", passwordHash: "invalid" },
    }),
  ).toThrow(/adminActors/);
});

it("shows test controls only to an admin on a writable host", async () => {
  for (const [actor, readOnly, visible] of [
    ["reader", false, false],
    ["admin", true, false],
    ["admin", false, true],
  ] as const) {
    const { host } = harness(() => ({ actor }), ["admin"], readOnly);
    const page = await host.handle(new Request("https://dashboard.test/workhorse/tasks"));
    expect(await page?.text()).toContain(`"demoTools":${visible}`);
  }
});

it("restricts an admin to the workspace controls and known procedures", async () => {
  const host = createDashboardHost({
    workspaces: {
      reports: { database, operator: { mode: "read-only" } },
      operations: { database },
    },
    authorize: (_, workspace) => ({ actor: workspace === "operations" ? "reader" : "admin" }),
    adminActors: ["admin"],
    operator: { mode: "writable" },
  });
  expect((await host.handle(request("enqueueTest", "/workhorse/reports")))?.status).toBe(403);
  expect((await host.handle(request("enqueueTest", "/workhorse/operations", "{")))?.status).toBe(
    403,
  );
  expect((await host.handle(request("custom", "/workhorse/reports", "{")))?.status).toBe(404);
});
