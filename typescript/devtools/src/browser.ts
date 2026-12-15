const header = "X-Workhorse-Request-Id";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

type ActionType = "click" | "submit" | "keydown";
type Action = {
  type: ActionType;
  group: WeakMap<Event, Action>;
  until: number;
  calls: number;
  number?: number;
};
type Association = { type: ActionType; action: number; request: number };

export function installRequestLinks() {
  const page = globalThis as typeof globalThis & {
    location?: { origin: string };
    workhorseRequestLinksV1?: typeof exchange;
  };
  const origin = page.location?.origin;
  const local =
    origin &&
    /^https?:\/\/(?:(?:[a-z0-9-]+\.)*localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(origin);
  const documentId = local ? crypto.randomUUID() : undefined;
  let tickets: { id: string; until: number }[] = [];
  let used: string[] = [];
  let lease = 0;
  let limited = false;
  let capture: string | undefined;
  let group = new WeakMap<Event, Action>();
  let number = 0;
  let actions: (Association | null)[] = [];
  const trusted = (
    Object.getOwnPropertyDescriptor(new Event("click"), "isTrusted") ??
    Object.getOwnPropertyDescriptor(Event.prototype, "isTrusted")
  )?.get;
  const phase = Object.getOwnPropertyDescriptor(Event.prototype, "eventPhase")?.get;
  const eventType = Object.getOwnPropertyDescriptor(Event.prototype, "type")?.get;

  function exchange(target?: string, ids?: string[] | null, context?: string) {
    if (!documentId || page.location?.origin !== origin) return;
    if (!target) return documentId;
    if (target !== documentId) return;
    if (context !== undefined && (typeof context !== "string" || !uuid.test(context))) return;
    const now = performance.now();
    const reset = ids === null || capture !== context;
    if (reset || (lease && lease <= now)) {
      limited = !reset;
      group = new WeakMap();
      tickets = [];
      lease = 0;
    }
    if (reset) {
      capture = ids === null ? undefined : context;
      number = 0;
      actions = [];
      used = [];
      if (ids === null) return;
    }
    tickets = tickets.filter((ticket) => ticket.until > now);
    if (!Array.isArray(ids) || ids.length + tickets.length > 4) return;
    for (const id of ids) {
      if (typeof id !== "string" || !uuid.test(id)) return;
      tickets.push({ id, until: now + 20_000 });
    }
    lease = now + 3_000;
    const result = { capacity: 4 - tickets.length, limited, consumed: used };
    used = [];
    if (!capture) return result;
    const batch = { ...result, capture, actions };
    actions = [];
    return batch;
  }

  if (documentId && !page.workhorseRequestLinksV1) page.workhorseRequestLinksV1 = exchange;

  function fromEvent(event: Event) {
    const now = performance.now();
    if (capture && lease > now && page.workhorseRequestLinksV1 === exchange) {
      try {
        if (trusted?.call(event) === true && phase?.call(event) > 0) {
          const type = eventType?.call(event);
          if (type === "click" || type === "submit" || type === "keydown") {
            const action = group.get(event) ?? { type, group, until: now + 10_000, calls: 0 };
            group.set(event, action);
            return { fetch: (request: Request) => linkedFetch(request, action) };
          }
        }
      } catch {
        return { fetch: plainFetch };
      }
    }
    return { fetch: plainFetch };
  }

  function plainFetch(request: Request) {
    return linkedFetch(request);
  }

  function linkedFetch(request: Request, action?: Action) {
    let headers: Headers | undefined;
    try {
      const now = performance.now();
      if (action) action.calls++;
      if (action && (action.group !== group || action.until <= now || action.calls > 8)) {
        if (capture) limited = true;
        action = undefined;
      }
      if (
        lease > now &&
        page.workhorseRequestLinksV1 === exchange &&
        request.redirect === "error" &&
        !request.bodyUsed &&
        (request.mode === "same-origin" || request.mode === "cors") &&
        /^https?:/.test(request.url) &&
        new URL(request.url).origin === origin &&
        !request.headers.has(header)
      ) {
        const ticket = tickets.shift();
        if (ticket && ticket.until > now) {
          const copy = new Headers(request.headers);
          copy.set(header, ticket.id);
          used.push(ticket.id);
          if (capture) {
            if (action) {
              action.number ??= ++number;
              actions.push({ type: action.type, action: action.number, request: action.calls });
            } else actions.push(null);
          }
          headers = copy;
        } else limited = true;
      }
    } catch {
      limited = true;
    }
    return headers
      ? fetch(request, {
          headers,
          referrer: request.referrer,
          referrerPolicy: request.referrerPolicy,
        })
      : fetch(request);
  }

  function close() {
    if (page.workhorseRequestLinksV1 === exchange) delete page.workhorseRequestLinksV1;
    exchange(documentId, null);
  }

  return { fetch: plainFetch, fromEvent, close };
}
