const header = "X-Workhorse-Request-Id";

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

  function exchange(target?: string, ids?: string[] | null) {
    if (!documentId || page.location?.origin !== origin) return;
    if (!target) return documentId;
    if (target !== documentId) return;
    if (ids === null) {
      tickets = [];
      used = [];
      lease = 0;
      limited = false;
      return;
    }
    const now = performance.now();
    tickets = tickets.filter((ticket) => ticket.until > now);
    if (!Array.isArray(ids) || ids.length + tickets.length > 4) return;
    for (const id of ids) {
      if (
        typeof id !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)
      )
        return;
      tickets.push({ id, until: now + 20_000 });
    }
    lease = now + 3_000;
    const consumed = used;
    used = [];
    return { capacity: 4 - tickets.length, limited, consumed };
  }

  if (documentId && !page.workhorseRequestLinksV1) page.workhorseRequestLinksV1 = exchange;

  function linkedFetch(request: Request) {
    let headers: Headers | undefined;
    try {
      const now = performance.now();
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

  return { fetch: linkedFetch, close };
}
