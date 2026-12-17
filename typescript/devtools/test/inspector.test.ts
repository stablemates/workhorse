import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTaskInspector, startDevTools, type InspectionProfile } from "../src/index.js";
import { extensionOrigin, tabOrigin } from "./client.js";

const profile: InspectionProfile = {
  host: "127.0.0.1",
  port: 5432,
  database: "local",
  user: "reader",
  password: randomUUID(),
  developmentId: randomUUID(),
  oid: 1,
  application: "shop",
  workspace: "local",
  queues: ["orders"],
};

describe("DevTools input", () => {
  it.each([
    { origins: ["*"] },
    { origins: ["https://*.localhost"] },
    { origins: ["https://app.example.org"] },
    { origins: ["http://localhost.example.org"] },
    { origins: ["http://127.0.0.1/path"] },
    { origins: ["http://localhost@localhost"] },
    { origins: ["http://192.168.0.1"] },
    { extensionOrigin: tabOrigin },
    { extensionOrigin: "chrome-extension://*" },
    { adapterKey: "short" },
    { host: "0.0.0.0" },
    { port: 65536 },
  ])("rejects invalid server settings %# before connection", async (overrides) => {
    await expect(
      startDevTools({
        profile,
        origins: [tabOrigin],
        extensionOrigin,
        port: 0,
        certificate: "bad",
        privateKey: "bad",
        confirm: async () => true,
        ...overrides,
      }),
    ).rejects.toThrow("Invalid DevTools settings");
  });

  it.each([
    { host: "0.0.0.0" },
    { host: "localhost.example.com" },
    { host: "127.0.0.1?host=example.com" },
    { container: { address: "203.0.113.1", port: 5432 } },
    { host: "/tmp", container: { address: "172.18.0.2", port: 5432 } },
    { port: 0 },
    { password: "" },
    { user: "" },
    { developmentId: "true" },
    { connectionString: "postgres://example.com" },
    { queues: [] },
    { queues: ["orders", "orders"] },
  ])("rejects invalid profile %# before connection", (overrides) => {
    expect(() => createTaskInspector({ ...profile, ...overrides })).toThrow(
      "Invalid local DevTools profile",
    );
  });

  it("rejects invalid IDs, cursors, and limits before connection", async () => {
    const inspector = createTaskInspector(profile);
    try {
      await expect(inspector.task("bad")).rejects.toThrow("Invalid task ID");
      await expect(inspector.attempts("bad")).rejects.toThrow("Invalid task ID");
      await expect(inspector.events("bad")).rejects.toThrow("Invalid task ID");
      await expect(inspector.page({ id: randomUUID(), createdAt: "now" })).rejects.toThrow(
        "Invalid DevTools page",
      );
      for (const limit of [0, 1.5, 201, Number.NaN]) {
        await expect(inspector.page(undefined, limit)).rejects.toThrow("Invalid DevTools page");
      }
    } finally {
      await inspector.close();
    }
  });
});
