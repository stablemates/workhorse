import { randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { deadlineAfter, remaining, type Deadline } from "./deadline.js";

export const resultLimit = 16;
export const reportLifetime = 60_000;
export const enqueueFact = z.strictObject({
  ordinal: z.int().nonnegative(),
  taskId: z.uuid().toLowerCase(),
  outcome: z.enum(["accepted", "replayed", "coalesced", "replaced", "non_replaceable"]),
});
const report = z.strictObject({
  instance: z.uuidv4(),
  application: z.string(),
  workspace: z.string(),
  requestOrigin: z.string(),
  requestId: z.uuidv4().toLowerCase(),
  committed: z.literal(true),
  results: z.array(enqueueFact).max(resultLimit),
  limited: z.boolean(),
});

export const evidenceRequest = z.strictObject({ tabOrigin: z.string(), requestOrigin: z.string() });
export const linkRequest = z.strictObject({
  tabOrigin: z.string(),
  requestIds: z.array(z.uuidv4().toLowerCase()).min(1).max(8),
});

interface Ticket {
  grant: string;
  requestOrigin: string;
  expires: Deadline;
  timer: NodeJS.Timeout;
  results?: z.infer<typeof enqueueFact>[];
  limited: boolean;
}

export function createEvidence(
  scope: { instance: string; application: string; workspace: string; origins: string[] },
  adapterKey: string,
) {
  const expected = Buffer.from(`Workhorse-Adapter ${adapterKey}`);
  const tickets = new Map<string, Ticket>();

  function authorized(header?: string) {
    const candidate = Buffer.from(header ?? "");
    return expected.length === candidate.length && timingSafeEqual(expected, candidate);
  }

  function end(grant: string) {
    for (const [id, ticket] of tickets) {
      if (ticket.grant !== grant) continue;
      clearTimeout(ticket.timer);
      tickets.delete(id);
    }
  }

  function issue(grant: string, session: Deadline, requestOrigin: string) {
    if (!scope.origins.includes(requestOrigin) || !remaining(session)) throw new Error();
    let count = 0;
    for (const ticket of tickets.values()) {
      if (ticket.grant === grant && ++count >= 64) return null;
    }
    const requestId = randomUUID();
    const expires = deadlineAfter(reportLifetime, session);
    const timer = setTimeout(() => tickets.delete(requestId), remaining(expires));
    tickets.set(requestId, { grant, requestOrigin, expires, timer: timer.unref(), limited: false });
    return { requestId };
  }

  function receive(input: unknown) {
    const data = report.parse(input);
    if (
      data.instance !== scope.instance ||
      data.application !== scope.application ||
      data.workspace !== scope.workspace ||
      !scope.origins.includes(data.requestOrigin)
    )
      throw new Error();
    const ticket = tickets.get(data.requestId);
    if (!ticket || !remaining(ticket.expires) || data.requestOrigin !== ticket.requestOrigin)
      return;
    if (
      ticket.results ||
      new Set(data.results.map((entry) => entry.ordinal)).size !== data.results.length
    ) {
      ticket.results = [];
      ticket.limited = true;
      return;
    }
    ticket.results = data.results.toSorted((left, right) => left.ordinal - right.ordinal);
    ticket.limited = data.limited;
  }

  async function links(
    grant: string,
    ids: string[],
    visible: (ids: string[]) => Promise<Set<string>>,
  ) {
    const tasks = new Set<string>();
    const selected = [...new Set(ids)].map((requestId) => {
      const ticket = tickets.get(requestId);
      if (ticket?.grant !== grant || !remaining(ticket.expires)) return { requestId };
      const { results } = ticket;
      for (const entry of results ?? []) tasks.add(entry.taskId);
      return { requestId, ticket, results };
    });
    const allowed = await visible([...tasks]);
    const requests = selected.map(({ requestId, ticket, results }) => {
      if (!ticket || tickets.get(requestId) !== ticket || !remaining(ticket.expires))
        return { requestId, state: "unavailable", matches: [] };
      if (!results) return { requestId, state: "pending", matches: [] };
      if (ticket.results !== results) return { requestId, state: "limited", matches: [] };
      const matches = results
        .filter(({ taskId }) => allowed.has(taskId))
        .map(({ taskId, outcome }) => ({ taskId, outcome }));
      return { requestId, state: ticket.limited ? "limited" : "reported", matches };
    });
    return { requests };
  }

  return { authorized, end, issue, receive, links };
}
