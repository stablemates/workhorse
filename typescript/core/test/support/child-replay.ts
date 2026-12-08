import { randomUUID } from "node:crypto";
import type { Queryable } from "../../src/types.js";

/**
 * Durable child replay through the SQL functions alone. The functions exist on schema 109 and on
 * the current schema, so one helper creates a child on a released schema and replays it after a
 * migration. `task_child.request_fingerprint` holds the request as the caller sent it, and a replay
 * compares the same request with it.
 */

/** How a parent creates its child: one `create_child_v2` child, or a `create_children_v2` set. */
type ChildShape = "single" | "set";

export interface ChildReplayCase {
  shape: ChildShape;
  parentQueue: string;
  childQueue: string;
  request: Record<string, unknown>;
}

export interface CreatedChild {
  parentId: string;
  childId: string;
}

const childName = "preferred";

async function claimOne(
  database: Queryable,
  queueName: string,
  workerId: string,
): Promise<{ task_id: string; fence_token: string }> {
  const claimed = await database.query<{ task_id: string; fence_token: string }>(
    "SELECT task_id, fence_token::text FROM workhorse.claim_v1($1, $2, 600000)",
    [queueName, workerId],
  );
  const row = claimed.rows[0];
  if (!row) throw new Error(`no task to claim on ${queueName}`);
  return row;
}

async function callChild(
  database: Queryable,
  replay: ChildReplayCase,
  parentId: string,
  fenceToken: string,
): Promise<{ status: string; childId: string | null; result: unknown }> {
  if (replay.shape === "single") {
    const single = await database.query<{
      status: string;
      child_task_id: string | null;
      result: unknown;
    }>(
      `SELECT status, child_task_id, result
         FROM workhorse.create_child_v2($1::uuid, 'parent-worker', $2::bigint, $3, $4::jsonb)`,
      [parentId, fenceToken, childName, JSON.stringify(replay.request)],
    );
    const row = single.rows[0]!;
    return { status: row.status, childId: row.child_task_id, result: row.result };
  }
  const set = await database.query<{
    status: string;
    children: { childTaskId: string }[] | null;
    results: Record<string, unknown> | null;
  }>(
    `SELECT status, children, results
       FROM workhorse.create_children_v2($1::uuid, 'parent-worker', $2::bigint, $3::jsonb, 'settled')`,
    [parentId, fenceToken, JSON.stringify([{ name: childName, request: replay.request }])],
  );
  const row = set.rows[0]!;
  const childId = row.children?.[0]?.childTaskId ?? null;
  return { status: row.status, childId, result: row.results?.[childName] ?? null };
}

/**
 * Creates the child of a new parent, then claims and completes the child. The parent is ready to
 * claim again when this returns.
 */
export async function createAndCompleteChild(
  database: Queryable,
  replay: ChildReplayCase,
): Promise<CreatedChild> {
  const enqueued = await database.query<{ task_id: string }>(
    "SELECT task_id FROM workhorse.enqueue_many_v1($1::jsonb)",
    [JSON.stringify([{ queue: replay.parentQueue, type: "parent", payload: {} }])],
  );
  const parentId = enqueued.rows[0]!.task_id;
  const parent = await claimOne(database, replay.parentQueue, "parent-worker");
  const created = await callChild(database, replay, parentId, parent.fence_token);
  if (created.status !== "created" && created.status !== "waiting") {
    throw new Error(`the child was not created: ${created.status}`);
  }
  const child = await claimOne(database, replay.childQueue, "child-worker");
  const completed = await database.query<{ completed: boolean }>(
    "SELECT workhorse.complete_v1($1, 'child-worker', $2::bigint, $3::jsonb) AS completed",
    [child.task_id, child.fence_token, JSON.stringify({ answer: replay.shape })],
  );
  if (!completed.rows[0]!.completed) throw new Error("the child did not complete");
  return { parentId, childId: child.task_id };
}

/** Claims the parent again and replays the same child request. */
export async function replayChild(
  database: Queryable,
  replay: ChildReplayCase,
  created: CreatedChild,
): Promise<{ status: string; result: unknown }> {
  const parent = await claimOne(database, replay.parentQueue, "parent-worker");
  if (parent.task_id !== created.parentId) throw new Error("claimed another parent");
  const replayed = await callChild(database, replay, created.parentId, parent.fence_token);
  return { status: replayed.status, result: replayed.result };
}

/** The retry policy that the child task stores. */
export async function storedChildPolicy(database: Queryable, childId: string): Promise<unknown> {
  const stored = await database.query<{ retry_policy: unknown }>(
    "SELECT retry_policy FROM workhorse.task WHERE id = $1",
    [childId],
  );
  return stored.rows[0]?.retry_policy;
}

/** A pair of queue names that no other test uses. */
export function childReplayQueues(label: string): { parentQueue: string; childQueue: string } {
  const suffix = randomUUID();
  return { parentQueue: `${label}-parent-${suffix}`, childQueue: `${label}-child-${suffix}` };
}
