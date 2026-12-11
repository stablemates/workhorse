import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createIntegrationTestContext } from "./support/integration.js";

const { createFailedTask, pool, admin } = createIntegrationTestContext(import.meta.url);

// ADR 0133: a redrive writes a new task with the type of its source, so it refuses a type of more
// than 256 UTF-8 bytes. A source that an earlier release accepted can have such a type. The test
// writes the type directly, because no write of this release accepts it.
async function failedTaskWithType(taskType: string): Promise<string> {
  const source = await createFailedTask({ type: "name-limit-redrive" });
  await pool.query("UPDATE workhorse.task SET task_type = $2 WHERE id = $1", [source, taskType]);
  return source;
}

function audit() {
  return { actor: "operator", reason: "name limit", requestId: randomUUID() };
}

describe("name size limits on redrive (ADR 0133)", () => {
  it("refuses to redrive a failed task whose task type has 257 bytes", async () => {
    const source = await failedTaskWithType(`${"a".repeat(254)}€`);

    await expect(admin.redrive(source, audit())).rejects.toThrow(
      "task type must contain at most 256 UTF-8 bytes",
    );
    const tasks = await pool.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM workhorse.task WHERE task_type = $1",
      [`${"a".repeat(254)}€`],
    );
    expect(tasks.rows).toEqual([{ count: 1 }]);
  });

  it("redrives a failed task whose task type has exactly 256 bytes", async () => {
    const source = await failedTaskWithType(`${"a".repeat(253)}€`);

    const redrive = await admin.redrive(source, audit());
    expect(redrive.status).toBe("redriven");
    await expect(admin.getTask(redrive.targetTaskId!)).resolves.toMatchObject({
      type: `${"a".repeat(253)}€`,
      state: "ready",
    });
  });
});
