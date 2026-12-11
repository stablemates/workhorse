import { isDashboardMutation } from "@stablemates/workhorse-dashboard-server/server";

const DEMO_OPERATOR_RATE_LIMIT_PER_MINUTE = 12;
const DEMO_OPERATOR_RATE_LIMIT_BURST = 5;
const DEMO_OPERATOR_RATE_LIMIT_MAX_CLIENTS = 10_000;

interface ClientBucket {
  tokens: number;
  updatedAt: number;
}

interface RateLimitedRequest {
  headers: {
    [name: string]: string | string[] | undefined;
    "x-forwarded-for"?: string | string[] | undefined;
  };
  method?: string | undefined;
  socket: { remoteAddress?: string | undefined };
  url?: string | undefined;
}

/** Return the client address appended by the trusted deployment proxy. */
export function demoClientAddress(request: RateLimitedRequest): string {
  const forwardedFor = request.headers["x-forwarded-for"];
  const value = Array.isArray(forwardedFor) ? forwardedFor.at(-1) : forwardedFor;
  const forwardedAddress = value?.split(",").at(-1)?.trim();
  return forwardedAddress || request.socket.remoteAddress || "unknown";
}

/**
 * Name the RPC procedure a request path dispatches, the way the dashboard host names it.
 *
 * The host slices its workspace prefix off the path, drops empty segments, and joins the rest
 * with dots. Dropping empty segments is what makes a trailing slash and a doubled slash reach the
 * same procedure, so the classifier has to drop them too or it under-reports mutations. This
 * function has no prefix to slice, so it treats the last `rpc` segment as the boundary: the demo's
 * workspace prefixes are `/`, `/production`, and `/staging`, and none of them contains one.
 */
function demoRpcProcedure(pathname: string): string {
  const segments = pathname.split("/").filter(Boolean);
  const boundary = segments.lastIndexOf("rpc");
  if (boundary === -1) return "";
  return segments.slice(boundary + 1).join(".");
}

export function isDemoOperatorMutation(
  request: Pick<RateLimitedRequest, "method" | "url">,
): boolean {
  if (request.method !== "POST" || !request.url) return false;
  const pathname = new URL(request.url, "http://demo.invalid").pathname;
  return isDashboardMutation(demoRpcProcedure(pathname));
}

/**
 * Reads that the demo limits as it limits a mutation. One statistics export reads the rolling
 * statistics of its whole window and can run for seconds, so an anonymous client must not repeat it without a
 * limit.
 */
const DEMO_LIMITED_READ_PROCEDURES: ReadonlySet<string> = new Set(["dashboard.statsExport"]);

/** Return true for an operator mutation or a limited read, which the demo rate-limits and caps. */
export function isDemoOperatorLimited(
  request: Pick<RateLimitedRequest, "method" | "url">,
): boolean {
  if (isDemoOperatorMutation(request)) return true;
  if (request.method !== "POST" || !request.url) return false;
  const pathname = new URL(request.url, "http://demo.invalid").pathname;
  return DEMO_LIMITED_READ_PROCEDURES.has(demoRpcProcedure(pathname));
}

/** A process-local token bucket for the public demo's operator RPC surface. */
export class DemoOperatorRateLimiter {
  readonly #buckets = new Map<string, ClientBucket>();

  check(request: RateLimitedRequest, now = Date.now()): number | undefined {
    if (!isDemoOperatorLimited(request)) return undefined;

    const address = demoClientAddress(request);
    const previous = this.#buckets.get(address);
    const tokens = previous
      ? Math.min(
          DEMO_OPERATOR_RATE_LIMIT_BURST,
          previous.tokens +
            ((now - previous.updatedAt) * DEMO_OPERATOR_RATE_LIMIT_PER_MINUTE) / 60_000,
        )
      : DEMO_OPERATOR_RATE_LIMIT_BURST;

    if (previous) this.#buckets.delete(address);
    this.#buckets.set(address, {
      tokens: tokens >= 1 ? tokens - 1 : tokens,
      updatedAt: now,
    });
    this.#evictOldestClients();

    if (tokens >= 1) return undefined;
    return Math.max(1, Math.ceil(((1 - tokens) * 60) / DEMO_OPERATOR_RATE_LIMIT_PER_MINUTE));
  }

  #evictOldestClients(): void {
    while (this.#buckets.size > DEMO_OPERATOR_RATE_LIMIT_MAX_CLIENTS) {
      const oldest = this.#buckets.keys().next().value;
      if (oldest === undefined) return;
      this.#buckets.delete(oldest);
    }
  }
}
