import { isDeepStrictEqual } from "node:util";
import type { Cursor, inspectionReader, TaskMetadata } from "./inspector.js";

export type Change = { kind: "upsert"; task: TaskMetadata } | { kind: "remove"; id: string };

export interface Observation {
  tasks: TaskMetadata[];
  changes: Change[];
  gap: boolean;
}

function newestFirst(left: Cursor, right: Cursor) {
  if (left.createdAt !== right.createdAt) return left.createdAt > right.createdAt ? -1 : 1;
  return left.id === right.id ? 0 : left.id > right.id ? -1 : 1;
}

export function createMonitor(sample: ReturnType<typeof inspectionReader>["sample"]) {
  let known = new Map<string, TaskMetadata>();
  let after: Cursor | undefined;
  let depth = 0;
  let offset = 0;
  let newest: Cursor | null | undefined;

  return async () => {
    const watched = [...known.keys()].slice(offset, offset + 200);
    const { head, older, revisited } = await sample(after, watched);
    const gap = !!(
      head.next &&
      newest !== undefined &&
      (!newest || newestFirst(head.next, newest) < 0)
    );
    newest = head.tasks[0] ?? null;
    if (gap || !older?.next || depth >= 3) {
      after = head.next ?? undefined;
      depth = 0;
    } else {
      after = older.next;
      depth++;
    }

    const current = new Map(known);
    const changes: Change[] = [];
    for (const id of watched) current.delete(id);
    for (const task of [...(older?.tasks ?? []), ...head.tasks, ...revisited])
      current.set(task.id, task);
    for (const id of watched) if (!current.has(id)) changes.push({ kind: "remove", id });
    const recent = [...current.values()].toSorted(newestFirst).slice(0, 1000);
    for (const task of recent) {
      if (!isDeepStrictEqual(known.get(task.id), task)) changes.push({ kind: "upsert", task });
    }
    known = new Map(recent.map((task) => [task.id, task]));
    offset = offset + 200 >= known.size ? 0 : offset + 200;
    return { tasks: head.tasks, changes, gap };
  };
}
