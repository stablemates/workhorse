import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTaskInspector, type InspectionProfile } from "../src/index.js";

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
