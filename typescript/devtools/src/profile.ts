import { z } from "zod";

const name = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\0]+$/);
const scope = z.strictObject({
  application: name,
  workspace: name,
  queues: z.array(name).min(1).max(64),
});
const port = z.int().min(1).max(65535);
const container = z.strictObject({
  address: z.ipv4().regex(/^(10\.|172\.(1[6-9]|2[0-9]|3[01])\.|192\.168\.)/),
  port,
});
const profile = scope.extend({
  developmentId: z.uuidv4(),
  database: name,
  oid: z.int().positive().max(4_294_967_295),
  host: z.union([z.literal("127.0.0.1"), z.literal("::1"), z.string().regex(/^\/[^\0]+$/)]),
  port,
  container: container.optional(),
  user: name,
  password: z.string().min(1),
});

export type InspectionProfile = z.infer<typeof profile>;

export function parseProfile(input: InspectionProfile): InspectionProfile {
  const result = profile.safeParse(input);
  if (
    !result.success ||
    (result.data.container && result.data.host.startsWith("/")) ||
    new Set(result.data.queues).size !== result.data.queues.length
  ) {
    throw new Error("Invalid local DevTools profile");
  }
  return result.data;
}

export function permitsScope(value: unknown, selected: InspectionProfile): boolean {
  const owners = z.array(scope).max(128).safeParse(value);
  if (!owners.success) return false;
  const assigned = new Set<string>();
  const allowed = new Set<string>();
  for (const owner of owners.data) {
    for (const queue of owner.queues) {
      if (assigned.has(queue)) return false;
      assigned.add(queue);
      if (owner.workspace === selected.workspace && owner.application === selected.application) {
        allowed.add(queue);
      }
    }
  }
  return selected.queues.every((queue) => allowed.has(queue));
}
