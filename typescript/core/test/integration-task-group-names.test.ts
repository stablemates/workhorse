import { describe, expect, it } from "vitest";
import { Worker, type EnqueueRequest, type TaskGroupLink } from "../src/index.js";
import { createIntegrationTestContext } from "./support/integration.js";

const { admin, adminAudit, pool, queue } = createIntegrationTestContext(import.meta.url);

const member = (queueName: string, payload: number): EnqueueRequest => ({
  type: "member",
  payload,
  options: { queue: queueName, maxAttempts: 1 },
});

async function groupCount(): Promise<number> {
  const result = await pool.query<{ count: number }>(
    "SELECT count(*)::integer AS count FROM workhorse.task_group",
  );
  return result.rows[0]!.count;
}

interface ListedGroup {
  id: string;
  name: string | null;
  state: string;
}

async function listGroups(input: Record<string, unknown>): Promise<{
  search: string | null;
  hasMore: boolean;
  groups: ListedGroup[];
}> {
  const result = await pool.query<{
    result: { search: string | null; hasMore: boolean; groups: ListedGroup[] };
  }>("SELECT workhorse.dashboard_task_groups_v1($1::jsonb) AS result", [JSON.stringify(input)]);
  return result.rows[0]!.result;
}

describe("task group names", () => {
  it("stores the name at the create and returns it from each group read", async () => {
    const group = await queue.createTaskGroup({ name: "nightly import" });
    expect(group.name).toBe("nightly import");
    await queue.addToTaskGroup(group.id, [member("named-members", 1), member("named-members", 2)]);
    await expect(queue.getTaskGroup(group.id)).resolves.toMatchObject({ name: "nightly import" });
    await expect(queue.sealTaskGroup(group.id)).resolves.toMatchObject({
      name: "nightly import",
      state: "sealed",
    });

    let seen: TaskGroupLink | null = null;
    const worker = new Worker(queue, { queue: "named-members", workerName: "named-worker" });
    worker.handle("member", async (_value, context) => {
      seen ??= await context.taskGroup.get();
      return null;
    });
    expect(await worker.runOnce()).toBe(true);
    expect(seen).toMatchObject({ role: "member", group: { id: group.id, name: "nightly import" } });

    await expect(admin.cancelTaskGroup(group.id, adminAudit("stop"))).resolves.toMatchObject({
      name: "nightly import",
      canceledBy: expect.any(String),
    });
  });

  it("names a group in the block form, and reads null for a group without a name", async () => {
    const { group } = await queue.taskGroup({ name: "block" }, (builder) =>
      builder.add([member("block-named", 1)]),
    );
    expect(group).toMatchObject({ name: "block", state: "sealed" });
    const unnamed = await queue.createTaskGroup();
    expect(unnamed.name).toBeNull();
    await expect(queue.getTaskGroup(unnamed.id)).resolves.toMatchObject({ name: null });
  });

  it("trims the name and rejects an empty or a long name before it creates a group", async () => {
    await expect(queue.createTaskGroup({ name: " \t report \n" })).resolves.toMatchObject({
      name: "report",
    });
    // PostgreSQL 15 and 16 read the escape \\v as the letter v, so the trim names the vertical
    // tab as \\013. A name that starts or ends with v keeps it.
    await expect(queue.createTaskGroup({ name: "vivid" })).resolves.toMatchObject({
      name: "vivid",
    });
    await expect(queue.createTaskGroup({ name: "v" })).resolves.toMatchObject({ name: "v" });
    await expect(queue.createTaskGroup({ name: "\vvivid\f" })).resolves.toMatchObject({
      name: "vivid",
    });
    const before = await groupCount();
    for (const name of ["", " \t\r\n", "\v", "\v\f \v", "x".repeat(201)]) {
      await expect(queue.createTaskGroup({ name })).rejects.toThrow(
        "task group name must contain between 1 and 200 characters after the trim",
      );
      await expect(queue.taskGroup({ name }, (builder) => builder.add([]))).rejects.toThrow(
        "task group name must contain between 1 and 200 characters after the trim",
      );
    }
    expect(await groupCount()).toBe(before);
    const longest = "ä".repeat(200);
    await expect(queue.createTaskGroup({ name: longest })).resolves.toMatchObject({
      name: longest,
    });
    await expect(queue.createTaskGroup({ name: 42 as unknown as string })).rejects.toThrow(
      "a task group name must be a string",
    );
  });

  it("keeps the v1 functions: create_task_group_v1 stores no name, and get_task_group_v1 has no name column", async () => {
    const created = await pool.query<{ group_id: string }>(
      "SELECT group_id FROM workhorse.create_task_group_v1('{}'::jsonb, '[]'::jsonb, false)",
    );
    const groupId = created.rows[0]!.group_id;
    await expect(queue.getTaskGroup(groupId)).resolves.toMatchObject({ name: null });
    const v1 = await pool.query("SELECT * FROM workhorse.get_task_group_v1($1)", [groupId]);
    expect(v1.fields.map((field) => field.name)).not.toContain("name");
    expect(v1.fields.at(-1)?.name).toBe("callbacks");
  });

  it("searches the group list by name or ID, without regard to case, with the task search pattern", async () => {
    const report = await queue.createTaskGroup({ name: "Nightly Report" });
    const importGroup = await queue.createTaskGroup({ name: "nightly import" });
    const percent = await queue.createTaskGroup({ name: "100% done_ok!" });
    const unnamed = await queue.createTaskGroup();
    await queue.sealTaskGroup(report.id);

    const ids = async (input: Record<string, unknown>) =>
      (await listGroups({ pageSize: 100, ...input })).groups.map((group) => group.id);

    await expect(ids({ search: "NIGHTLY" })).resolves.toEqual([importGroup.id, report.id]);
    await expect(ids({ search: "nightly*report" })).resolves.toEqual([report.id]);
    await expect(ids({ search: "nightly", state: "open" })).resolves.toEqual([importGroup.id]);
    await expect(ids({ search: "nightly", state: "finished" })).resolves.toEqual([report.id]);
    // '%', '_', and '!' match only themselves.
    await expect(ids({ search: "100%" })).resolves.toEqual([percent.id]);
    await expect(ids({ search: "0%_d" })).resolves.toEqual([]);
    await expect(ids({ search: "done_ok!" })).resolves.toEqual([percent.id]);
    await expect(ids({ search: "e_o" })).resolves.toEqual([percent.id]);
    await expect(ids({ search: "eXo" })).resolves.toEqual([]);
    // A search of the letter v filters the list. It is not a space character.
    await expect(listGroups({ search: "v", pageSize: 100 })).resolves.toMatchObject({
      search: "v",
      groups: [],
    });
    await expect(listGroups({ search: "\vNightly Report\v" })).resolves.toMatchObject({
      search: "Nightly Report",
      groups: [expect.objectContaining({ id: report.id })],
    });
    await expect(ids({ search: unnamed.id.slice(-12).toUpperCase() })).resolves.toEqual([
      unnamed.id,
    ]);
    await expect(ids({ search: "" })).resolves.toHaveLength(4);
    await expect(ids({ search: " \t" })).resolves.toHaveLength(4);
    // PostgreSQL trims the search, so each dashboard backend gets the same match.
    await expect(listGroups({ search: "  nightly report \n" })).resolves.toMatchObject({
      search: "nightly report",
      groups: [expect.objectContaining({ id: report.id })],
    });
    await expect(ids({})).resolves.toEqual([unnamed.id, percent.id, importGroup.id, report.id]);

    const page = await listGroups({ search: "nightly", pageSize: 1 });
    expect(page).toMatchObject({ search: "nightly", hasMore: true });
    expect(page.groups).toEqual([
      expect.objectContaining({ id: importGroup.id, name: "nightly import" }),
    ]);
    await expect(listGroups({})).resolves.toMatchObject({ search: null });
  });
});
